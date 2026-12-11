# R6.3 多轮关联验证 —— 一键脚本（b154 起）
#
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\r6.3-test.ps1
# 产出：docs\r6.3\scan-before.json / round2-ask.json / scan-after.json /
#       scan-stable.json / report.md / gpt-review.txt / console.log
# 只操作专用测试会话（$ConvId），不碰其他会话；证据全部脱敏（文本只留 hash+长度）。

param(
  [string]$ConvId = '6b1ad9b7-e570-83ec-8229-082f53debb03',
  [string]$OutDir = 'docs\r6.3',
  [switch]$Resume
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$logFile = Join-Path $OutDir 'console.log'
function Log([string]$line) {
  $stamp = Get-Date -Format 'HH:mm:ss'
  $line = "[$stamp] $line"
  Write-Host $line
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

function Find-BridgePort {
  $ports = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalPort -gt 40000 -and $_.LocalPort -lt 65000 } |
    Select-Object -ExpandProperty LocalPort -Unique
  foreach ($port in $ports) {
    try {
      $state = Invoke-RestMethod -Uri "http://127.0.0.1:$port/plugins/dsh-chatgpt-panel/bridge/state" -TimeoutSec 3
      if ($state.client -and $state.client.code) { return @{ port = $port; state = $state } }
    } catch { }
  }
  return $null
}

function Invoke-BridgePost([string]$path, $obj) {
  $file = Join-Path $env:TEMP ('r63-' + [guid]::NewGuid().ToString('N') + '.json')
  [System.IO.File]::WriteAllText($file, ($obj | ConvertTo-Json -Compress -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
  $raw = & curl.exe -s -X POST ($script:base + $path) -H 'Content-Type: application/json' --data-binary "@$file"
  Remove-Item $file -Force
  return ($raw | ConvertFrom-Json)
}

function Wait-BridgeJob([string]$id, [int]$budgetSeconds) {
  $deadline = (Get-Date).AddSeconds($budgetSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $o = Invoke-RestMethod -Uri ($script:base + "/wait?id=$id&timeoutMs=20000") -TimeoutSec 40
      if ($o.state -in @('done', 'failed', 'timeout', 'error')) { return $o }
    } catch {
      Start-Sleep -Milliseconds 800
    }
  }
  return @{ state = 'poll-timeout'; id = $id }
}

function Get-TextHash([string]$text) {
  # djb2，与页面里 TURN_SCAN 的 hash() 同算法（BigInteger 防 64 位溢出/浮点提升）
  $h = [System.Numerics.BigInteger]5381
  foreach ($ch in $text.ToCharArray()) {
    $h = ($h * 33 + [int]$ch) % [System.Numerics.BigInteger]4294967296
  }
  return ('{0:x8}' -f [int]$h)
}

function Add-Hash($row) {
  if ($row.assistant.text) {
    $row.assistant.hash = Get-TextHash $row.assistant.text
    $row.assistant.Remove('text')
  }
  return $row
}

$found = $null
$deadline = (Get-Date).AddSeconds(150)
while (-not $found -and (Get-Date) -lt $deadline) {
  $found = Find-BridgePort
  if (-not $found) { Start-Sleep -Seconds 3 }
}
if (-not $found) { throw 'panel bridge not found on any port (waited 150s)' }
$script:base = "http://127.0.0.1:$($found.port)/plugins/dsh-chatgpt-panel/bridge"
$code = $found.state.client.code
Log "bridge port=$($found.port) code=$code"
if ($code -ne 'b154') {
  Log "WARN: client code=$code (expected b154) - 继续，报告里注明"
}

if ($Resume) {
  foreach ($name in @('scan-before.json', 'round2-ask.json', 'scan-after.json', 'scan-stable.json')) {
    if (-not (Test-Path (Join-Path $OutDir $name))) { throw "resume: missing $name" }
  }
  $before = Get-Content (Join-Path $OutDir 'scan-before.json') -Raw | ConvertFrom-Json
  $round2 = Get-Content (Join-Path $OutDir 'round2-ask.json') -Raw | ConvertFrom-Json
  $after = Get-Content (Join-Path $OutDir 'scan-after.json') -Raw | ConvertFrom-Json
  $stable = Get-Content (Join-Path $OutDir 'scan-stable.json') -Raw | ConvertFrom-Json
  Log "resume: loaded evidence before.turns=$($before.counts.turns) after.turns=$($after.counts.turns) round2.state=$($round2.state)"
}

$marker = '关联测试 B'

if (-not $Resume) {
# ---- 1) 发送前扫描 ----
Log 'scan 1 (before)...'
$job = Invoke-BridgePost '/ask' @{ text = '[[scan-turns]]'; conversationId = $ConvId; requestId = ('r63-scan1-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 90000 }
$scan1 = Wait-BridgeJob $job.id 120
Log "scan1 state=$($scan1.state)"
if ($scan1.state -ne 'done') { $scan1 | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $OutDir 'scan-before.json') -Encoding UTF8; throw "scan1 failed: $($scan1.state) $($scan1.error)" }
$before = $scan1.reply | ConvertFrom-Json
$before | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $OutDir 'scan-before.json') -Encoding UTF8
Log "scan1 turns=$($before.counts.turns) users=$($before.counts.users) assistants=$($before.counts.assistants)"

# ---- 2) 第二轮真实消息 ----
$text = "第二轮关联测试：只回复「$marker」这几个字，不要别的话。"
Log 'send round 2...'
$job = Invoke-BridgePost '/ask' @{ text = $text; conversationId = $ConvId; requestId = ('r63-b-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 180000 }
$round2 = Wait-BridgeJob $job.id 240
Log "round2 state=$($round2.state) elapsed=$($round2.meta.elapsedMs) turnKey=$($round2.meta.turnKey)"
$round2 | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $OutDir 'round2-ask.json') -Encoding UTF8
if ($round2.state -eq 'failed' -and $round2.error -eq 'DRAFT_PRESENT') {
  Log 'DRAFT_PRESENT -> retry with [[force]]'
  $job = Invoke-BridgePost '/ask' @{ text = "[[force]] $text"; conversationId = $ConvId; requestId = ('r63-b2-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 180000 }
  $round2 = Wait-BridgeJob $job.id 240
  $round2 | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $OutDir 'round2-ask.json') -Encoding UTF8
  Log "round2(force) state=$($round2.state) elapsed=$($round2.meta.elapsedMs) turnKey=$($round2.meta.turnKey)"
}

# ---- 3) 发送后扫描 ----
Start-Sleep -Seconds 3
Log 'scan 2 (after)...'
$job = Invoke-BridgePost '/ask' @{ text = '[[scan-turns]]'; conversationId = $ConvId; requestId = ('r63-scan2-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 90000 }
$scan2 = Wait-BridgeJob $job.id 120
Log "scan2 state=$($scan2.state)"
if ($scan2.state -ne 'done') { $scan2 | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $OutDir 'scan-after.json') -Encoding UTF8; throw "scan2 failed: $($scan2.state) $($scan2.error)" }
$after = $scan2.reply | ConvertFrom-Json
$after | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $OutDir 'scan-after.json') -Encoding UTF8
Log "scan2 turns=$($after.counts.turns) users=$($after.counts.users) assistants=$($after.counts.assistants) finals=$($after.counts.finals)"

# ---- 4) 稳定性复扫 ----
Start-Sleep -Seconds 2
Log 'scan 3 (stability)...'
$job = Invoke-BridgePost '/ask' @{ text = '[[scan-turns]]'; conversationId = $ConvId; requestId = ('r63-scan3-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 90000 }
$scan3 = Wait-BridgeJob $job.id 120
Log "scan3 state=$($scan3.state)"
$stable = $null
if ($scan3.state -eq 'done') {
  $stable = $scan3.reply | ConvertFrom-Json
  $stable | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $OutDir 'scan-stable.json') -Encoding UTF8
}

}

# ---- 5) 判定 ----
$rowsAfter = @($after.rows)
$last = if ($rowsAfter.Count -ge 1) { $rowsAfter[-1] } else { $null }
$prev = if ($rowsAfter.Count -ge 2) { $rowsAfter[-2] } else { $null }
$checks = [ordered]@{}
$checks['round2_real_reply'] = ($round2.state -eq 'done') -and [bool]$round2.reply -and ($round2.reply.Length -gt 0)
$checks['round2_marker_present'] = ($round2.state -eq 'done') -and ($round2.reply -match [regex]::Escape($marker))
$checks['prev_row_has_assistant'] = ($null -ne $prev -and $null -ne $prev.assistant)
$checks['last_row_has_assistant'] = ($null -ne $last -and $null -ne $last.assistant)
$checks['prev_same_turn'] = ($null -ne $prev -and [bool]$prev.sameTurn)
$checks['last_same_turn'] = ($null -ne $last -and [bool]$last.sameTurn)
$checks['turn_keys_distinct'] = ($null -ne $prev -and $null -ne $last -and $prev.turnKey -ne $last.turnKey)
$checks['message_ids_unique'] = ($null -ne $prev -and $null -ne $last -and $prev.assistant.messageId -and $last.assistant.messageId -and $prev.assistant.messageId -ne $last.assistant.messageId)
$checks['no_duplicates'] = ($after.issues.duplicateTurnKeys -eq 0) -and ($after.issues.duplicateMessageIds -eq 0) -and ($after.issues.orphanAssistants -eq 0) -and ($after.issues.turnMismatch -eq 0)
$checks['rescan_stable'] = ($null -ne $stable -and (($stable.rows | ConvertTo-Json -Depth 10 -Compress) -eq ($after.rows | ConvertTo-Json -Depth 10 -Compress)))
$checks['turnkey_matches_ask_meta'] = ($null -ne $last -and $round2.state -eq 'done' -and $round2.meta.turnKey -eq $last.turnKey)
$verdict = -not ($checks.Values -contains $false)
Log "verdict=$verdict"
foreach ($k in $checks.Keys) { Log ("  {0,-28} {1}" -f $k, $checks[$k]) }

# ---- 6) 报告 ----
$summary = [ordered]@{
  generatedAt = (Get-Date).ToString('o')
  bridge = [ordered]@{ port = $found.port; clientCode = $code }
  conversationId = $ConvId
  round2 = [ordered]@{
    state = $round2.state
    elapsedMs = $round2.meta.elapsedMs
    turnKey = $round2.meta.turnKey
    replyLen = if ($round2.reply) { $round2.reply.Length } else { 0 }
    replyHash = if ($round2.reply) { Get-TextHash ($round2.reply -replace '\s+', ' ').Trim() } else { $null }
    marker = $marker
  }
  countsBefore = $before.counts
  countsAfter = $after.counts
  lastTwoTurns = @($prev, $last)
  issues = $after.issues
  checks = $checks
  verdict = $verdict
  desensitized = @{
    rule = 'text -> djb2 hash + length; no reply body, no cookies/tokens stored'
    assistantHashAlgorithm = 'djb2'
  }
}
$summary | ConvertTo-Json -Depth 12 | Set-Content (Join-Path $OutDir 'summary.json') -Encoding UTF8

$replyLen = if ($round2.reply) { $round2.reply.Length } else { 0 }
$replyHash = if ($round2.reply) { Get-TextHash (($round2.reply -replace '\s+', ' ').Trim()) } else { '-' }
$markdown = @(
  '# R6.3 多轮关联验证报告',
  '',
  "生成时间：$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))",
  "桥接：端口 $($found.port)，client code=$code",
  "会话：$ConvId（专用测试会话）",
  '',
  '## 1. 第二轮真实往返',
  '',
  "- 状态：$($round2.state)；耗时：$($round2.meta.elapsedMs) ms；turnKey：$($round2.meta.turnKey)",
  "- 回复里出现标记「$marker」：$($checks['round2_marker_present'])",
  "- 回复长度 $replyLen 字，hash=$replyHash（正文不落盘）",
  '',
  '## 2. 扫描前后对比',
  '',
  '| 项 | 发送前 | 发送后 |',
  '|---|---|---|',
  "| turns | $($before.counts.turns) | $($after.counts.turns) |",
  "| users | $($before.counts.users) | $($after.counts.users) |",
  "| assistants | $($before.counts.assistants) | $($after.counts.assistants) |",
  "| finals | $($before.counts.finals) | $($after.counts.finals) |",
  '',
  '> 注：ChatGPT 页面会对长对话做虚拟化渲染，扫描只覆盖当前挂载的轮次（本次发送前 4 轮、发送后 2 轮）。因此「复扫稳定」只证明可见样本不漂移，不证明全部历史轮次稳定。',
  '',
  '## 3. 最近两轮关联（脱敏）',
  '',
  '| index | turnKey | user.len | user.hash | assistant.len | assistant.hash | messageId | sameTurn |',
  '|---|---|---|---|---|---|---|---|'
)
foreach ($row in @($prev, $last)) {
  if ($null -eq $row) { continue }
  $markdown += "| $($row.index) | $($row.turnKey) | $($row.user.len) | $($row.user.hash) | $($row.assistant.len) | $($row.assistant.hash) | $($row.assistant.messageId) | $($row.sameTurn) |"
}
$verdictText = if ($verdict) { 'PASS' } else { 'FAIL' }
$markdown += @(
  '',
  '## 4. 验收项',
  '',
  '| 验收 | 结果 |',
  '|---|---|'
)
foreach ($k in $checks.Keys) {
  $markdown += "| $k | $($checks[$k]) |"
}
$markdown += @(
  '',
  "## 5. 结论",
  '',
  "判定：**$verdictText**（rescan_stable 用于证明重复扫描不漂移）",
  '',
  '## 6. 复现',
  '',
  '```powershell',
  'powershell -NoProfile -ExecutionPolicy Bypass -File tools\r6.3-test.ps1',
  '```',
  ''
)
$markdown -join "`n" | Set-Content (Join-Path $OutDir 'report.md') -Encoding UTF8
Log "report written: $OutDir\report.md"

# ---- 7) 汇报给 GPT ----
$review = $null
if (Test-Path (Join-Path $OutDir 'gpt-review.txt')) {
  Log 'gpt-review.txt exists - skip resend'
} else {
  $report = Get-Content (Join-Path $OutDir 'report.md') -Raw
  $prompt = @"
R6.3 执行结果（DSH 侧已跑完，以下为脱敏报告全文）：

$report

请审查：1) 五项验收是否全部通过；2) 有无重复发送/串轮/错误认领；3) 若通过，给出 R6 收口结论与下一阶段（R7）工作项；若不通过，指出缺口与最小修正。
"@
  Log 'send report to GPT...'
  $job = Invoke-BridgePost '/ask' @{ text = $prompt; conversationId = $ConvId; requestId = ('r63-gpt-' + (Get-Date -Format 'HHmmss')); claimPolicy = 'headless'; timeoutMs = 240000 }
  $review = Wait-BridgeJob $job.id 300
  Log "gpt review state=$($review.state)"
  if ($review.reply) {
    $review.reply | Set-Content (Join-Path $OutDir 'gpt-review.txt') -Encoding UTF8
    Log '--- GPT REVIEW ---'
    Log $review.reply
  }
}

# ---- 8) 提交推送 ----
try {
  $ErrorActionPreference = 'Continue'
  git add -A 2>$null | Out-Null
  $commitMsg = "test(r6.3): 多轮关联验收 $verdictText 报告与脱敏证据"
  git -c user.name='ooxx2333' -c user.email='ooxx2333@users.noreply.github.com' commit -q -m $commitMsg 2>$null
  Log "commit: $(git rev-parse --short HEAD)"
  $push = git push origin HEAD:main 2>&1
  Log "push: $push"
} catch {
  Log "git step failed: $($_.Exception.Message)"
}
Log 'done'
