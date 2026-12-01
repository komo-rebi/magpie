# Chrome 启动规范（engine-pi 专用）

> M1 已定：使用**专用 profile**，不碰日常 Chrome。人工在此 profile 登录一次平台账号（Facebook 等），登录态持久化在 profile 目录，引擎只接管不碰登录。

## 启动

```powershell
# 双击或命令行执行（先关闭已有 collector Chrome 实例）
.\scripts\start-chrome.ps1
```

等价于：

```
chrome.exe --remote-debugging-port=9222 --user-data-dir=<magpie-collector>/data/chrome-profile --no-first-run --no-default-browser-check
```

- 端口 `9222`（`COLLECTOR_CDP_PORT` 可改）
- profile 目录 `data/chrome-profile/`（git 忽略，持久化登录态/Cookie）
- 首次启动后人工完成平台登录，之后引擎复用

## 探活

```
curl http://127.0.0.1:9222/json/version
```

返回 JSON 即 CDP 就绪。引擎 `health()` 同此逻辑；不可达时任务留在队列（环境故障 ≠ 采集失败）。

## 约定

- 引擎通过 `connectOverCDP` 接管，不关闭浏览器进程；每任务新开 tab，结束关闭 tab
- 登录态失效 → 任务失败告警（M3），人工重新登录 profile
- 不要在此 profile 上做与采集无关的操作
