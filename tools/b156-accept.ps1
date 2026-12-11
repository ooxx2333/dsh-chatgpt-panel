<#
  b156「启动」按钮端到端验收（只读 + 一轮真实交接，不改生产代码）

  覆盖：桥接/客户端在线 -> 交接包完整性 -> 一次真实 GPT 指导往返 -> 落盘校验
        -> 强制关闭（cancel）-> 幂等重放 -> 工作区干净

  用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\b156-accept.ps1 -Base http://127.0.0.1:59830
  产物：docs\b156\evidence\*.json / *.txt，控制台最后一行 PASS 或 FAIL。
#>
param(
  [string]$Base = 'http://127.0.0.1:59830',
  [int]$RoundTimeoutSeconds = 300
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$evidence = Join-Path $repo 'docs\b156\evidence'
New-Item -ItemType Directory -Force -Path $evidence | Out-Null

$results = New-Object System.Collections.ArrayList
function Check([string]$name, [bool]$ok, [string]$detail) {
  [void]$results.Add([pscustomobject]@{ check = $name; ok = $ok; detail = $detail })
  $mark = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Host ("[{0}] {1} :: {2}" -f $mark, $name, $detail)
}
function Save([string]$name, $text) {
  $path = Join-Path $evidence $name
  [IO.File]::WriteAllText($path, [string]$text, (New-Object Text.UTF8Encoding($false)))
  return $path
}
function Get-Json([string]$url) {
  $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 30
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}
function Post-Json([string]$url, $body) {
  $json = $body | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $r = Invoke-WebRequest -Uri $url -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 60
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Write-Host "repo=$repo base=$Base stamp=$stamp"

# ---- 0. 工作区基线 ---------------------------------------------------------
Push-Location $repo
git checkout -- docs/b156/evidence 2>$null | Out-Null
$dirtyBefore = @(git status --porcelain | Where-Object { $_ -notmatch "^.. docs/" }) -join "`n"
Pop-Location
Check 'worktree-base' ($dirtyBefore -eq '') ($(if ($dirtyBefore -eq '') { 'clean' } else { 'dirty: ' + $dirtyBefore }))

# ---- 1. 桥接与客户端在线 ---------------------------------------------------
$state = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/state')
[void](Save 'bridge-state-before.json' ($state | ConvertTo-Json -Depth 6))
# 多窗口：top-level 只记最后一个投票的客户端，按 clients 列表挑最新的那一个。
$newest = $state.client.clients | Sort-Object { [int](([string]$_.code) -replace '^b', '0') } | Select-Object -Last 1
$code = if ($newest) { [string]$newest.code } else { [string]$state.client.code }
# 预检：面板页必须是在线的新 bundle，否则后面的 28 项只会得到一堆假失败。
# 隐藏页面约 1 分钟才投票一次，最多等 80s 让它露头（多窗口时它可能刚好被挤出最近列表）。
function BestCode($st) {
  $codes = @($st.client.clients | ForEach-Object { [string]$_.code })
  if ($st.client.code) { $codes += [string]$st.client.code }
  $best = $codes | Where-Object { $_ -match '^b\d+$' } | Sort-Object { [int]($_ -replace '^b','') } | Select-Object -Last 1
  return [string]$best
}
$bestCode = BestCode $state
for ($i = 0; $i -lt 8 -and -not ($bestCode -match '^b1(69|7[0-9])$'); $i++) {
  Start-Sleep -Seconds 10
  $state = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/state')
  $bestCode = BestCode $state
}
$ageSec = 99999
if ($state.client.lastSeenAt) { $ageSec = [int](([datetime]::UtcNow - ([datetime]$state.client.lastSeenAt).ToUniversalTime()).TotalSeconds) }
if ($bestCode -notmatch '^b1(69|7[0-9])$' -or $ageSec -gt 150) {
  Write-Host ("BLOCKED panel-offline :: best code={0} lastSeen={1} ageSec={2} hidden={3}" -f $bestCode, $state.client.lastSeenAt, $ageSec, $state.client.hidden)
  Write-Host "重开 DSH 的 ChatGPT 面板标签（或把窗口拉到前台让它重载），再重跑本脚本。"
  exit 2
}
Check 'client-code-b160' ($code -match '^b1(6[0-9]|7[0-9])$') ("newest client.code=$code")
Check 'webviews-open' ([int]$state.client.webviews -ge 1) ("webviews=" + $state.client.webviews)
Check 'bridge-idle-before' ([int]$state.active -eq 0) ("active=" + $state.active + " activeId=" + $state.activeId)

# ---- 2. 交接包完整性 -------------------------------------------------------
$brief = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/collab?action=brief')
[void](Save 'brief.json' ($brief | ConvertTo-Json -Depth 5))
[void](Save 'brief.txt' $brief.text)
Check 'brief-ok' ($brief.ok -eq $true) 'ok=true'
Check 'brief-repo' ([string]$brief.repo -ne '') ("repo=" + $brief.repo)
Check 'brief-branch' ([string]$brief.branch -ne '') ("branch=" + $brief.branch)
Check 'brief-head' ([string]$brief.head -match '^[0-9a-f]{7,40}\b') ("head=" + $brief.head)
$recentLines = @(([string]$brief.text) -split "`n" | Where-Object { $_ -match '^- [0-9a-f]{7,40} ' })
Check 'brief-recent' ($recentLines.Count -ge 3) ("recent=" + $recentLines.Count)
Check 'brief-dirty-flag' ($null -ne $brief.dirty) ("dirty=" + $brief.dirty)
Check 'brief-text' ([string]$brief.text.Length -gt 200) ("chars=" + [string]$brief.text.Length)
Check 'brief-no-secret' (-not ([string]$brief.text -match '(?i)sk-[a-z0-9]{16,}|ghp_[a-z0-9]{20,}|api[_-]?key\s*[:=]')) 'no token-like string'

# ---- 3. 一轮真实交接（与面板「启动」完全相同的两次调用） -------------------
$reqA = "accept-$stamp-a"
$askA = Post-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/ask') @{
  requestId     = $reqA
  conversationId = [string]$brief.conversationId
  text          = "[[force]]`n" + [string]$brief.text
  claimPolicy   = 'headless'
  timeoutMs     = $RoundTimeoutSeconds * 1000
}
Check 'ask-accepted' ($askA.ok -eq $true) ("job=" + $askA.id)
$jobA = [string]$askA.id

$deadline = (Get-Date).AddSeconds($RoundTimeoutSeconds + 60)
$recordA = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  $recordA = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/jobs?id=' + $jobA)
  if ($recordA.state -eq 'done' -or $recordA.state -eq 'failed' -or $recordA.state -eq 'canceled') { break }
}
[void](Save 'job-round.json' ($recordA | ConvertTo-Json -Depth 6))
Check 'round-done' ($recordA.state -eq 'done') ("state=" + $recordA.state + " error=" + $recordA.error + " elapsedMs=" + $recordA.elapsedMs)
$reply = [string]$recordA.reply
Check 'round-reply' ($reply.Length -gt 200) ("replyChars=" + $reply.Length)
Check 'round-conversation' ([string]$recordA.conversationId -ne '') ("conversationId=" + $recordA.conversationId)

# ---- 4. 落盘（与面板同一 POST /collab） -----------------------------------
$rec = Post-Json ($Base + '/plugins/dsh-chatgpt-panel/collab') @{
  requestId      = $reqA
  conversationId = [string]$recordA.conversationId
  brief          = [string]$brief.text
  reply          = $reply
}
Check 'record-ok' ($rec.ok -eq $true) ("file=" + $rec.file)
$recPath = [string]$rec.file
Check 'record-file-exists' (Test-Path $recPath) $recPath
if (Test-Path $recPath) {
  $text = [IO.File]::ReadAllText($recPath, [Text.Encoding]::UTF8)
  Check 'record-sections' (($text -match '# 协作交接记录') -and ($text -match '## 交接包') -and ($text -match '## GPT 指导')) 'headers present'
  Check 'record-brief-kept' ($text.Contains('分支：')) 'brief body kept'
  # 落盘时 GPT 段是 reply.Trim()，正文末尾的换行不会写进文件；按 EndsWith 比，避免少一个字符判错。
  $tailOk = $text.TrimEnd().EndsWith($reply.Trim(), [StringComparison]::Ordinal)
  Check 'record-reply-whole' $tailOk ('file tail matches reply: ' + $reply.Length + ' chars')
}

# ---- 5. 强制关闭（cancel） -------------------------------------------------
$reqB = "accept-$stamp-b"
$askB = Post-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/ask') @{
  requestId = $reqB
  text      = '[[scan]]'
  claimPolicy = 'headless'
  timeoutMs = 60000
}
Check 'cancel-ask-accepted' ($askB.ok -eq $true) ("job=" + $askB.id)
$cancel = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/cancel?id=' + [string]$askB.id)
[void](Save 'job-cancel.json' ($cancel | ConvertTo-Json -Depth 4))
Check 'cancel-applied' (($cancel.ok -eq $true) -and ($cancel.state -eq 'canceled')) ("state=" + $cancel.state + " already=" + $cancel.already)
$freed = $false
for ($i = 0; $i -lt 10; $i++) {
  Start-Sleep -Milliseconds 500
  $after = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/state')
  if ([int]$after.active -eq 0) { $freed = $true; break }
}
Check 'cancel-frees-bridge' $freed ("active=" + $after.active)
$cancelAgain = Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/cancel?id=' + [string]$askB.id)
Check 'cancel-idempotent' (($cancelAgain.ok -eq $true) -and ($cancelAgain.already -eq $true)) ("state=" + $cancelAgain.state)

# ---- 6. 幂等重放（同一 requestId 不得重发） -------------------------------
$asksBefore = [int](Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/state')).asks
$replay = Post-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/ask') @{
  requestId      = $reqA
  conversationId = [string]$brief.conversationId
  text           = [string]$brief.text
  claimPolicy    = 'headless'
  timeoutMs      = 30000
}
$asksAfter = [int](Get-Json ($Base + '/plugins/dsh-chatgpt-panel/bridge/state')).asks
Check 'replay-duplicate' (($replay.ok -eq $true) -and ($replay.duplicate -eq $true) -and ([string]$replay.id -eq $jobA)) ("id=" + $replay.id + " duplicate=" + $replay.duplicate)
Check 'replay-no-new-job' ($asksAfter -eq $asksBefore) ("asks " + $asksBefore + " -> " + $asksAfter)

# ---- 7. 工作区（只允许本次验收新增 docs/b156 证据） ----------------------
Push-Location $repo
$dirtyAfter = (git status --porcelain) -join "`n"
$unexpected = @($dirtyAfter -split "`n" | Where-Object { $_ -ne '' -and $_ -notmatch '^.. docs/' })
Pop-Location
Check 'worktree-no-prod-change' ($unexpected.Count -eq 0) ($(if ($unexpected.Count -eq 0) { 'only docs evidence' } else { 'unexpected: ' + ($unexpected -join ', ') }))

# ---- 汇总 ------------------------------------------------------------------
$failed = @($results | Where-Object { -not $_.ok })
[void](Save 'results.json' ($results | ConvertTo-Json -Depth 4))
$lines = $results | ForEach-Object { ("{0}`t{1}`t{2}" -f $(if ($_.ok) { 'PASS' } else { 'FAIL' }), $_.check, $_.detail) }
[void](Save 'results.txt' ($lines -join "`r`n"))
Write-Host ("total={0} passed={1} failed={2}" -f $results.Count, ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -eq 0) { Write-Host 'PASS' } else { Write-Host 'FAIL'; exit 1 }
