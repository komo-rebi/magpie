# 启动 collector 专用 Chrome（CDP 9222 + 持久 profile）
# 用法: .\start-chrome.ps1 [-Port 9222]
param(
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'

if ($Port -eq 0) {
    if ($env:COLLECTOR_CDP_PORT) { $Port = [int]$env:COLLECTOR_CDP_PORT } else { $Port = 9222 }
}

# magpie-collector 根目录（本脚本位于 scripts/ 下）
$collectorRoot = Split-Path -Parent $PSScriptRoot
$profileDir = Join-Path $collectorRoot 'data\chrome-profile'
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

# 探测 Chrome 可执行文件
$candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$chrome = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) {
    Write-Error "未找到 Chrome，请安装或手动指定路径"
    exit 1
}

# 探活 + 归属校验：9222 被占时，必须确认是我们自己的 profile，否则拒绝启动（防登录态存错地方）
$probe = $null
try { $probe = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 } catch {}
if ($probe) {
    $ours = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
        Where-Object {
            $_.CommandLine -match 'remote-debugging-port=9222' -and
            $_.CommandLine -match 'chrome-profile' -and
            $_.CommandLine -notmatch '--type='
        } | Select-Object -First 1
    if ($ours) {
        Write-Host "collector Chrome 已在运行 (CDP :$Port, $($probe.Browser))，无需重复启动" -ForegroundColor Yellow
    } else {
        $owner = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
            Where-Object { $_.CommandLine -match 'remote-debugging-port=9222' -and $_.CommandLine -notmatch '--type=' } |
            Select-Object -First 1
        $ownerDir = if ($owner -and $owner.CommandLine -match 'user-data-dir=([^\s]+)') { $Matches[1] } else { '未知' }
        Write-Host "错误：CDP :$Port 已被其他 Chrome 实例占用（profile: $ownerDir）" -ForegroundColor Red
        Write-Host "collector 需要专用 profile。请先关闭该 Chrome 实例（或让它的所有者关闭），再重新运行本脚本。"
        exit 1
    }
    exit 0
}

Write-Host "启动 collector Chrome: profile=$profileDir, CDP=$Port"
Start-Process -FilePath $chrome -ArgumentList @(
    "--remote-debugging-port=$Port",
    "--user-data-dir=`"$profileDir`"",
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1400,900'
)

# 等待 CDP 就绪
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $v = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
        Write-Host "CDP 就绪: $($v.Browser)" -ForegroundColor Green
        Write-Host "首次使用请在此 Chrome 中人工登录目标平台（登录态保存在专用 profile）"
        exit 0
    } catch {}
}
Write-Error "CDP 端口 $Port 未就绪，请检查 Chrome 是否正常启动"
exit 1
