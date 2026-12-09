param(
  [int]$MainPid = 15664,
  [string]$AppExe = 'D:\DeepseekHarness\DeepSeek Harness.exe',
  [string]$Evidence = 'C:\Users\123\Documents\deepseek-harness\default-workspace\v52f-evidence',
  [string]$StateDir = 'C:\Users\123\.dsh\chatgpt-bridge-probe',
  [string]$LogPath = 'C:\Users\123\Documents\deepseek-harness\default-workspace\v52f-evidence\v52f-restart.log'
)

$ErrorActionPreference = 'Continue'
function Log($msg) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('o'), $msg
  Add-Content -Path $LogPath -Value $line -Encoding UTF8
}

New-Item -ItemType Directory -Force -Path $Evidence | Out-Null
Log "START script; mainPid=$MainPid"

Start-Sleep -Seconds 25   # let the agent's turn finish before the app is killed
Log "killing DSH main tree"
& taskkill.exe /PID $MainPid /T /F 2>&1 | ForEach-Object { Log "taskkill: $_" }
Start-Sleep -Seconds 5

$alive = Get-Process -Id $MainPid -ErrorAction SilentlyContinue
Log ("main alive after kill: " + [bool]$alive)

Log "starting DSH Desktop"
Start-Process -FilePath $AppExe -WorkingDirectory (Split-Path $AppExe) | Out-Null

$hostPid = $null
$port = $null
$deadline = (Get-Date).AddSeconds(240)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  $cand = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'dsh-desktop-host' } |
    Select-Object -First 1
  if (-not $cand) { continue }
  $listen = Get-NetTCPConnection -OwningProcess $cand.ProcessId -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1
  if (-not $listen) { continue }
  $hostPid = $cand.ProcessId
  $port = $listen.LocalPort
  Log "host pid=$hostPid port=$port"
  break
}

if (-not $hostPid) {
  Log "ERROR host not detected within timeout"
  '{"ok":false,"error":"host-not-detected"}' | Set-Content -Path (Join-Path $Evidence 'v52f-postcheck-error.json') -Encoding UTF8
  exit 1
}

$base = "http://127.0.0.1:$port/plugins/dsh-chatgpt-bridge-probe"
$status = $null
$state = $null
for ($i = 0; $i -lt 40; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "$base/v5/status" -UseBasicParsing -TimeoutSec 5
    if ($r.StatusCode -eq 200) { $status = $r.Content; break }
  } catch { }
  Start-Sleep -Seconds 3
}
try {
  $s2 = Invoke-WebRequest -Uri "$base/v5/state" -UseBasicParsing -TimeoutSec 10
  if ($s2.StatusCode -eq 200) { $state = $s2.Content }
} catch { Log "state fetch error: $($_.Exception.Message)" }

if ($status) { Set-Content -Path (Join-Path $Evidence 'v52f-poststatus.json') -Value $status -Encoding UTF8; Log "status captured" } else { Log "status FAILED" }
if ($state) { Set-Content -Path (Join-Path $Evidence 'v52f-poststate.json') -Value $state -Encoding UTF8; Log "state captured" } else { Log "state FAILED" }

$main = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' } | Select-Object -First 1
$hostProc = Get-Process -Id $hostPid -ErrorAction SilentlyContinue

$queuePath = Join-Path $StateDir 'v51-queue.json'
$files = @{}
foreach ($f in @('v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json')) {
  $p = Join-Path $StateDir $f
  if (Test-Path $p) {
    $files[$f] = @{
      bytes = (Get-Item $p).Length
      sha256 = (Get-FileHash $p -Algorithm SHA256).Hash.ToLower()
      lines = (Get-Content $p | Measure-Object -Line).Lines
    }
  }
}

$post = @{
  at = (Get-Date).ToUniversalTime().ToString('o')
  mainPid = $MainPid
  newMainPid = if ($main) { $main.ProcessId } else { $null }
  newHostPid = $hostPid
  hostPort = $port
  hostStart = if ($hostProc) { $hostProc.StartTime.ToUniversalTime().ToString('o') } else { $null }
  statusOk = [bool]$status
  stateOk = [bool]$state
  hasAuditField = if ($status) { ($status -match '"audit"\s*:') } else { $false }
  files = $files
}
$post | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $Evidence 'v52f-postcheck.json') -Encoding UTF8
Log "DONE postcheck written"
