# 采集平台 V1（自建采集平台 · 最简可用版）

| 项 | 内容 |
|---|---|
| **做什么** | 单 PC 采集平台：AI-agent（pi SDK）驱动本机 Chrome，采集 账号/群组/帖子 三件套；M4 对接 hb-ultra DA（业务侧零改动） |
| **时间** | 2026-10-28 启动 → 预计 11 月下旬收口（M0~M4 约 15~20 个投入日） |
| **代码模块** | [magpie-extend/magpie-collector/](../../magpie-extend/magpie-collector/)（独立 Node/TS 服务，不进 Maven 构建） |
| **状态** | 🟢 M0 ✅ M1 ✅ M2 ✅（2026-10-29，7 平台铺开）；下一步 M3 稳定化 |

## 里程碑进度

| 阶段 | 内容 | 投入 | 状态 |
|---|---|---|---|
| M0 | 骨架与契约（schema/server/API/库表） | 2~3天 | ✅ 2026-10-28 |
| M1 | 单动作端到端（post 采集成真数据） | 4~5天 | ✅ 2026-10-28 |
| M2 | 三件套补齐（account/group + 第二平台） | 5~7天 | ⬜ 下一步 |
| M2 | 三件套补齐（account/group + 第二平台） | 5~7天 | ⬜ |
| M3 | 稳定化（重试/告警/无人值守 72h） | 4~5天 | ⬜ |
| M4 | DA 对接与收口（SupportMode.collector） | 3~4天 | ⬜ |

详细任务清单见 [milestones/02-进度看板.md](milestones/02-进度看板.md)。

## 开工前待确认（✅ 2026-10-28 开工时确认，按推荐执行）

| # | 问题 | 结论 |
|---|---|---|
| Q1 | M1 首个平台 | Facebook（有 skill 资产 + 主业务场景） |
| Q2 | 存储 | SQLite（Drizzle ORM，保留迁 PG） |
| Q3 | server/引擎进程模型 | 同进程起步，M3 视情况隔离 |

## 文档索引

```
采集平台V1-20261028/
├── README.md              ← 本文件（任务总览）
├── milestones/
│   ├── 01-里程碑计划.md    M0~M4 目标/交付物/验收标准/风险
│   └── 02-进度看板.md      按里程碑的任务 checkbox（迭代中持续更新）
├── design/
│   ├── 01-总体设计.md      架构/概念模型/数据流/与 DA 关系
│   ├── 02-数据契约.md      account/group/post 统一 schema（v0 草案）
│   ├── 03-引擎扩展规范.md  CollectorEngine SPI + 未来引擎接入路径
│   ├── 04-DA对接设计.md    M4 对接 hb-ultra DA 的方案与字段映射
│   └── adr/0001-V1范围与技术选型.md
└── devlog.md              开发日志（按日追加，收口后归档）
```

> **文档归属约定**：本任务文件夹是唯一事实源（single source of truth）；模块目录
> `magpie-collector/docs/` 只放指针。M4 收口时，将稳定版规范（schema/SPI/对接协议）
> 归档回模块 docs，任务文件夹整体冻结存档。
