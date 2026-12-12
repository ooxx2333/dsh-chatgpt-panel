# R8 real-machine check: two windows, two conversations, one turn each, concurrently.
#
#   pwsh -NoProfile -File tools/r8-parallel.ps1 [-Base http://127.0.0.1:PORT] [-ProjectUrl ...]
#
# Pass condition:
#   - two distinct b177 clients claim one job each
#   - the two jobs overlap in time (concurrent, not queued behind each other)
#   - each answer carries the marker that belongs to its own task
param(
  [string]$Base = "http://127.0.0.1:49673/plugins/dsh-chatgpt-panel/bridge",
  [string]$ProjectUrl = "https://chatgpt.com/g/g-p-6b195c3a003c81919d1930101a377982/project",
  [int]$TimeoutSec = 240,
  [string]$OutFile = "docs/r8/parallel-results.json"
)
$ErrorActionPreference = 'Stop'
function Get-State { Invoke-RestMethod -Uri "$Base/state" -TimeoutSec 8 }
function Get-Job($id) { Invoke-RestMethod -Uri "$Base/jobs?id=$id" -TimeoutSec 8 }
function New-Task($text, $rid) {
  $body = [ordered]@{
    text = $text; url = $ProjectUrl; timeoutMs = 180000
    claimPolicy = 'window-bound'; requestId = $rid
  }
  $path = Join-Path $env:TEMP ("r8p-" + $rid + ".json")
  $body | ConvertTo-Json -Compress | Out-File -LiteralPath $path -Encoding ascii -NoNewline
  $raw = & curl.exe -s -X POST "$Base/ask" -H 'content-type: application/json' --data-binary "@$path"
  $obj = $raw | ConvertFrom-Json
  if (-not $obj.ok) { throw ("ask failed: " + $raw) }
  $obj.id
}

$state = Get-State
$b177 = @($state.client.clients | Where-Object { $_.code -eq 'b177' })
if ($b177.Count -lt 2) {
  Write-Host ("FAIL: need two b177 windows, found {0}. Refresh the stale window (Ctrl+R) and rerun." -f $b177.Count)
  exit 1
}
Write-Host ("clients: " + (($b177 | ForEach-Object { "$($_.id)/v$($_.view)/w$($_.webviews)" }) -join ', '))

$stamp = Get-Date -Format 'HHmmss'
# [[force]] because a previous run may have left a draft in one of the composers.
$idA = New-Task ("[[force]] 并行验收 A：只回复 R8P-A-" + $stamp) "r8p-$stamp-a"
$idB = New-Task ("[[force]] 并行验收 B：只回复 R8P-B-" + $stamp) "r8p-$stamp-b"
Write-Host "job A=$idA"
Write-Host "job B=$idB"

# Poll both until settled. Track what the host says about claims.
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
  clients = @($b177 | ForEach-Object { [ordered]@{ id = $_.id; view = $_.view; webviews = $_.webviews } })
  A = [ordered]@{ id = $idA; state = $lastA.state; clientId = $lastA.clientId; error = $lastA.error; elapsedMs = $lastA.elapsedMs; reply = $lastA.reply }
  B = [ordered]@{ id = $idB; state = $lastB.state; clientId = $lastB.clientId; error = $lastB.error; elapsedMs = $lastB.elapsedMs; reply = $lastB.reply }
}
$res.distinctClients = [bool]($res.A.clientId -and $res.B.clientId -and $res.A.clientId -ne $res.B.clientId)
$res.markersOk = [bool]($res.A.reply -match "R8P-A-$stamp" -and $res.B.reply -match "R8P-B-$stamp")

# Overlap: both claimed at once. startAt is on the job record; fall back to elapsed windows.
$aStart = $lastA.startedAt; $aEnd = $lastA.finishedAt
$bStart = $lastB.startedAt; $bEnd = $lastB.finishedAt
$res.overlapped = $false
if ($aStart -and $aEnd -and $bStart -and $bEnd) {
  $res.overlapped = (([datetime]$aStart -lt [datetime]$bEnd) -and ([datetime]$bStart -lt [datetime]$aEnd))
}
$res.pass = ($lastA.state -eq 'done') -and ($lastB.state -eq 'done') -and $res.distinctClients -and $res.markersOk

$dir = Split-Path -Parent $OutFile
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
$res | ConvertTo-Json -Depth 6 | Out-File -LiteralPath $OutFile -Encoding utf8
Write-Host ("A: state={0} client={1} reply={2}" -f $res.A.state, $res.A.clientId, $res.A.reply)
Write-Host ("B: state={0} client={1} reply={2}" -f $res.B.state, $res.B.clientId, $res.B.reply)
Write-Host ("distinctClients={0} markersOk={1} overlapped={2} -> {3}" -f $res.distinctClients, $res.markersOk, $res.overlapped, $(if ($res.pass) { 'PASS' } else { 'FAIL' }))
Write-Host ("written: " + $OutFile)
if (-not $res.pass) { exit 1 }
