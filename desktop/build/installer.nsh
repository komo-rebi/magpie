; NSIS 钩子脚本（electron-builder nsis.include）
; 背景：覆盖安装时旧 app 的内嵌 node.exe（resources\node.exe）还锁着 runtime/node_modules，
; 不杀则新版本首启解包 server.pak 覆盖被锁文件必失败（用户实弹：「依赖解包失败」根因）。
; 注意：NSIS 字符串里字面 $ 要写 $$；为免转义坑，PowerShell 一律用无 $_ 的简化语法。

!macro customInit
  ; 停旧版应用（改名前 Magpie / 现名 Magpie 都要兜）
  nsExec::Exec `taskkill /f /im "Magpie Collector.exe"`
  nsExec::Exec `taskkill /f /im "Magpie Collector.exe"`
  ; 停两代安装版内嵌的 node.exe（采集核心子进程，Where-Object 简化语法避免 $_）
  nsExec::Exec `powershell -NoProfile -Command "Stop-Process -Id (Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object ExecutablePath -like '*Collector*').ProcessId -Force -ErrorAction SilentlyContinue"`
  Sleep 800
!macroend
