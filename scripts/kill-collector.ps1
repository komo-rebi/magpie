Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dist[/\\]index\.js' } |
  ForEach-Object {
    Write-Host "kill $($_.ProcessId): $($_.CommandLine)"
    Stop-Process -Id $_.ProcessId -Force
  }
Write-Host "---done---"
