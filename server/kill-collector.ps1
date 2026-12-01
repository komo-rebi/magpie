Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dist[/\\]index\.js' } |
  ForEach-Object { Write-Host "$($_.ProcessId) :: $($_.CommandLine)" }
Write-Host "---scan done---"
