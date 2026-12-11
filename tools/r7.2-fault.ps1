# R7.2.2 故障注入（第一版，只用 bridge 现有能力，不需要真网络）
# 覆盖 GPT 指定的三个必测场景：
#   1) CLAIMED 后窗口崩溃 -> 不留永久占用（超时判 CLAIM_LOST，桥重新可用）
#   2) SEND_OUTCOME_UNKNOWN -> 不自动重发（失败就停在 failed，重复 requestId 不产生新任务）
#   3) DONE 持久化前崩溃 -> 重复 /done 不重复副作用（幂等，reply 只记一次）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.2-fault.ps1 -Base http://127.0.0.1:59830
param(
  [string]$Base = 'http://127.0.0.1:59830',
  [string]$Required = 'b166'
)

$ErrorActionPreference = 'Stop'
$bridge = $Base + '/plugins/dsh-chatgpt-panel/bridge'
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
  $url = "$bridge/job?client=$client&conv=$conv&code=$Required&webviews=1"
  return Get-Json $url
}

$conv = "testr72-$stamp"
$asksBefore = (Get-Json ($bridge + '/state')).asks

# 上一轮/真实窗口可能留下未结束的认领，先释放，避免把 BUSY 误当成被测场景的失败
$st0 = Get-Json ($bridge + '/state')
if ($st0.activeId) {
  try { Post-Json ($bridge + '/cancel') @{ id = $st0.activeId } | Out-Null } catch { }
  Start-Sleep -Milliseconds 600
}

# ---- 1. 认领后崩溃：超时判 CLAIM_LOST，不留永久占用 -------------------------
$j1 = Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = "r72-$stamp-crash"; text = 'R7.2 崩溃接管测试（只回复 OK）'; claimPolicy = 'window-bound'; clientId = 'c-crash'; timeoutMs = 12000 }
$claimed = Poll 'c-crash' $conv
Check 'f1-claimed-by-owner' ([string]$claimed.job.id -eq [string]$j1.id) ("job=" + [string]$claimed.job.id)

# 模拟窗口崩溃：不发 /done；CLAIM_LOST 的宽限期最少 30s，这里等 34s
Start-Sleep -Seconds 34
$rec1 = Get-Json ($bridge + '/jobs?id=' + $j1.id)
Check 'f1-claim-lost-after-timeout' ([string]$rec1.state -eq 'failed' -and [string]$rec1.error -eq 'CLAIM_LOST') ("state=" + [string]$rec1.state + " error=" + [string]$rec1.error + " client=" + [string]$rec1.clientId)

$stAfter = Get-Json ($bridge + '/state')
Check 'f1-bridge-not-locked' ($stAfter.active -eq 0) ("active=" + [string]$stAfter.active)

# 桥释放后，新任务能被正常认领
$j1b = Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = "r72-$stamp-after"; text = 'R7.2 崩溃后新任务'; claimPolicy = 'window-bound'; clientId = 'c-later'; timeoutMs = 60000 }
$later = Poll 'c-later' $conv
Check 'f1-next-job-claimable' ([string]$later.job.id -eq [string]$j1b.id) ("job=" + [string]$later.job.id)

# 这个新任务只是证明“桥重新可用”，用完主动取消，别挡住后面的场景
$cancel1b = Post-Json ($bridge + '/cancel') @{ id = $j1b.id; clientId = 'c-later' }
Check 'f1-next-job-cancel' ([string]$cancel1b.state -eq 'canceled') ("state=" + [string]$cancel1b.state)

# ---- 2. SEND_OUTCOME_UNKNOWN：失败即停，重复 requestId 不重发 ----------------
$j2 = Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = "r72-$stamp-unknown"; text = 'R7.2 发送结果未知测试'; claimPolicy = 'window-bound'; clientId = 'c-survivor'; timeoutMs = 60000 }
[void](Poll 'c-survivor' $conv)   # 认领，模拟“点了发送但结果未知”
$done2 = Post-Json ($bridge + '/done') @{ id = $j2.id; ok = $false; error = 'SEND_OUTCOME_UNKNOWN'; stage = 'send-verify'; meta = @{ injected = $true } }
$rec2 = Get-Json ($bridge + '/jobs?id=' + $j2.id)
Check 'f2-failed-recorded' (([string]$rec2.state -eq 'failed') -and ([string]$rec2.error -eq 'SEND_OUTCOME_UNKNOWN')) ("state=" + [string]$rec2.state + " error=" + [string]$rec2.error)

$asksMid = (Get-Json ($bridge + '/state')).asks
$replay2 = Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = "r72-$stamp-unknown"; text = 'R7.2 发送结果未知测试'; claimPolicy = 'headless'; timeoutMs = 60000 }
$asksAfter = (Get-Json ($bridge + '/state')).asks
Check 'f2-no-auto-resend' ([string]$replay2.id -eq [string]$j2.id -and $asksAfter -eq $asksMid) ("replay=" + [string]$replay2.id + " asks " + $asksMid + "->" + $asksAfter)
Check 'f2-replay-shows-failed' (([string]$replay2.duplicate -eq 'True') -and ([string]$replay2.state -eq 'failed')) ("dup=" + [string]$replay2.duplicate + " state=" + [string]$replay2.state)

# ---- 3. DONE 前崩溃：重复 /done 不重复副作用 ---------------------------------
$j3 = Post-Json ($bridge + '/ask') @{ conversationId = $conv; requestId = "r72-$stamp-dup"; text = 'R7.2 重复落盘测试'; claimPolicy = 'window-bound'; clientId = 'c-survivor'; timeoutMs = 60000 }
[void](Poll 'c-survivor' $conv)
[void](Post-Json ($bridge + '/done') @{ id = $j3.id; ok = $true; reply = 'R7.2 唯一回复'; meta = @{ turns = 1 } })
$dupDone = Post-Json ($bridge + '/done') @{ id = $j3.id; ok = $true; reply = 'R7.2 第二份回复'; meta = @{ turns = 3 } }
$rec3 = Get-Json ($bridge + '/jobs?id=' + $j3.id)
Check 'f3-duplicate-done' ([string]$dupDone.duplicate -eq 'True') ("duplicate=" + [string]$dupDone.duplicate)
Check 'f3-reply-once' ([string]$rec3.reply -eq 'R7.2 唯一回复') ("reply=" + [string]$rec3.reply)
$asksEnd = (Get-Json ($bridge + '/state')).asks
Check 'f3-no-extra-jobs' ($asksEnd -eq ($asksBefore + 4)) ("asks=" + $asksEnd + " expected=" + ($asksBefore + 4))

# ---- 汇总 --------------------------------------------------------------------
$failed = @($results | Where-Object { -not $_.ok })
$total = $results.Count
$passed = $total - $failed.Count
Write-Host ("total={0} passed={1} failed={2}" -f $total, $passed, $failed.Count)
if ($passed -eq $total) { 'PASS' } else { 'FAIL' }
$outDir = Join-Path (Get-Location) 'docs\r7.2'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
[IO.File]::WriteAllText((Join-Path $outDir 'fault-results.json'), ($results | ConvertTo-Json -Depth 3), (New-Object System.Text.UTF8Encoding $true))
if ($passed -ne $total) { exit 1 }
