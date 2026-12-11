# R7.1 会话上下文管理验收（b155 / 1.5.4）
# 1) 顺序两轮：turnKey 不重复、账本 lastTurnKey 跟到最后一轮
# 2) 单会话栅栏：同会话并发 -> 409 BUSY；跨会话并发 -> 409 CONVERSATION_BUSY
# 3) 幂等：同 requestId 重放 -> duplicate，不产生第二次发送
# 4) 账本落盘：conversations.json 存在且含本轮 turnKey
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.1-test.ps1 [-ConvId <id>]
# 默认会话是 R7.1 专用验收会话；原来的项目会话 6b1ad9b7-... 在 2026-12-11 已到
# ChatGPT 上下文上限（发送会停在 SEND_NOT_OBSERVED），不再适合当默认。
param(
  [string]$ConvId = '6b1bfa1f-ca00-83ee-9956-0ca9dff8cfd6',
  [string]$OtherConvId = '6b1bfa1f-ca00-83ee-9956-0ca9dff8cf99',
  [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($OutDir -eq '') { $OutDir = Join-Path $PSScriptRoot '..\docs\r7.1' }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$ConsoleLog = Join-Path $OutDir 'console.log'
function Log([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $line
  Add-Content -Path $ConsoleLog -Value $line -Encoding UTF8
}

function Find-BridgePort {
  $deadline = (Get-Date).AddSeconds(150)
  while ((Get-Date) -lt $deadline) {
    $ports = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalPort -gt 40000 -and $_.LocalPort -lt 65000 } |
      Select-Object -ExpandProperty LocalPort -Unique
    foreach ($port in $ports) {
      try {
        $r = & curl.exe -s -m 2 "http://127.0.0.1:$port/plugins/dsh-chatgpt-panel/bridge/state"
        if ($r -match '"code"') { return @{ port = $port; state = ($r | ConvertFrom-Json) } }
      } catch { }
    }
    Start-Sleep -Seconds 2
  }
  throw 'bridge not found within 150s'
}

$bridge = Find-BridgePort
$base = "http://127.0.0.1:$($bridge.port)/plugins/dsh-chatgpt-panel/bridge"
$code = $bridge.state.client.code
Log "bridge port=$($bridge.port) code=$code"

function BridgeGet([string]$path) {
  $raw = & curl.exe -s -m 15 "$base$path"
  return $raw | ConvertFrom-Json
}

function BridgePostRaw([string]$path, [hashtable]$payload) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress -Depth 5))
  $tmp = Join-Path $env:TEMP ('r71-' + [guid]::NewGuid().ToString('N') + '.json')
  [IO.File]::WriteAllBytes($tmp, $bytes)
  $raw = & curl.exe -s -m 20 -w "`n%{http_code}" -X POST -H 'Content-Type: application/json; charset=utf-8' --data-binary "@$tmp" "$base$path"
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  $parts = $raw -split "`n"
  $status = [int]($parts[-1])
  $bodyText = ($parts[0..($parts.Length - 2)] -join "`n").Trim()
  $body = if ($bodyText -ne '') { $bodyText | ConvertFrom-Json } else { $null }
  return @{ status = $status; body = $body }
}

function Wait-Job([string]$id, [int]$seconds = 300) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 1200
    try { $job = BridgeGet "/jobs?id=$id" } catch { continue }
    if ($job.state -eq 'done' -or $job.state -eq 'failed') { return $job }
  }
  return [pscustomobject]@{ state = 'timeout'; id = $id; meta = $null }
}

$results = [ordered]@{}
# requestId 必须每轮唯一：宿主对 requestId 的幂等记忆是进程内的，
# 固定 id 重跑会直接拿回上一轮（可能已 failed）的旧任务。
$run = Get-Date -Format 'HHmmss'
$state0 = BridgeGet '/state'
$conv0 = $state0.conversations | Where-Object { $_.id -eq $ConvId }
$baseJobs = if ($conv0) { [int]$conv0.jobs } else { 0 }
Log "baseline: jobs=$baseJobs lastTurnKey=$($conv0.lastTurnKey)"

# ---- 1) 顺序两轮 ----
$r1 = BridgePostRaw '/ask' @{ text = 'R7.1 顺序测试 A：只回复「R7.1 A」这几个字，不要别的话。'; conversationId = $ConvId; requestId = "$run-seq-a"; claimPolicy = 'headless'; timeoutMs = 180000 }
$jobA = Wait-Job $r1.body.id
Log "job A: state=$($jobA.state) turnKey=$($jobA.meta.turnKey) elapsed=$($jobA.meta.elapsedMs)"

$r2 = BridgePostRaw '/ask' @{ text = 'R7.1 顺序测试 B：只回复「R7.1 B」这几个字，不要别的话。'; conversationId = $ConvId; requestId = "$run-seq-b"; claimPolicy = 'headless'; timeoutMs = 180000 }
$jobB = Wait-Job $r2.body.id
Log "job B: state=$($jobB.state) turnKey=$($jobB.meta.turnKey) elapsed=$($jobB.meta.elapsedMs)"

$state1 = BridgeGet '/state'
$conv1 = $state1.conversations | Where-Object { $_.id -eq $ConvId }
$results.seq_both_done = ($jobA.state -eq 'done' -and $jobB.state -eq 'done')
$results.seq_turnkeys_distinct = [bool]($jobA.meta.turnKey -and $jobB.meta.turnKey -and $jobA.meta.turnKey -ne $jobB.meta.turnKey)
$results.ledger_jobs_delta = [bool]($conv1 -and [int]$conv1.jobs -eq $baseJobs + 2)
$results.ledger_last_turnkey = [bool]($conv1 -and $conv1.lastTurnKey -eq $jobB.meta.turnKey)
$results.ledger_has_assistant_count = [bool]($conv1 -and $null -ne $conv1.lastAssistantCount)

# ---- 2) 单会话栅栏 ----
$c1 = BridgePostRaw '/ask' @{ text = 'R7.1 并发测试 X：请写一段 150 字左右的中文说明，介绍会话上下文管理。'; conversationId = $ConvId; requestId = "$run-conc-x"; claimPolicy = 'headless'; timeoutMs = 180000 }
Log "concurrent X: status=$($c1.status) id=$($c1.body.id)"
Start-Sleep -Seconds 1
$c2 = BridgePostRaw '/ask' @{ text = 'R7.1 并发测试 Y：只回复「Y」。'; conversationId = $ConvId; requestId = "$run-conc-y"; claimPolicy = 'headless'; timeoutMs = 60000 }
$c3 = BridgePostRaw '/ask' @{ text = 'R7.1 跨会话测试 Z：只回复「Z」。'; conversationId = $OtherConvId; requestId = "$run-conc-z"; claimPolicy = 'headless'; timeoutMs = 60000 }
Log "same-conv retry: status=$($c2.status) error=$($c2.body.error)"
Log "other-conv retry: status=$($c3.status) error=$($c3.body.error) activeConv=$($c3.body.activeConversationId)"
$results.busy_same_conversation = [bool]($c2.status -eq 409 -and $c2.body.error -eq 'BUSY')
$results.conversation_busy_other = [bool]($c3.status -eq 409 -and $c3.body.error -eq 'CONVERSATION_BUSY')
$results.conversation_busy_reports_target = [bool]($c3.body.requestedConversationId -eq $OtherConvId)
$jobX = Wait-Job $c1.body.id 300
Log "job X: state=$($jobX.state) turnKey=$($jobX.meta.turnKey)"

# ---- 3) 幂等重放 ----
$i1 = BridgePostRaw '/ask' @{ text = 'R7.1 幂等测试：只回复「幂等 OK」这几个字，不要别的话。'; conversationId = $ConvId; requestId = "$run-idem-1"; claimPolicy = 'headless'; timeoutMs = 180000 }
$jobI = Wait-Job $i1.body.id
$asksBefore = [int](BridgeGet '/state').asks
$i2 = BridgePostRaw '/ask' @{ text = 'R7.1 幂等测试：只回复「幂等 OK」这几个字，不要别的话。'; conversationId = $ConvId; requestId = "$run-idem-1"; claimPolicy = 'headless'; timeoutMs = 180000 }
$asksAfter = [int](BridgeGet '/state').asks
$results.idempotent_replay = [bool]($i2.body.duplicate -eq $true -and $i2.body.id -eq $i1.body.id -and $asksAfter -eq $asksBefore)
Log "replay: duplicate=$($i2.body.duplicate) sameId=$($i2.body.id -eq $i1.body.id) asks=$asksBefore->$asksAfter"

# ---- 4) 账本落盘 ----
$home2 = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$ledgerPath = Join-Path $home2 'chatgpt-panel\bridge\conversations.json'
$results.ledger_file_persisted = Test-Path $ledgerPath
$ledger = if ($results.ledger_file_persisted) { Get-Content $ledgerPath -Raw | ConvertFrom-Json } else { @() }
$ledgerConv = $ledger | Where-Object { $_.id -eq $ConvId }
$results.ledger_file_has_conv = [bool]($null -ne $ledgerConv -and $ledgerConv.lastTurnKey -eq $jobI.meta.turnKey)
$results.code_b155 = ($code -eq 'b155')

$allPass = $true
foreach ($k in $results.Keys) { if ($results[$k] -ne $true) { $allPass = $false } }
$verdict = if ($allPass) { 'PASS' } else { 'FAIL' }
Log "verdict=$verdict"
foreach ($k in $results.Keys) { Log ("  {0,-32} {1}" -f $k, $results[$k]) }

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$summary = [pscustomobject]@{
  verdict = $verdict
  at = $stamp
  port = $bridge.port
  code = $code
  conversationId = $ConvId
  checks = $results
  jobA = @{ state = $jobA.state; turnKey = $jobA.meta.turnKey; messageId = $jobA.meta.messageId; elapsedMs = $jobA.meta.elapsedMs }
  jobB = @{ state = $jobB.state; turnKey = $jobB.meta.turnKey; messageId = $jobB.meta.messageId; elapsedMs = $jobB.meta.elapsedMs }
  jobX = @{ state = $jobX.state; turnKey = $jobX.meta.turnKey; elapsedMs = $jobX.meta.elapsedMs }
  jobI = @{ state = $jobI.state; turnKey = $jobI.meta.turnKey; messageId = $jobI.meta.messageId; elapsedMs = $jobI.meta.elapsedMs }
  busy = @{ sameConversation = @{ status = $c2.status; error = $c2.body.error }; otherConversation = @{ status = $c3.status; error = $c3.body.error; requested = $c3.body.requestedConversationId; active = $c3.body.activeConversationId } }
  ledger = @{ path = $ledgerPath; jobs = if ($conv1) { $conv1.jobs } else { $null }; lastTurnKey = if ($conv1) { $conv1.lastTurnKey } else { $null }; lastAssistantCount = if ($conv1) { $conv1.lastAssistantCount } else { $null } }
}
$summary | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $OutDir 'summary.json') -Encoding UTF8

$markdown = @(
  '# R7.1 会话上下文管理验收报告',
  '',
  "生成时间：$stamp",
  "桥接：端口 $($bridge.port)，client code=$code",
  "会话：$ConvId",
  '',
  '## 1. 顺序两轮',
  '',
  '| 轮 | state | turnKey | messageId | elapsedMs |',
  '|---|---|---|---|---|',
  "| A | $($jobA.state) | $($jobA.meta.turnKey) | $($jobA.meta.messageId) | $($jobA.meta.elapsedMs) |",
  "| B | $($jobB.state) | $($jobB.meta.turnKey) | $($jobB.meta.messageId) | $($jobB.meta.elapsedMs) |",
  '',
  '## 2. 单会话栅栏',
  '',
  "| 请求 | HTTP | error | 说明 |",
  '|---|---|---|---|',
  "| 同会话并发 Y | $($c2.status) | $($c2.body.error) | 应 BUSY |",
  "| 跨会话并发 Z | $($c3.status) | $($c3.body.error) | 应 CONVERSATION_BUSY |",
  '',
  '## 3. 幂等重放',
  '',
  "- 首次 id=$($i1.body.id)，重放 duplicate=$($i2.body.duplicate)，asks $asksBefore -> $asksAfter",
  '',
  '## 4. 验收项',
  '',
  '| 验收 | 结果 |',
  '|---|---|'
)
foreach ($k in $results.Keys) { $markdown += "| $k | $($results[$k]) |" }
$markdown += @(
  '',
  '## 5. 结论',
  '',
  "判定：**$verdict**",
  '',
  '## 6. 复现',
  '',
  '```powershell',
  'powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.1-test.ps1',
  '```',
  ''
)
$markdown -join "`n" | Set-Content (Join-Path $OutDir 'report.md') -Encoding UTF8
Log "report: $(Join-Path $OutDir 'report.md')"
if ($verdict -ne 'PASS') { exit 1 }
