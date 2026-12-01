# 采集脚本模块（scrapers）

> **采集执行全流程脚本驱动**（2026-11-05 用户拍板）：本目录的脚本即「具体的采集脚本」，每平台×动作一个，确定性执行、零 LLM、秒级出结果。

## 布局

```
scrapers/<平台>/<动作>/
  提取脚本（实现于 server/src/extractors/<平台>.ts 的 DeterministicExtractor，
          通过 extractCountsisFromAria 等规范化；注册表见 extractors/index.ts）
```

> 历史说明：脚本实现目前集中在 `server/src/extractors/`（15 个注册条目），本目录是它的**模块视图**；后续如需按文件拆分再物理迁移。UI「采集脚本」页展示的清单 = `listScrapers()` 注册表实况。

## 执行链路

scheduler 派单 → `findExtractor(platform, action)` → 有脚本：直接执行（导航 + 页面内提取 + 规范化 + schema 校验）→ result.json；无脚本：任务 `failed(NOT_SCRIPTED)`，进 AI 修复队列/脚本开发流程。

## 脚本化进度

| 平台 | post | group | account |
|---|---|---|---|
| facebook | ✅ | ✅ 2026-11-05 | ✅ |
| x | ✅ | ➖ 平台不支持 | ✅ |
| instagram | ✅ | ➖ 平台不支持 | ✅ |
| threads | ✅ | ➖ 平台不支持 | ✅ |
| youtube | ✅ | ➖ 平台不支持 | ✅ |
| tiktok | ✅ | ➖ 平台不支持 | ✅ |
| reddit | ✅ | ✅ 2026-11-05 | ✅ |

（以 `GET /scrapers` 实时清单为准；group 仅 facebook/reddit 支持，其余平台均不支持；AI 辅助开发流程见 `../ai/README.md`）
