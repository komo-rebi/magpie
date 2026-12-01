# 采集脚本插件化方案：动态加载与热替换（解耦编译期注册表）

> 单号 tmwvvmf7a · POC 分支 `feature/plugin-extractor-poc` · 2026-11-25
> 目标：新增/替换提取脚本不再改代码+重新发版；脚本以 .mjs 文件投放，运行时动态加载，内置实现兜底。

## 1. 现状与问题

- `server/src/extractors/index.ts` 顶部静态 import 9 个平台模块 + `REGISTRY` 常量 → 新增/替换脚本必须改代码、重新构建部署；
- M3 的 `collector_script_versions`（hub MySQL）只做 content_hash 台账上报（`script-version.ts` 目录级 hash12 → `tasks.script_version`），**版本内容不参与运行时加载**，"换脚本" = 重新发版；
- 调度层 `scheduler.ts` → `findExtractor(platform, action)` → 静态表，契约类型在 `@magpie-collector/contract`。

## 2. 插件契约（与内置 `DeterministicExtractor` 完全同型）

```ts
// 插件文件：data/scripts/<platform>_<action>.mjs
// 形态一（推荐，工厂注入）：平台 API 只经 deps 注入，不裸 import 内部模块
export function create(deps) {
  // deps = { renderAndEval, normalizeCount, ExtractFailure }
  return {
    platform: 'x', action: 'post', kind: 'cdp',        // 必须与文件名语义一致
    async extract(ctx) {                               // ctx: ExtractContext
      // ctx = { taskId, targetUrl, workDir, dataDir, scriptVersion, logger?, signal? }
      return { ok: true, source: 'cdp-dom', data: { ... } };  // ExtractResult
    },
  };
}
// 形态二（自包含）：export default { platform, action, kind, extract }，工厂形态优先
```

- 输入 `ExtractContext`、输出 `ExtractResult` 与内置一致；**schema 校验不在插件内做**——加载器/`runExtractor` 统一过 `validateEngineData(result, action)`（contract），空数据/缺字段不得假成功；
- 插件失败抛错（建议 `deps.ExtractFailure`，可带 html 快照）或返回 `{ok:false,error}`，与内置同语义。

## 3. 加载器形态：同进程动态 import（POC 选定）vs 子进程沙箱

| 维度 | A. .mjs 动态 import + 缓存（同进程） | B. 子进程沙箱 |
|---|---|---|
| 接入成本 | 低（一个加载器模块，~150 行） | 高：ExtractContext/Result 需 IPC 序列化；`renderAndEval` 的 CDP 浏览器连接在主进程，需抽 IPC 服务 |
| 延迟 | 首次 import ~10ms，命中缓存 ~0ms | 每任务冷启动 ~100-300ms + IPC |
| 隔离性 | 弱：插件可抛异常/死循环带崩节点（缓解：超时+try/catch+白名单+hash 校验） | 强：崩溃不蔓延、可限制资源、可限 API 面 |
| 适用 | 脚本由**自己人**投放（内部台账管控） | 脚本来源不可信/第三方生态 |

**选择：POC 用 A**。理由：脚本来源是自有节点上报的内部脚本（M3 台账已有 content_hash 链路），威胁模型里"恶意脚本"权重低，"改版跟不上要快修"权重高；B 的 CDP IPC 化工程量大、收益当前用不上。文档保留 B 为演进方向（触发条件：开放外部脚本市场 / 需要资源配额）。

## 4. 加载器设计（`server/src/extractors/plugin-loader.ts`）

```
resolveExtractor(dataDir, platform, action, logger?)
  ├─ MAGPIE_PLUGIN_LOADER != 1 → 直接返回内置（开关默认关）
  ├─ platform/action 不在 contract PLATFORMS×ACTIONS 白名单 → 内置
  ├─ 读 data/scripts/registry.json（active 指针表）无该条目或 enabled=false → 内置
  ├─ 读 data/scripts/<platform>_<action>.mjs，sha256(content)
  │    ≠ registry.contentHash → 告警日志，拒绝加载 → 内置（防投递不完整/被篡改）
  ├─ 缓存键 (platform/action + hash)：hash 不变复用已加载模块（同进程 ESM 缓存天然幂等）
  ├─ 动态 import(pathToFileURL(file)) → mod.create(deps) ?? mod.default
  │    形状校验（platform/action 匹配 + extract 是函数）→ 失败告警 → 内置
  └─ 执行包装：extract() 包 Promise.race 超时（默认 60s, env 可调）
       插件抛错/超时 → 记录插件错误日志 → **自动回落内置实现**重跑（对任务透明）
```

调用点只有一处：`extractors/index.ts` 的 `runExtractor()`（调度器 `scheduler.ts` 与 HTTP 层均不改——它们只经 `runExtractor`/`findExtractor`，POC 保持两者签名不变）。

## 5. 注册表来源：本地目录 + DB 双源（POC 先本地，DB 为二期）

- **POC（本期）**：单源 = 节点本地 `data/scripts/registry.json`。投放动作 = SFTP 放 .mjs + 更新 registry（脚本化，后续包进 M3 控制台"下发"按钮）。content_hash 算法 = `sha256(文件原文)` hex64，**与 hub `collector_script_versions.content_hash` 同算法同值**（该表 char(64) 即 sha256 hex），两侧可互相对账。
- **二期（DB 源）**：hub 侧新增"版本激活"语义（当前表注释明确"不做热切换"，需加 `collector_script_active` 或 versions 加 status 列）→ 节点定期拉 `GET /hub/collector-scripts/:key/active` 拿 {contentHash, 下载地址} → 下载校验 hash → 落本地目录 → 本地 registry 变成本地缓存，加载逻辑不变。**加载器只认本地文件+本地指针**，DB 只是同步源，节点断网仍可用最后已知版本。

## 6. 版本切换与回滚、灰度

- **切换**：更新 registry.json 中该 `platform/action` 的 `contentHash` 指到新版本（.mjs 可按 `x_post.v2.mjs` 并存，指针指谁跑谁）→ 下一个任务即生效（缓存按 hash 键控，自动失效重载）；**无需重启节点**。
- **回滚**：指针改回旧 hash（旧文件仍在目录）即回滚；极端情况 `enabled:false` 或 `MAGPIE_PLUGIN_LOADER=` 去掉即全量回内置——**内置实现永远是热备**。
- **灰度**：registry 条目支持 `affinityTaskPrefix`/`affinityAccount`（POC 实现 task 前缀最简形态：仅命中前缀的任务用插件，其余内置）；二期 DB 源可按 `bound_node`/账号白名单灰度。POC 字段预留，验证以全量切换为准。

## 7. 安全边界（热加载脚本 = 在采集节点执行任意代码）

1. **目录限定**：只加载 `dataDir/scripts/*.mjs`；加载前 `resolve` 后校验前缀，防路径穿越；
2. **hash 校验（最低门槛）**：文件 sha256 必须与 registry 指针记录一致才加载——投递不完整/被篡改/传错的文件一律拒绝并告警；与 hub 台账对账（同算法）可发现"跑了没登记的脚本"；
3. **白名单**：platform/action 必须 ∈ contract 枚举；插件导出形状校验；
4. **超时**：单次 extract 强制超时（默认 60s），防死循环挂死调度；
5. **失败兜底**：加载失败、形状不对、执行抛错 → 一律自动回落内置实现，任务不因插件故障失败；插件侧错误全部结构化落 `task.log.jsonl`（step=plugin）；
6. **开关**：`MAGPIE_PLUGIN_LOADER=1` 才激活（默认关，119 生产零影响）；二期签名校验（ed25519，hub 下发时签名、节点公钥验签）列为 DB 源上线前置项。

## 8. POC 范围与验收

- 实现：`plugin-loader.ts` + `resolveExtractor` 接入 `runExtractor`；样例插件 `data/scripts/x_post.mjs`（x/post，逻辑与内置 xPost 相同）+ `registry.json`；vitest 单测覆盖加载器全部分支（开关/白名单/hash 不符/形状错误/超时/回落）。
- **验收（119 节点）**：同一 x/post 任务 URL，内置实现与插件实现各跑一次（连 119 本机 Chrome CDP），两侧 `validateEngineData` schema 校验均通过、核心字段一致，执行日志贴 DONE.md。
- **不改什么**：不动 119 生产链路（开关默认关；验证只投**新增文件**+临时验证脚本，不覆盖现有 dist、不重启生产进程）；不做热更新 UI；`findExtractor`/调度器/HTTP 层签名不变。

## 9. 分阶段上线建议（后续，不在本单）

1. **阶段 1**：本单 POC 合入（加载器+开关默认关）→ 生产零行为变化；
2. **阶段 2**：M3 控制台加"脚本下发"：web 上传 .mjs → hub 台账登记+内容存档 → 选目标节点 SFTP 投放 + 更新该节点 registry（人工触发，非自动）；
3. **阶段 3**：DB 激活语义（§5 二期）+ 按节点/账号灰度 + ed25519 签名校验；
4. **阶段 4**：试点 1 个真实改版修复走插件通道（如 X 改 testid），全流程时效对比发版通道；
5. **远期**：若开放第三方脚本，再评估子进程沙箱（§3 方案 B）。

## 10. 关键文件

| 文件 | 说明 |
|---|---|
| `server/src/extractors/plugin-loader.ts` | 加载器（新增） |
| `server/src/extractors/index.ts` | `resolveExtractor()` 接入 `runExtractor`（最小改动） |
| `data/scripts/x_post.mjs` / `data/scripts/registry.json` | 样例插件 + 指针表（运行时位置 data/scripts/ 为节点本地目录，gitignore；入库样例同内容存 `examples/plugins/`） |
| `server/test/plugin-loader.test.ts` | 加载器单测（新增，9 用例） |
| `scripts/verify-plugin-poc.mjs` | 119 双通道对比验证脚本（新增） |

## 11. POC 验收记录（2026-11-25 pc119 实测）

- 任务 URL：`https://x.com/shanyanggm/status/2120000679930687781`（当日 16:07 pc119 生产成功任务同 URL）
- 内置通道：extract ok=true，post schema 校验过，4926ms；插件通道（经真实加载器 hash 校验 8c9153b08a4e + 缓存 3ms 加载）：ok=true，schema 过，2915ms
- 核心字段 10 项（postId/url/text/author/like 4300/comment 701/repost 340/view/publishedAt/images 2）双通道完全一致，diffs=0
- 开关关闭形态（独立进程 MAGPIE_PLUGIN_LOADER=0）：pluginResolved=false，内置兜底生效
- 证据文件：`_tmp/poc-results/{run.log, poc-result.json, poc-switchoff.json}`；验证只投新增文件 + 临时目录脚本，生产进程未动
