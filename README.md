# Magpie Collector

> 自建社媒采集平台：pi-agent 引擎驱动本机 Chrome（人工登录态），采集 账号 / 群组 / 帖子 三件套，
> 内置 AI 自动修复失败任务的采集脚本、桌面端工作台 + 数据大屏。

## 特性

- **中心-引擎架构**：Fastify 中心服务（任务调度/存储/统计）+ engine-pi 采集引擎（CDP 接管专用 Chrome）
- **多平台**：Facebook / X / Reddit / Instagram / YouTube / TikTok / Threads
- **多形态**：账号主页、群组、帖子（reel / watch / 直播 / 图片 / 纯文本）、登录态检测
- **AI 修复闭环**：采集脚本因页面结构变化失败时，AI 基于 HTML 现场 + 平台技能文档自动生成补丁并回归验证
- **桌面端**（Electron）：工作台（引导式首页）+ 数据大屏（ECharts 科技风，1920×1080 等比缩放）
- **yt-dlp 集成**：视频帖自动下载（从运行中的 Chrome 无损导出 cookie）
- **离线安装包**：NSIS 引导式安装，内嵌 Node 运行时，无外部依赖

## 架构

```
┌─────────────────────────────────────────────┐
│ desktop (Electron)                          │
│   工作台 /index.html  ·  大屏 /bigscreen.html │
└──────────────┬──────────────────────────────┘
               │ HTTP (127.0.0.1:7421)
┌──────────────▼──────────────────────────────┐
│ server (Fastify + better-sqlite3/drizzle)   │
│   任务 CRUD · 调度器 · 统计 · workbench API  │
├─────────────────────────────────────────────┤
│ engine-pi (采集引擎 SPI)                     │
│   Playwright CDP 接管专用 Chrome :9222       │
│   skills/ 平台采集技能文档（选择器策略基线）    │
│   ai-repair: 失败 → AI 补丁 → 回归验证        │
└─────────────────────────────────────────────┘
```

## 目录

| 目录 | 说明 |
|---|---|
| `contract/` | 数据契约（任务/结果统一 schema，TypeScript 类型） |
| `server/` | 中心服务（调度、存储、统计、AI 修复编排） |
| `engine-pi/` | pi 采集引擎（CDP 接管、媒体下载、技能加载） |
| `desktop/` | Electron 桌面端（工作台 + 大屏窗口） |
| `ui/` | 工作台与大屏的静态页面（无构建，ECharts 本地 vendor） |
| `web/` | Nuxt 管理界面（可选，多节点视角） |
| `skills/` | 各平台采集技能文档（DOM 结构基线，AI 修复的依据） |
| `docs/` | 设计文档与路线图 |

## 快速开始

前置：Node ≥ 22、pnpm ≥ 9、本机 Chrome。

```bash
# 1. 安装依赖
pnpm install

# 2. 启动专用采集 Chrome（CDP :9222）
pwsh scripts/start-chrome.ps1

# 3. 启动中心服务（tsx watch）
pnpm dev:server

# 4. 桌面端（或浏览器直接打开 http://127.0.0.1:7421/）
cd desktop && npx electron .
```

登录：桌面端「登录管理」逐个平台打开并人工登录，登录态持久化在专用 Chrome profile。

## 打包安装程序

```bash
pnpm build          # 先出 workspace 产物（contract/engine-pi/server dist）
cd desktop
npm run dist        # server.pak（pnpm deploy 实体化 + tar 单档案）+ electron-builder NSIS → release/
```

依赖：Windows 自带 tar（System32 bsdtar，打包与首启解包都用它）、 yt-dlp（可选，视频帖下载；放 `scripts/yt-dlp.exe`）。

## AI 修复闭环

采集脚本全部为确定性 DOM 提取（可回放）。页面结构变化导致失败时：

1. 失败现场（HTML 快照 + 错误码）入库
2. AI 读取 `skills/<platform>/<action>/SKILL.md`（结构基线）+ 失败现场 → 生成补丁
3. 补丁在真实页面回放验证，通过才上线（`server/test/replay.ts`）

## License

MIT
