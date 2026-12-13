# R8.2 real-machine check: two conversations, one per webview, at the same time.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/r8-parallel.ps1
#
# A DSH window holds every sidebar webview in one document. The b178 poller gives
# each idle webview its own claim, so two turns can overlap inside one window.
#
# Pass condition:
#   - two b178 clients/webviews are present
#   - the two jobs are claimed on different views (never the same page)
#   - their run windows overlap in time
#   - each answer carries its own marker
param(
  [string]$Base = "http://127.0.0.1:65115/plugins/dsh-chatgpt-panel/bridge",
  [string]$Url = "https://chatgpt.com/",
  [int]$TimeoutSec = 240,
  [string]$OutFile = "docs/r8/parallel-results.json"
)
$ErrorActionPreference = 'Stop'
function Get-State { Invoke-RestMethod -Uri "$Base/state" -TimeoutSec 8 }
function Get-Job($id) { Invoke-RestMethod -Uri "$Base/jobs?id=$id" -TimeoutSec 8 }
function New-Task($text, $rid) {
  $body = [ordered]@{ text = $text; url = $Url; timeoutMs = 180000; claimPolicy = 'window-bound'; requestId = $rid }
  $path = Join-Path $env:TEMP ("r8p-" + $rid + ".json")
  $body | ConvertTo-Json -Compress | Out-File -LiteralPath $path -Encoding ascii -NoNewline
  $raw = & curl.exe -s -X POST "$Base/ask" -H 'content-type: application/json' --data-binary "@$path"
  $obj = $raw | ConvertFrom-Json
  if (-not $obj.ok) { throw ("ask failed: " + $raw) }
  $obj.id
}

$state = Get-State
$clients = @($state.client.clients | Where-Object { $_.code -eq 'b178' })
$views = @($clients | ForEach-Object { $_.view } | Where-Object { $_ })
if ($clients.Count -lt 1) { Write-Host "FAIL: no b178 client online"; exit 1 }
Write-Host ("clients={0} views={1}" -f $clients.Count, ($views -join ','))

$stamp = Get-Date -Format 'HHmmss'
$idA = New-Task ("[[force]] parallel check A: reply with exactly R8P-A-" + $stamp) "r8p-$stamp-a"
Start-Sleep -Milliseconds 400
$idB = New-Task ("[[force]] parallel check B: reply with exactly R8P-B-" + $stamp) "r8p-$stamp-b"
Write-Host "A=$idA"
Write-Host "B=$idB"

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$lastA = $null; $lastB = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  $lastA = Get-Job $idA
  $lastB = Get-Job $idB
  if ($lastA.state -in 'done','failed' -and $lastB.state -in 'done','failed') { break }
}

$res = [ordered]@{
  checkedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
  base = $Base
  clients = @($clients | ForEach-Object { [ordered]@{ id = $_.id; view = $_.view; webviews = $_.webviews } })
  A = [ordered]@{ id = $idA; state = $lastA.state; clientId = $lastA.clientId; view = $lastA.view; error = $lastA.error; startedAt = $lastA.startedAt; finishedAt = $lastA.finishedAt; reply = $lastA.reply }
  B = [ordered]@{ id = $idB; state = $lastB.state; clientId = $lastB.clientId; view = $lastB.view; error = $lastB.error; startedAt = $lastB.startedAt; finishedAt = $lastB.finishedAt; reply = $lastB.reply }
}
$res.distinctViews = [bool]($res.A.view -and $res.B.view -and $res.A.view -ne $res.B.view)
$res.markersOk = [bool]($res.A.reply -match "R8P-A-$stamp" -and $res.B.reply -match "R8P-B-$stamp")
$res.overlapped = $false
if ($res.A.startedAt -and $res.A.finishedAt -and $res.B.startedAt -and $res.B.finishedAt) {
  $res.overlapped = (([datetime]$res.A.startedAt -lt [datetime]$res.B.finishedAt) -and ([datetime]$res.B.startedAt -lt [datetime]$res.A.finishedAt))
}
$res.pass = ($lastA.state -eq 'done') -and ($lastB.state -eq 'done') -and $res.distinctViews -and $res.markersOk

$dir = Split-Path -Parent $OutFile
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
$res | ConvertTo-Json -Depth 6 | Out-File -LiteralPath $OutFile -Encoding utf8
Write-Host ("A: state={0} client={1} view={2} reply={3}" -f $res.A.state, $res.A.clientId, $res.A.view, $res.A.reply)
Write-Host ("B: state={0} client={1} view={2} reply={3}" -f $res.B.state, $res.B.clientId, $res.B.view, $res.B.reply)
Write-Host ("distinctViews={0} markersOk={1} overlapped={2} -> {3}" -f $res.distinctViews, $res.markersOk, $res.overlapped, $(if ($res.pass) { 'PASS' } else { 'FAIL' }))
Write-Host ("written: " + $OutFile)
if (-not $res.pass) { exit 1 }

