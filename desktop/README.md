# Magpie Collector 桌面版

Windows 采集机专用：一键安装、开机自启、托盘常驻、远程升级。

## 面向使用者（采集机）

### 一键安装
1. 双击 `MagpieCollector-Setup-x.y.z.exe`（装完自动启动，开机自启已开启）
2. 关闭窗口 = 缩到托盘继续采集；真正退出走托盘菜单「退出（停止采集）」

> **安装慢？** 多半是 Windows Defender 在逐个扫描 node_modules 上万小文件。
> 提前把安装目录（`%LOCALAPPDATA%/Programs/magpie-collector-desktop`）和数据目录
> （`%APPDATA%/Magpie Collector`）加入 Defender 排除项，安装和采集都会显著变快。

### 首次必做：登录采集平台
界面 → 登录管理 → 逐个平台点「打开并登录」，在弹出的专用 Chrome 里完成登录。
登录态存在共享 profile（`%APPDATA%/Magpie Collector/data/chrome-profile`），之后采集共用。

### 日常
- 界面 = `http://127.0.0.1:7421`（本机浏览器也能开，同一界面可远程访问）
- 下任务（单个/批量 `平台,动作,URL`）、看状态、停止、查结果（截图/视频在线预览）

### 设置项
| 项 | 说明 |
|---|---|
| 代理地址 | 作用于采集 Chrome（`--proxy-server`），改后需重启浏览器 |
| 浏览器路径 | 留空自动探测 Chrome；自定义 Chromium 亦可 |
| 自动清理 | 结果保留天数，0 = 永不清理（默认） |
| 升级源 URL | 远程升级文件服务器地址，空 = 仅手动检查 |
| API Token | 设置后所有 API 需带 `X-Api-Token`（远程访问时建议开启） |

### 远程升级
1. 构建机产出三件套：`MagpieCollector-Setup-x.y.z.exe` + `latest.yml` + `*.blockmap`
2. 上传到任意 HTTP 静态目录（如 `http://files.internal/magpie-collector/`）
3. 采集机设置页填该 URL → 应用每 4 小时自动检查；发现新版自动下载，弹窗确认后重启安装

## 面向构建者（开发机）

```bash
cd desktop
npm install          # 首次
npm run dist         # 构建 NSIS 安装包（含 server bundle + 内嵌 node.exe）
```

产物在 `desktop/release/`（Setup exe / latest.yml / blockmap）。

架构：Electron 壳（窗口/托盘/自启/升级）+ 独立 node.exe 子进程跑 `server/`（Fastify+调度器+Chrome watchdog）
+ Tabler 静态 UI。原生模块 ABI 与系统 Node 一致，无需 electron-rebuild。

打包三坑（已固化在 scripts 里）：pnpm workspace symlink 需 `pnpm deploy --legacy` 实体化；
better-sqlite3 二进制 postinstall 被忽略需手动拷贝；deploy 产物的 workspace 自引用链接必须删除。
