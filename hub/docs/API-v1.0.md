# Magpie Hub 消费者接口文档 v1.0

> 发布：2026-11-09 ｜ 服务：`http://127.0.0.1:7430`（内网，无鉴权）
> 读者：hb 等数据消费者。本文取代《Magpie Collector 系统对接手册（API v1 + Kafka）》中通道部分；
> 《hb业务侧对接要求与确认清单 v2》（2026-11-06 定稿）中**数据契约、错误码、幂等语义、媒体方案全部继承有效**，仅「任务下发/结果获取通道」按本文变更（hub 编排面引入）。

---

## 0. 架构定位与消费者边界

```
消费者(hb) ──POST /api/jobs──▶ hub(127.0.0.1:7430) ──commands──▶ 采集节点(本机/pc119)
    ▲                              │ 落库 magpie_hub                      │
    ├──Kafka magpie.data.*─────────┤ 分发                                  │
    └──GET /api/data/*（补拉）◀─────┘                                       └─ results ─▶ hub 回填
```

- 消费者**只与 hub 交互**（REST + Kafka data.*），不直连节点、不消费 `magpie.results`
- 登录态/账号池/并发风控/去重窗口对消费者黑盒（v2 §四 继承）
- 采集节点在线性、心跳、去重、补推全部由 hub+节点自治

## 1. 任务下发

### POST /api/jobs

```json
{
  "platform": "facebook",           // facebook|x|instagram|threads|youtube|tiktok|reddit
  "action": "post",                 // post|account|group
  "targetUrl": "https://www.facebook.com/groups/291053670994201/posts/28228305413508985/",
  "priority": 3,                    // 1-5，可选，默认 3（大=优先）
  "consumer": "hb-prod",            // 消费者标识（来源审计）
  "externalId": "1762420000000_mppost_a1b2"  // 可选：消费者侧业务任务号，原样回传可作查询锚点
}
```

**响应 `202`**（同步回执，替代 v2 的 5s replies 等待）：

```json
{ "taskId": "fb-post-20261109-142521-h1-3s67", "externalId": "1762420000000_mppost_a1b2", "dispatched": true }
```

- `400 INVALID_JOB`：参数校验失败（platform/action/targetUrl 非法）
- `dispatched=true` 已投递节点队列；`false` 暂无在线节点（任务保持 queued，节点上线自动补投）
- **同 URL 去重窗口**：节点侧 30 分钟内已成功采集的 URL 直接补推上次结果，消费者幂等无感

### GET /api/jobs/:taskId

按 hub `taskId` **或** `externalId` 查询（取该 externalId 最近一条）：

```json
{ "task": { "task_id": "fb-post-...-h1-3s67", "external_id": "...", "status": "success",
            "node_id": "pc119", "real_task_id": "fb-post-...-p3-eee3", "error_code": null, ... } }
```

- 状态机：`queued → dispatched → success|failed|timeout|canceled`
- `status=success` 时数据已落 hub（posts/profiles/groups_info），并通过 `magpie.data.*` 分发——**消费者通常无需轮询任务状态，订阅分发即可**
- 失败时 `error_code` + `error_message`（运营可读中文），错误码清单见 §5

## 2. 数据获取（二选一或并用）

### 2.1 Kafka 订阅（推荐，实时）

| Topic | 内容 | 消息形态（plain JSON, UTF-8） |
|---|---|---|
| `magpie.data.posts` | 新帖/帖子互动数变化 | `{type, platform, refId, taskId, data, ts}` |
| `magpie.data.accounts` | 新账号资料/资料变化 | 同上 |
| `magpie.data.groups` | 新群组信息/群组信息变化 | 同上 |

**事件类型**（`type` 字段）：

| type | 语义 | 消费者动作建议 |
|---|---|---|
| `post.new` / `profile.new` / `group.new` | 首次采集入库 | insert |
| `post.metrics` / `profile.stats` / `group.stats` | 实体已存在，互动/统计数字变化 | update 互动量（v2 的互动跟踪由此驱动） |
| `post.seen` / `profile.seen` / `group.seen` | 重复采集但数据无变化 | **不推送**（这三个事件不进 data.*，仅内部记录） |

- 投递语义 at-least-once：消费者按 `(platform, refId)` 幂等 upsert
- 消费组建议 `hb-data-{env}`；分区 3；broker `127.0.0.1:9092`
- `refId` = 平台侧 ID（platformPostId / platformUserId / platformGroupId），即 v2 各表必填幂等键

### 2.2 REST 补拉（兜底/批量初始化）

| 端点 | 参数 | 说明 |
|---|---|---|
| `GET /api/data/posts?platform=&groupId=&since=&limit=` | since=毫秒 epoch，limit ≤500 默认 100 | 按 last_updated_at 倒序 |
| `GET /api/data/profiles?platform=&limit=` | 同上 | |
| `GET /api/data/groups?platform=&limit=` | 同上 | |

返回 `{posts: [...]}` / `{profiles: [...]}` / `{groups: [...]}`，字段即 §3 数据契约 + `metrics_history`（JSON 数组，互动量滚动历史，上限 200 条）。

## 3. 数据契约（继承 v2 §三，全部有效）

- 时间戳：毫秒 epoch UTC；null/缺省=未采集到；计数归一化数字；平台枚举同 v2
- 媒体：**节点直传 MinIO**，`media[]` / `avatarUrl` / `coverUrl` 为公共可访问 URL（`http://127.0.0.1:9000/magpie-media/...`）；失败条目记 `extra.uploadFailed` + `extra.sourceMedia`
- 必填字段：post（platformPostId/url/text/author.name/publishedAt/media）、account（platformUserId/url/name）、group（platformGroupId/url/name）——节点 SCHEMA_INVALID 自检拦截，脏数据不出节点

## 4. 失败与超时语义（继承 v2 §五）

- 消费者 10 分钟无终态可判 failed 兜底；`GET /api/jobs/:taskId` 可查中间态
- 节点 `success/failed` 全终态推 hub；hub 落库 + 分发
- 去重补推：节点 30min 窗口命中时自动补推上次结果（v2 定稿项），语义对消费者透明

## 5. 错误码清单（继承 v2 定稿）

`LOGIN_REQUIRED`（登录态失效）`PERMISSION_DENIED` `NOT_FOUND` `EXTRACT_ERROR` `SCRIPT_FAILED` `SCHEMA_INVALID` `NETWORK_UNREACHABLE` `ABORT` `ENV_CHROME_UNREACHABLE` `TIMEOUT`

## 6. 联调通过标准（hub 版，改造自 v2 §七）

1. hb POST /api/jobs 三线任务（fb 帖/账号/群组各 1，带 externalId）→ 202 回执 → data.* 收到 `*.new`/`*.metrics` 事件，必填字段全量，媒体 URL 可访问
2. 失败场景：提交不可达 URL → data 分发或 GET /api/jobs 查到 failed + 可读 errorMessage
3. 通道故障：无节点在线时提交 → 202 `dispatched=false`（queued），节点恢复后自动执行——**比 v2 的 5s 超时判失败更优，不产生脏任务**
4. 幂等：同 taskId/externalId 重复处理，hb 数据不重复不翻转
5. 补拉兜底：断订期间用 GET /api/data/* 追平，无数据缺口
6. 节点健康：GET /api/nodes 可见 online 节点；停节点 45s 后转 offline

## 7. 辅助管理端点（hb 一般不用，运维用）

`GET /healthz` ｜ `GET /api/nodes` 节点在线 ｜ `POST/GET/PATCH/DELETE /api/targets` 目标管理 ｜ `POST/GET/PATCH/DELETE /api/plans` + `POST /api/plans/tick` 采集计划

---

*v1.0 实况与代码一致（2026-11-09 部署 @124）。变更需同步本文并升版本号。*
