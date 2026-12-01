Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.CommandLine -match 'remote-debugging' } |
  ForEach-Object {
    Write-Host ("PID " + $_.ProcessId)
    Write-Host $_.CommandLine
    Write-Host "---"
  }
Write-Host "=== scan done ==="
