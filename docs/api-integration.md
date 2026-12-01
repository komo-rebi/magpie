# Magpie Collector 系统对接手册（API v1 + Kafka）

> 版本：2026-11-05 · 基于运行中服务实测生成 · 契约层 `server/src/routes/apiv1.ts`
> 对接方：hb 业务系统 ← → magpie-collector 采集服务
> **本文档是唯一事实源**；接口契约与 `/api/v1` 实现同步维护，变更会在本文标注日期。

---

## 0. 采集执行架构（对接方须知）

**全流程脚本驱动（2026-11-11 起）**：采集任务由确定性脚本执行（零 LLM、秒级、输出确定），失败错误码稳定可重试。无脚本的平台×动作返回 `failed(NOT_SCRIPTED)`；AI 仅用于脚本开发辅助与故障修复（对对接方透明）。

## 0.1 两种对接模式

| 模式 | 适用 | 通道 |
|---|---|---|
| **REST（HTTP）** | 对接方可直连采集机（同一内网/公网可达） | `http://<host>:7421/api/v1/*` |
| **Kafka（消息）** | 采集机在**内网**、外网无法直连（节点主动出站连 broker） | 4 个 topic，见 §4 |

两模式的业务语义完全一致（Kafka 命令直接走 `/api/v1` 契约），可按网络环境任选或混用。

---

## 1. 通用约定

### 1.1 响应 envelope（所有 /api/v1 端点统一）

```jsonc
// 成功
{ "ok": true, "data": { ... } }
// 失败
{ "ok": false, "error": { "code": "TASK_NOT_FOUND", "message": "任务不存在: xxx" } }
```

HTTP 状态码同时保留（404/400/500 等），但**对接方应以 `ok` 字段为准**。

### 1.2 鉴权

设置页（或 `PUT /settings`）配置 `apiToken` 后，所有请求需带头：

```
X-Api-Token: <token>
```

未配置则开放（服务默认绑 `127.0.0.1`，仅本机可访问）。对接部署时建议：配置 token + 服务绑定后由反向代理/防火墙控制外网暴露。

### 1.3 数据约定

- 时间戳一律 **毫秒 epoch**（`1793872992181`）
- 任务 ID 可读：`fb-post-20261105-180312-p3-45f8`（平台-动作-日期-时间-优先级-随机）
- 平台枚举：`facebook | x | instagram | threads | youtube | tiktok | reddit`
- 动作枚举：`post | group | account`
- 任务状态机：`pending → running → (retry) → success | failed | canceled`

---

## 2. REST API（`/api/v1`）

Base URL（本地调试）：`http://127.0.0.1:7421`

### 2.1 健康 —— `GET /api/v1/health`

```jsonc
// 实测响应（2026-11-05）
{ "ok": true, "data": {
  "ok": true, "db": true,
  "chrome": { "lastCheckAt": 1793877056955, "lastOk": true, "consecutiveFails": 0, "restarts": 0, "lastAction": "init", "cdpUrl": "http://127.0.0.1:9222" },
  "kafka": {
    "enabled": true, "connected": true, "brokers": ["127.0.0.1:19092"],
    "topics": { "commands": "magpie.commands", "replies": "magpie.replies", "results": "magpie.results", "heartbeat": "magpie.heartbeat" },
    "nodeId": "yao", "lastHeartbeatAt": 1793877067504, "lastError": null,
    "commandsConsumed": 1, "resultsPublished": 1, "startedAt": 1793872953201
  }
} }
```

对接方监控建议：轮询本端点（30s 级），`ok=false` 或 `kafka.connected=false` 持续 1 分钟即告警。`kafka.lastHeartbeatAt` 距今超过 45s 视为心跳丢失。

### 2.2 统计 —— `GET /api/v1/stats`

```jsonc
{ "ok": true, "data": {
  "generatedAt": 1793877076348, "days": 14,
  "totals": { "total": 12, "pending": 0, "running": 0, "retry": 0, "success": 11, "failed": 1, "canceled": 0, "successRate": 0.917 },
  "today": { "total": 12, "success": 11, "failed": 1 },
  "avgDurationMs": 7309,
  "trend": [ { "date": "2026-11-05", "total": 12, "success": 11, "failed": 1 } ]  // 近 14 天
} }
```

### 2.3 创建任务 —— `POST /api/v1/tasks`

```jsonc
// 请求体
{
  "platform": "facebook",          // 平台枚举，见 §1.3
  "action": "post",                // post | group | account
  "target": { "url": "https://www.facebook.com/groups/291053670994201/posts/28228305410175652/" },
  "priority": 3                    // 可选，1~5（3 默认），调度按此排序
}
```

- **去重**：同平台+动作+URL 在去重窗口内（默认见 `config.dedupWindowMs`）重复提交返回**原任务**（幂等）
- URL 只校验域名归属；内容有效性由采集过程判断（打不开/非帖子 → 任务 failed 带错误码）

```jsonc
// 响应（实测）
{ "ok": true, "data": { "task": {
  "taskId": "fb-post-20261105-180312-p3-45f8",
  "platform": "facebook", "action": "post",
  "target": { "url": "https://..." },
  "engine": "pi", "priority": 3, "status": "pending",
  "retryCount": 0, "createdAt": 1793872992181,
  "startedAt": null, "completedAt": null, "resultRef": null, "error": null
} } }
```

### 2.4 批量创建 —— `POST /api/v1/tasks/batch`

```jsonc
{ "tasks": [ { "platform": "...", "action": "post", "target": { "url": "..." } }, ... ] }  // 1~50 条
```

响应：`{ "ok": true, "data": { "results": [ { "task": {...}, "deduped": true } ], "dedupedCount": 3, "total": 10 } }`（命中去重的条目复用原任务）。

### 2.5 查询任务列表 —— `GET /api/v1/tasks`

| 参数 | 说明 |
|---|---|
| `platform` / `status` | 过滤（枚举见 §1.3） |
| `limit` / `offset` | 分页（默认 50 / 0） |

响应：`{ "ok": true, "data": { "tasks": [TaskEnvelope...], "total": 12, "limit": 1, "offset": 0 } }`

### 2.6 任务详情 / 结果 / 产物 / 取消

| 端点 | 说明 |
|---|---|
| `GET /api/v1/tasks/:taskId` | 单任务信封 |
| `GET /api/v1/tasks/:taskId/result` | 采集结果（成功后），结构见 §3 |
| `GET /api/v1/tasks/:taskId/artifacts` | 产物清单（截图/媒体源文件/raw 登记） |
| `POST /api/v1/tasks/:taskId/cancel` | 取消（仅 pending/running 可取消） |

### 2.7 账号管理

| 端点 | 说明 |
|---|---|
| `GET /api/v1/accounts` | 账号列表（密码/TOTP 不回传，只回 `hasPassword`/`hasTotp` 布尔） |
| `GET /api/v1/accounts/:id` | 单账号 |
| `POST /api/v1/accounts` | 创建：`{"platform":"facebook","username":"+8613...","password":"...","totp":"..."}`；`loginMethod` 默认 password；Google OAuth 依赖用 `oauthAccountId` |
| `PATCH /api/v1/accounts/:id` | 更新（部分字段） |
| `DELETE /api/v1/accounts/:id` | 删除 |
| `POST /api/v1/accounts/:id/login` | 触发登录，返回 `{ "data": { "jobId": "..." } }`（异步） |
| `GET /api/v1/accounts/login-jobs/:jobId` | 查登录任务进度/结果 |
| `POST /api/v1/accounts/:id/check` | 登录态检查 |
| `POST /api/v1/accounts/:id/cookies` | 导入 cookie 快照 |

账号状态：`logged_in | logged_out | unknown | error`。

### 2.8 错误码速查

| code | 场景 |
|---|---|
| `TASK_NOT_FOUND` / `NOT_FOUND` | 任务/账号不存在 |
| `INVALID_BODY` / `INVALID_BATCH` | 请求体校验失败（message 含字段明细） |
| `NOT_CANCELABLLE` | 任务已终态不可取消 |
| `EXTRACT_ERROR` / `ENV_*` / `ENGINE_CRASHED` | 采集失败（`ENV_*` 为环境故障可重试；其余进 AI 修复队列） |
| `UNAUTHORIZED` | token 缺失/错误 |

---

## 3. 采集结果结构（`GET /tasks/:id/result` 的 `data`）

以 facebook post 实测为例：

```jsonc
{ "ok": true, "task": "fb-post-20261105-180312-p3-45f8",
  "data": {
    "platformPostId": "28228305410175652",
    "url": "https://www.facebook.com/groups/291053670994201/posts/28228305410175652/",
    "title": "Yoshiko Isobe's Post",
    "text": "2026.11.2  Fujisaki Taniguchi Port, Fujisaki City",
    "author": { "url": "https://.../user/100005530058987/", "name": "Yoshiko Isobe", "username": "", "avatarUrl": null },
    "media": { "images": ["https://scontent..."], "videos": [] },
    // 平台/动作不同结构不同（group/account 各有 schema，契约在 contract/src/）
  } }
```

失败时 `data` 为 null，任务信封的 `error: { code, message }` 说明原因。

---

## 4. Kafka 对接（内网采集节点模式）

### 4.1 拓扑

```
hb(外网对接) ──命令──> <prefix>.commands ──> 采集节点消费执行（节点出站连 broker）
hb(外网对接) <──回复── <prefix>.replies  <──（带原命令 id 关联，实现请求-响应）
hb(外网对接) <──结果── <prefix>.results  <── 任务终态主动推送（REST 下发的也推）
hb(外网对接) <──心跳── <prefix>.heartbeat <─ 15s/跳（健康状态 + 任务统计快照）
```

采集机在内网、外网不可达时用此模式：**节点只需允许出站连接到 broker**，hb 与节点通过 broker 中转，无任何入站暴露。

### 4.2 Topic 与消息格式

| Topic | 方向 | 内容 |
|---|---|---|
| `magpie.commands` | hb → 节点 | 命令（见 §4.3） |
| `magpie.replies` | 节点 → hb | 命令回复 |
| `magpie.results` | 节点 → hb | 任务终态推送 |
| `magpie.heartbeat` | 节点 → hb | 心跳（15s） |

> 前缀 `magpie` 可配（设置页 / settings.kafkaTopicPrefix）。**部署时需预建 4 个 topic**（auto-create 有元数据传播延迟，消费端会报 topic-partition 错误）。

**命令**（发到 `.commands`，JSON）：

```jsonc
{ "id": "hb-cmd-001",           // hb 自定义，回复原样带回用于关联
  "type": "task.create",
  "payload": { "platform": "facebook", "action": "post", "target": { "url": "https://..." } },
  "ts": 1793872992181 }
```

**回复**（`.replies`）：

```jsonc
{ "id": "hb-cmd-001", "ts": 1793872992189, "ok": true,  "data": { "task": { "taskId": "fb-post-..." } } }
{ "id": "hb-cmd-002", "ts": 1793872993000, "ok": false, "error": { "code": "...", "message": "..." } }
```

**结果推送**（`.results`，实测样例）：

```jsonc
{ "taskId": "fb-post-20261105-180312-p3-45f8", "platform": "facebook", "action": "post",
  "targetUrl": "https://...", "status": "success", "completedAt": 1793872998426,
  "nodeId": "yao", "ts": 1793872998426,
  "result": { "platformPostId": "...", "title": "...", "text": "...", "author": {...}, "media": {...} } }
// 失败时：status: "failed" + errorCode/errorMessage，无 result
```

**心跳**（`.heartbeat`）：

```jsonc
{ "nodeId": "yao", "ts": 1793877067504, "status": "online",
  "restHealth": { "ok": true, "db": true, "chrome": {...}, "kafka": {...} },
  "stats": { "totals": {...}, "today": {...} } }
```

hb 侧监控规则：按 nodeId 记录最近心跳时间，超 45s 无心跳判定节点离线告警。

### 4.3 命令 type 清单（payload 同 REST 对应请求体）

| type | 等价 REST | payload |
|---|---|---|
| `health.get` | GET /api/v1/health | — |
| `stats.get` | GET /api/v1/stats | — |
| `tasks.list` | GET /api/v1/tasks | `{ "filter": { "platform": "...", "status": "...", "limit": 50 } }` |
| `task.get` | GET /tasks/:id | `{ "taskId": "..." }` |
| `task.create` | POST /tasks | 完整创建请求体 |
| `tasks.batch` | POST /tasks/batch | `{ "tasks": [...] }` |
| `task.cancel` | POST /tasks/:id/cancel | `{ "taskId": "..." }` |
| `task.result` | GET /tasks/:id/result | `{ "taskId": "..." }` |
| `task.artifacts` | GET /tasks/:id/artifacts | `{ "taskId": "..." }` |
| `accounts.list` | GET /accounts | — |
| `account.get` / `account.update` / `account.delete` | 对应账号端点 | `{ "accountId": "..." }`（+变更字段） |
| `account.create` | POST /accounts | 完整创建请求体 |
| `account.login` | POST /accounts/:id/login | `{ "accountId": "..." }` |
| `account.loginStatus` | GET /login-jobs/:jobId | `{ "jobId": "..." }` |
| `account.check` | POST /accounts/:id/check | `{ "accountId": "..." }` |
| `account.cookies` | POST /accounts/:id/cookies | `{ "accountId": "...", ... }` |

未知 type 回复 `error.code = UNKNOWN_COMMAND`。

### 4.4 hb 侧对接示例（Node kafkajs）

```js
const { Kafka } = require('kafkajs');
const k = new Kafka({ clientId: 'hb-upstream', brokers: ['broker1:9092'] });
const producer = k.producer();
const consumer = k.consumer({ groupId: 'hb-consumer' });

(async () => {
  await producer.connect(); await consumer.connect();
  // 订阅三类回传消息
  for (const t of ['magpie.replies', 'magpie.results', 'magpie.heartbeat'])
    await consumer.subscribe({ topic: t, fromBeginning: false });
  consumer.run({ eachMessage: async ({ topic, message }) => {
    const msg = JSON.parse(message.value.toString());
    if (topic === 'magpie.replies')  console.log('命令回复:', msg.id, msg.ok);
    if (topic === 'magpie.results')  console.log('任务完成:', msg.taskId, msg.status);
    if (topic === 'magpie.heartbeat') console.log('心跳:', msg.nodeId, msg.status);
  } });
  // 下发采集任务
  await producer.send({ topic: 'magpie.commands', messages: [{ value: JSON.stringify({
    id: 'hb-' + Date.now(), type: 'task.create', ts: Date.now(),
    payload: { platform: 'facebook', action: 'post', target: { url: 'https://www.facebook.com/groups/xxx/posts/yyy/' } }
  }) }] });
})();
```

推荐对接模式：**发命令后不等回复，直接消费 `.results` 等任务终态**（回复仅用于创建确认/同步查询）；所有结果以 `taskId` 幂等落库。

---

## 5. 本地调试环境（当前运行中）

| 项 | 值 |
|---|---|
| REST Base URL | `http://127.0.0.1:7421` |
| 鉴权 | 未配置 token（直连可用） |
| Kafka broker | `127.0.0.1:19092`（docker 容器 `magpie-kafka`，apache/kafka:3.9.0） |
| Topic 前缀 | `magpie`（topics 已预建） |
| 节点 ID | `yao` |
| 服务版本 | v0.1.0 |

快速冒烟：

```bash
curl http://127.0.0.1:7421/api/v1/health
curl -X POST http://127.0.0.1:7421/api/v1/tasks -H 'content-type: application/json' \
  -d '{"platform":"facebook","action":"post","target":{"url":"https://www.facebook.com/groups/291053670994201/posts/28228305410175652/"}}'
```

## 6. 对接 checklist（hb 侧）

- [ ] 网络确定对接模式：可直连 → REST；不可直连 → Kafka
- [ ] Kafka 模式：与节点约定 broker 地址/前缀/groupId，预建 4 个 topic
- [ ] 按 §4.4 消费 `.results`（主）/ `.replies`（确认）/ `.heartbeat`（监控）
- [ ] 按 `taskId` 幂等处理结果；失败任务读 `errorCode`（`ENV_*` 可重试）
- [ ] 心跳监控：45s 无心跳告警
- [ ] 与采集方确认鉴权 token（如启用）
