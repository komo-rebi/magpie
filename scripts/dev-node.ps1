# Magpie 本机节点形态切换（开发机专用）
# 用法：
#   powershell -File scripts\dev-node.ps1 on    # 开发模式：停 desktop，起 tsx server（改代码即时生效），写 .dev-mode 标记
#   powershell -File scripts\dev-node.ps1 off   # 节点模式：停 tsx，删标记，起 Magpie desktop（托盘/Chrome 守护）
# desktop 启动时会检测 .dev-mode 标记：存在则弹窗「目前正在开发阶段，请先关闭 dev」并退出（防双开冲突）
$ErrorActionPreference = 'Stop'

$DevFlag = Join-Path $env:APPDATA 'Magpie Collector\.dev-mode'

function Test-Port7421 { (Get-NetTCPConnection -LocalPort 7421 -State Listen -ErrorAction SilentlyContinue) -ne $null }

function Test-DevServerAlive {
    # 7421 在监听且是 tsx dev（CommandLine 含 tsx + src）才算 dev 在跑
    if (-not (Test-Port7421)) { return $false }
    $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -like '*tsx*' -and $_.CommandLine -like '*src*index.ts*' }
    return ($null -ne $p)
}

function Stop-Desktop {
    Get-Process -Name 'Magpie Collector' -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 2
}

function Stop-DevServer {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -like '*magpie-collector*server*src*index.ts*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
}

function Start-DevServer {
    $root = Split-Path -Parent $PSScriptRoot  # 仓库根 = scripts 的上级
    $serverDir = Join-Path $root 'server'
    Start-Process -FilePath 'npx.cmd' -ArgumentList 'tsx','src/index.ts' -WorkingDirectory $serverDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $serverDir 'server.log') `
        -RedirectStandardError (Join-Path $serverDir 'server.err.log')
}

function Start-Desktop {
    $exe = Join-Path $env:LOCALAPPDATA 'Programs\Magpie Collector\Magpie Collector.exe'
    Start-Process -FilePath $exe
}

$mode = $args[0]
switch ($mode) {
    'on' {
        Write-Host '[dev] 停 desktop...' -ForegroundColor Cyan
        Stop-Desktop
        # 已有 dev 在跑则不重复起（幂等）
        if (Test-DevServerAlive) {
            Write-Host '[dev] dev server 已在运行，直接复用' -ForegroundColor Yellow
        } else {
            Write-Host '[dev] 起 tsx server（仓库 src）...' -ForegroundColor Cyan
            Start-DevServer
            $waited = 0
            while (-not (Test-Port7421) -and $waited -lt 45) { Start-Sleep -Seconds 3; $waited += 3 }
        }
        # 写互斥标记（desktop 见到即拒启）
        $flagDir = Split-Path -Parent $DevFlag
        if (-not (Test-Path $flagDir)) { New-Item -ItemType Directory -Path $flagDir -Force | Out-Null }
        Set-Content -Path $DevFlag -Value "dev since $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -Encoding UTF8 -NoNewline
        if (Test-Port7421) { Write-Host '[dev] OK 开发模式已启动（tsx watch src，desktop 已被阻止）' -ForegroundColor Green }
        else { Write-Host '[dev] X 7421 未起，看 server/server.err.log；标记已清理' -ForegroundColor Red; Remove-Item $DevFlag -ErrorAction SilentlyContinue }
    }
    'off' {
        Write-Host '[node] 停 tsx server...' -ForegroundColor Cyan
        Stop-DevServer
        Remove-Item $DevFlag -ErrorAction SilentlyContinue
        Write-Host '[node] 起 Magpie desktop...' -ForegroundColor Cyan
        Start-Desktop
        Start-Sleep -Seconds 12
        if (Test-Port7421) { Write-Host '[node] OK 节点模式已恢复（desktop + 托盘）' -ForegroundColor Green }
        else { Write-Host '[node] 首次启动解包较慢，30s 后再试；仍无则看 %APPDATA%\Magpie Collector\logs' -ForegroundColor Yellow }
    }
    default {
        Write-Host '用法: dev-node.ps1 on|off  (on=开发模式 tsx / off=节点模式 desktop)' -ForegroundColor Yellow
    }
}
