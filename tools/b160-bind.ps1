# b160 多窗口任务绑定回归（用 HTTP 模拟多个 renderer，不打真实 ChatGPT）
#
# 覆盖 GPT 要求的五件事：
#   1) 发起窗口优先：别的窗口心跳正常时抢不到
#   2) 发起窗口 15s 没心跳就放开，任务不至于永久空等
#   3) 旧 bundle（code != REQUIRED）一律拿不到任务
#   4) 没开目标会话的窗口拿不到任务（pages 不含目标 conv）
#   5) 重复轮询不会把已认领的任务再发一次
#
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\b160-bind.ps1 -Base http://127.0.0.1:59830

param(
  [string]$Base = 'http://127.0.0.1:59830',
  [string]$Required = 'b165'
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

function Post-Json([string]$url, $body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
  $r = Invoke-WebRequest -Uri $url -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 30
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}

function Get-Json([string]$url) {
  $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 30
  return ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json)
}

function Ask([string]$conv, [string]$owner, [string]$tag) {
  $body = @{
    conversationId = $conv
    text           = "b160 绑定回归 $tag（只回复 OK）"
    requestId      = "b160-$stamp-$tag"
    clientId       = $owner
    timeoutMs      = 60000
  }
  $ask = Post-Json ($bridge + '/ask') $body
  return $ask
}

function Poll([string]$client, [string]$conv, [string]$pages, [string]$code) {
  # 先把 pages 编码好再拼，别让 PowerShell 把 [Uri] 当成类型转换吃掉参数。
  $enc = [Uri]::EscapeDataString($pages)
  $url = "$bridge/job?client=$client&conv=$conv&code=$code&webviews=1&pages=$enc"
  return Get-Json $url
}

function Cancel([string]$id) {
  return Post-Json ($bridge + '/cancel') @{ id = $id }
}

$convA = "testb160-$stamp-a"
$convB = "testb160-$stamp-b"
$urlA = 'https://chatgpt.com/c/' + $convA
$urlB = 'https://chatgpt.com/c/' + $convB

# ---- 1. 发起窗口优先 -------------------------------------------------------
$ask1 = Ask $convA 'c-owner' 's1'
Check 's1-ask-ok' ($ask1.ok -eq $true) ("job=" + $ask1.id)

$other = Poll 'c-other' $convB $urlB $Required
Check 's1-other-window-blocked' ($null -eq $other.job) ("job=" + [string]$other.job)

$owner = Poll 'c-owner' $convA $urlA $Required
Check 's1-owner-claims' ([string]$owner.job.id -eq [string]$ask1.id) ("got=" + [string]$owner.job.id + " want=" + [string]$ask1.id)

$again = Poll 'c-owner' $convA $urlA $Required
Check 's1-repeat-poll-empty' ($null -eq $again.job) 'claimed job is not handed out twice'
[void](Cancel $ask1.id)

# ---- 2. 发起窗口掉线后 15s 放开 -------------------------------------------
$ask2 = Ask $convA 'c-gone' 's2'
Check 's2-ask-ok' ($ask2.ok -eq $true) ("job=" + $ask2.id)
Start-Sleep -Seconds 16
# 孤儿任务谁先看到谁领（认领者自己导航），这里只断言“不再永久空等”。
$takeover = $null
for ($i = 0; $i -lt 5; $i++) {
  $takeover = Poll 'c-other2' $convA $urlA $Required
  if ($null -ne $takeover.job) { break }
  Start-Sleep -Seconds 2
}
$takeoverState = (Get-Json ($bridge + '/jobs?id=' + $ask2.id)).state
Check 's2-takeover-after-timeout' (($takeoverState -eq 'claimed') -or ($null -ne $takeover.job)) ("claimed by=" + [string]$takeover.job.id + " state=" + $takeoverState)
[void](Cancel $ask2.id)

# ---- 3. 旧 bundle 一律拿不到 -------------------------------------------------
$ask3 = Ask $convB 'c-owner3' 's3'
$stale = Poll 'c-owner3' $convB $urlB 'b150'
Check 's3-stale-bundle-refused' (($stale.stale -eq $true) -and ($null -eq $stale.job)) ("stale=" + [string]$stale.stale + " job=" + [string]$stale.job)
$fresh = Poll 'c-owner3' $convB $urlB $Required
Check 's3-fresh-bundle-claims' ([string]$fresh.job.id -eq [string]$ask3.id) ("got=" + [string]$fresh.job.id)
[void](Cancel $ask3.id)

# ---- 4. 没开目标会话的窗口拿不到 -------------------------------------------
$ask4 = Ask $convA '' 's4'
Check 's4-ask-ok' ($ask4.ok -eq $true) ("job=" + $ask4.id)
$wrongPage = Poll 'c-wrongpage' $convB $urlB $Required
Check 's4-wrong-conversation-blocked' ($null -eq $wrongPage.job) ("job=" + [string]$wrongPage.job)
$rightPage = Poll 'c-rightpage' $convB $urlA $Required
Check 's4-right-page-claims' ([string]$rightPage.job.id -eq [string]$ask4.id) ("got=" + [string]$rightPage.job.id)
[void](Cancel $ask4.id)

$total = $results.Count
$passed = ($results | Where-Object { $_.ok }).Count
"total=$total passed=$passed failed=$($total - $passed)"
if ($passed -eq $total) { "PASS" } else { "FAIL" }
if ($passed -ne $total) { exit 1 }
