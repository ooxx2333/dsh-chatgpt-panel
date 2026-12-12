# R8 host-level scheduler test.
# Simulates clients with raw /job calls, so it needs no browser page: it proves the
# admission rules (per-conversation serialisation, per-client single turn, MAX_INFLIGHT,
# FIFO order), not the page automation (that is b156/b160's job).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\r8-parallel.ps1 [-Base <url>]

param(
  [string]$Base = 'http://127.0.0.1:54438/plugins/dsh-chatgpt-panel/bridge'
)

$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
$checks = @()

function Check([string]$name, [bool]$ok, [string]$detail = '') {
  [void]$results.Add([pscustomobject]@{ name = $name; ok = $ok; detail = $detail })
  $tag = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Output ("[{0}] {1} {2}" -f $tag, $name, $detail)
}

function Get-Json([string]$url) {
  return Invoke-RestMethod -Uri $url -Method Get -TimeoutSec 20
}

function Post-Json([string]$url, $body) {
  $json = $body | ConvertTo-Json -Depth 6 -Compress
  return Invoke-RestMethod -Uri $url -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 20
}

function Ask([string]$conv, [string]$text) {
  $req = 'r8-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  return Post-Json "$Base/ask" @{ text = $text; conversationId = $conv; claimPolicy = 'headless'; requestId = $req; timeoutMs = 60000 }
}

function Claim([string]$client, [string]$conv, [string]$code = 'b173') {
  return Get-Json ("$Base/job?client=$client&code=$code&webviews=1&conv=$conv&pages=")
}

function Ping([string]$client, [string]$view) {
  return Post-Json "$Base/ping" @{ clientId = $client; view = $view; webviews = 1; code = 'b173'; conv = '' }
}

function Done([string]$id, [string]$reply) {
  return Post-Json "$Base/done" @{ id = $id; ok = $true; reply = $reply; meta = @{ conversationId = '' } }
}

$stamp = Get-Date -Format 'HHmmss'
$convA = "r8-a-$stamp"
$convB = "r8-b-$stamp"
$convC = "r8-c-$stamp"

# 0. clear leftovers from earlier runs so in-flight counts are exact
$pre = Get-Json "$Base/state"
foreach ($staleJob in @($pre.inFlight)) {
  if ($staleJob -and $staleJob.id) { Get-Json ("$Base/cancel?id=" + $staleJob.id) | Out-Null }
}
# 1. three conversations queue independently
$a = Ask $convA 'A1'
$b = Ask $convB 'B1'
$c = Ask $convC 'C1'
Check 'ask-accepted-3-conversations' ($a.ok -and $b.ok -and $c.ok) "A=$($a.id) B=$($b.id) C=$($c.id)"

# 2. two different clients run two conversations at the same time
$ca = Claim 'c-r8-a' $convA
Check 'client-a-claims-a' ($ca.job -and $ca.job.id -eq $a.id) "got=$($ca.job.id)"
$cb = Claim 'c-r8-b' $convB
Check 'client-b-claims-b' ($cb.job -and $cb.job.id -eq $b.id) "got=$($cb.job.id)"
$state = Get-Json "$Base/state"
Check 'two-in-flight' ($state.active -eq 2) "active=$($state.active) max=$($state.maxInflight)"

# 3. MAX_INFLIGHT is enforced
$cc = Claim 'c-r8-c' $convC
Check 'inflight-limit-blocks-third' ($null -eq $cc.job -and $cc.busy -eq 'in-flight-limit') "job=$($cc.job) busy=$($cc.busy)"

# 4. the same client cannot hold two turns
$ca2 = Claim 'c-r8-a' $convB
Check 'per-client-single-turn' ($null -eq $ca2.job -and $ca2.busy -eq 'client') "job=$($ca2.job) busy=$($ca2.busy)"

# 5. same conversation is serialised (409 CONVERSATION_BUSY), other conversations are not blocked
try {
  $dup = Ask $convA 'A2'
  Check 'same-conversation-busy' $false "unexpected ok id=$($dup.id)"
} catch {
  $resp = $_.Exception.Response
  $code = [int]$resp.StatusCode
  $body = (New-Object System.IO.StreamReader($resp.GetResponseStream())).ReadToEnd()
  Check 'same-conversation-busy' ($code -eq 409 -and $body -match 'CONVERSATION_BUSY') "HTTP=$code $body"
}

# 6. finish A -> the third conversation can enter, A's queue moves
Done $a.id 'A1-ok' | Out-Null
$cc2 = Claim 'c-r8-c' $convC
Check 'third-claims-after-free-slot' ($cc2.job -and $cc2.job.id -eq $c.id) "got=$($cc2.job.id)"
$a2 = Ask $convA 'A2'
Check 'ask-after-a-done-accepted' ($a2.ok -eq $true) "id=$($a2.id) position=$($a2.position)"

# 7. FIFO inside one conversation: A2 waits behind A1? A1 is done, so A2 is first -> position 1
Check 'fifo-position-1' ($a2.position -eq 1) "position=$($a2.position)"

Done $b.id 'B1-ok' | Out-Null
Start-Sleep -Milliseconds 300
$state = Get-Json "$Base/state"
Check 'only-one-in-flight-after-done' ($state.active -eq 1) "active=$($state.active)"

Done $c.id 'C1-ok' | Out-Null
# A2 has no owner; claim it to clean up
$ca3 = Claim 'c-r8-a' $convA
if ($ca3.job) { Done $ca3.job.id 'A2-ok' | Out-Null }

Start-Sleep -Milliseconds 300
$state = Get-Json "$Base/state"
Check 'all-finished' ($state.active -eq 0) "active=$($state.active)"

# 8. an old bundle never claims (version gate)
$stale = Claim 'c-old' $convC 'b172'
Check 'stale-client-blocked' ($null -eq $stale.job -and $stale.stale -eq $true) "stale=$($stale.stale)"

# 9. two renderers on the same view cannot both drive a page
$v1 = "r8-v1-$stamp"
$v2 = "r8-v2-$stamp"
Ask $v1 'VA' | Out-Null
Ask $v2 'VB' | Out-Null
Ping 'c-view-1' 'view-shared' | Out-Null
$c1 = Claim 'c-view-1' $v1
Ping 'c-view-2' 'view-shared' | Out-Null
$c2 = Claim 'c-view-2' $v2
Check 'view-lease-blocks-second' ($null -eq $c2.job -and $c2.busy -eq 'view') "job=$($c2.job) busy=$($c2.busy)"
if ($c1.job) { Done $c1.job.id 'VA-ok' | Out-Null }
$c2b = Claim 'c-view-2' $v2
if ($c2b.job) { Done $c2b.job.id 'VB-ok' | Out-Null }
$pass = ($results | Where-Object { -not $_.ok }).Count -eq 0
$results | ConvertTo-Json -Depth 4 | Out-File -FilePath (Join-Path (Split-Path -Parent $PSScriptRoot) 'docs\r8\host-results.json') -Encoding utf8
Write-Output ''
Write-Output ("RESULT: {0}  ({1}/{2})" -f $(if ($pass) { 'PASS' } else { 'FAIL' }), ($results | Where-Object { $_.ok }).Count, $results.Count)
if (-not $pass) { exit 1 }
