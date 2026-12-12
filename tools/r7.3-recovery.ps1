# R7.3 宿主崩溃恢复验收（三阶段：1 造认领态 -> 重载 -> 2 验证并造排队/幂等/完成态 -> 重载 -> 3 验证全部）
#
# 为什么要重载：真正验证“宿主重启后仍能恢复”必须让插件宿主重新加载
# （plugin_manager disable/enable 或重启 DSH）。脚本自己不能重启宿主，
# 所以中间由调用方重载一次，脚本再继续。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.3-recovery.ps1 -Phase 1
#   （plugin_manager 重载 chatgpt-panel，或重启 DSH）
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.3-recovery.ps1 -Phase 2
#   （再次重载）
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.3-recovery.ps1 -Phase 3
param(
  [string]$Base = 'http://127.0.0.1:50576',
  [string]$Required = 'b169',
  [ValidateSet('1', '2', '3')][string]$Phase = '1'
)

$ErrorActionPreference = 'Stop'
$bridge = $Base + '/plugins/dsh-chatgpt-panel/bridge'
$pluginDir = Split-Path -Parent $PSScriptRoot
$idsFile = Join-Path $pluginDir 'docs\r7.3\ids.json'
$stamp = Get-Date -Format 'HHmmss'
$results = New-Object System.Collections.ArrayList

function Check([string]$name, [bool]$ok, [string]$detail) {
  [void]$results.Add([pscustomobject]@{ check = $name; ok = $ok; detail = $detail })
  $mark = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Host ("[{0}] {1} :: {2}" -f $mark, $name, $detail)
}

function Get-Json([string]$url) {
  $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 30
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}

function Post-Json([string]$url, $body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
  $r = Invoke-WebRequest -Uri $url -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 30
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}

function Poll([string]$client, [string]$conv) {
  $qs = 'client=' + [uri]::EscapeDataString($client) + '&conv=' + [uri]::EscapeDataString($conv) + '&code=' + [uri]::EscapeDataString($Required) + '&webviews=1'
  return Get-Json ($bridge + '/job?' + $qs)
}

function Ask([string]$conv, [string]$requestId, [string]$text, [string]$owner, [string]$policy = 'window-bound') {
  return Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = $requestId; text = $text; claimPolicy = $policy; clientId = $owner; timeoutMs = 60000 }
}

function CleanActive() {
  $st = Get-Json ($bridge + '/state')
  if ($st.activeId) {
    try { Post-Json ($bridge + '/cancel') @{ id = $st.activeId } | Out-Null } catch { }
    Start-Sleep -Milliseconds 600
  }
}

function SaveIds($ids) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $idsFile) | Out-Null
  $ids | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $idsFile -Encoding UTF8
}

$ids = $null
if (Test-Path $idsFile) { $ids = Get-Content -LiteralPath $idsFile -Raw -Encoding UTF8 | ConvertFrom-Json }
if ($null -eq $ids) { $ids = [pscustomobject]@{ stamp = $stamp } }

if ($Phase -eq '1') {
  CleanActive
  $cConv = "r73c-$stamp"
  $c = Ask $cConv "r73-$stamp-claimed" 'R7.3 认领后崩溃任务（只回复 OK）' 'c-r73-crash'
  $claimC = Poll 'c-r73-crash' $cConv
  Check 's1-claimed-by-owner' ([string]$claimC.job.id -eq [string]$c.id) ("job=" + [string]$c.id)
  $ids | Add-Member -NotePropertyName stamp -NotePropertyValue $stamp -Force
  $ids | Add-Member -NotePropertyName c -NotePropertyValue ([string]$c.id) -Force
  SaveIds $ids
  Write-Host 'PHASE1 DONE: C claimed; reload the plugin, then run -Phase 2'
  exit 0
}

if ($Phase -eq '2') {
  $recC = Get-Json ($bridge + '/jobs?id=' + [string]$ids.c)
  Check 'v1-claimed-becomes-unknown' (([string]$recC.state -eq 'failed') -and ([string]$recC.error -eq 'HOST_RESTART_UNKNOWN')) ("c=" + [string]$recC.state + " error=" + [string]$recC.error)
  Check 'v1-claimed-restart-meta' ([bool]$recC.meta.restart -and [string]$recC.meta.restart.clientId -eq 'c-r73-crash') ("meta.restart.clientId=" + [string]$recC.meta.restart.clientId)
  Check 'v1-claimed-not-requeued' ([string]$recC.state -ne 'queued') ("c=" + [string]$recC.state)

  # 造第二阶段三态：I（建后取消，留幂等锚点）、D（认领+完成）、Q（最后建，保持 queued）
  CleanActive
  $iConv = "r73i-$($ids.stamp)"
  $i = Ask $iConv ("r73-" + $ids.stamp + '-idem') 'R7.3 幂等任务（只回复 OK）' 'c-r73-i'
  $iCancel = Post-Json ($bridge + '/cancel') @{ id = [string]$i.id; clientId = 'c-r73-i' }
  Check 's2-idem-canceled' ([string]$iCancel.state -eq 'canceled') ("i=" + [string]$i.id + " state=" + [string]$iCancel.state)

  $dConv = "r73d-$($ids.stamp)"
  $d = Ask $dConv ("r73-" + $ids.stamp + '-done') 'R7.3 已完成任务（只回复 OK）' 'c-r73-done'
  $claimD = Poll 'c-r73-done' $dConv
  Check 's2-done-claimed' ([string]$claimD.job.id -eq [string]$d.id) ("job=" + [string]$d.id)
  [void](Post-Json ($bridge + '/done') @{ id = [string]$d.id; ok = $true; reply = 'OK'; meta = @{ seeded = $true } })
  $recD = Get-Json ($bridge + '/jobs?id=' + [string]$d.id)
  Check 's2-done-recorded' (([string]$recD.state -eq 'done') -and ([string]$recD.reply -eq 'OK')) ("d=" + [string]$recD.state)

  $qConv = "r73q-$($ids.stamp)"
  $q = Ask $qConv ("r73-" + $ids.stamp + '-q') 'R7.3 排队任务（只回复 OK）' 'c-r73-q' 'refuse'
  $recQ = Get-Json ($bridge + '/jobs?id=' + [string]$q.id)
  Check 's2-queued-recorded' ([string]$recQ.state -eq 'queued') ("q=" + [string]$recQ.state)

  $ids | Add-Member -NotePropertyName i -NotePropertyValue ([string]$i.id) -Force
  $ids | Add-Member -NotePropertyName d -NotePropertyValue ([string]$d.id) -Force
  $ids | Add-Member -NotePropertyName q -NotePropertyValue ([string]$q.id) -Force
  $ids | Add-Member -NotePropertyName asksBeforeReload -NotePropertyValue ((Get-Json ($bridge + '/state')).asks) -Force
  SaveIds $ids
  Write-Host 'PHASE2 DONE: I canceled / D done / Q queued; reload the plugin, then run -Phase 3'
  exit 0
}

# ---------------- Phase 3 ----------------
$ids = Get-Content -LiteralPath $idsFile -Raw -Encoding UTF8 | ConvertFrom-Json
$recC = Get-Json ($bridge + '/jobs?id=' + [string]$ids.c)
$recI = Get-Json ($bridge + '/jobs?id=' + [string]$ids.i)
$recD = Get-Json ($bridge + '/jobs?id=' + [string]$ids.d)
$recQ = Get-Json ($bridge + '/jobs?id=' + [string]$ids.q)

$stateFile = Join-Path $env:USERPROFILE '.dsh\chatgpt-panel\bridge\jobs-state.json'
Check 'v2-file-exists' (Test-Path $stateFile) 'jobs-state.json'
Check 'v2-queued-survives' ([string]$recQ.state -eq 'queued') ("q=" + [string]$recQ.state)
Check 'v2-done-survives' (([string]$recD.state -eq 'done') -and ([string]$recD.reply -eq 'OK')) ("d=" + [string]$recD.state + " reply=" + [string]$recD.reply)
Check 'v2-canceled-survives' ([string]$recI.state -eq 'canceled') ("i=" + [string]$recI.state)
Check 'v2-claimed-still-failed' (([string]$recC.state -eq 'failed') -and ([string]$recC.error -eq 'HOST_RESTART_UNKNOWN')) ("c=" + [string]$recC.state)

# 幂等记忆跨重启：同一 requestId 再发一次 -> 同一 job，asks 不涨
$asksNow = (Get-Json ($bridge + '/state')).asks
$replay = Ask ("r73i-" + $ids.stamp) ("r73-" + $ids.stamp + '-idem') 'R7.3 幂等任务（只回复 OK）' 'c-r73-i'
$asksAfter = (Get-Json ($bridge + '/state')).asks
Check 'v2-idempotency-across-restart' ([string]$replay.id -eq [string]$ids.i -and $asksAfter -eq $asksNow) ("replay=" + [string]$replay.id + " asks " + $asksNow + "->" + $asksAfter)

$failed = @($results | Where-Object { -not $_.ok }).Count
Write-Host ('RESULT ' + ($results.Count - $failed) + '/' + $results.Count + ' PASS')
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $idsFile) | Out-Null
$results | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $pluginDir 'docs\r7.3\recovery-results.json') -Encoding UTF8
if ($failed -gt 0) { exit 1 }
