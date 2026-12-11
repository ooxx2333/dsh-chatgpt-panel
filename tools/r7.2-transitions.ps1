# R7.2.3 状态机：非法转换必须被拒绝，终态不得复活
param(
  [string]$Base = 'http://127.0.0.1:59830',
  [string]$Required = 'b169'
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

function Post-Code([string]$url, $body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
  try {
    $r = Invoke-WebRequest -Uri $url -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 30
    return [pscustomobject]@{ code = [int]$r.StatusCode; body = ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json) }
  } catch {
    $resp = $_.Exception.Response
    $code = [int]$resp.StatusCode
    $reader = New-Object IO.StreamReader($resp.GetResponseStream())
    $txt = $reader.ReadToEnd()
    return [pscustomobject]@{ code = $code; body = ($txt | ConvertFrom-Json) }
  }
}

function Poll([string]$client, [string]$conv) {
  return Get-Json ($bridge + '/job?client=' + $client + '&conv=' + $conv + '&code=' + $Required + '&webviews=1')
}

$st0 = Get-Json ($bridge + '/state')
if ($st0.activeId) { try { Post-Code ($bridge + '/cancel') @{ id = $st0.activeId } | Out-Null } catch { } ; Start-Sleep -Milliseconds 500 }

$conv = "testr723-$stamp"

# t1: 没认领就 /done -> 400，状态仍是 queued
$j1 = (Post-Code ($bridge + '/ask') @{ conversationId = $conv; requestId = "r723-$stamp-a"; text = 'R7.2.3 状态机 A'; claimPolicy = 'headless' }).body
$d0 = Post-Code ($bridge + '/done') @{ id = $j1.id; ok = $true; reply = '不应被接受' }
Check 't1-done-without-claim-refused' ($d0.code -eq 400 -and [string]$d0.body.error -eq 'INVALID_TRANSITION') ("code=" + $d0.code + " error=" + [string]$d0.body.error)
$rec0 = Get-Json ($bridge + '/jobs?id=' + $j1.id)
Check 't1-state-still-queued' ([string]$rec0.state -eq 'queued' -and [string]$rec0.reply -eq '') ("state=" + [string]$rec0.state)

# t2: 正常认领 -> done
$claimed = Poll 'c-sm' $conv
Check 't2-claimed' ([string]$claimed.job.id -eq [string]$j1.id) ("job=" + [string]$claimed.job.id)
$d1 = Post-Code ($bridge + '/done') @{ id = $j1.id; ok = $true; reply = 'R7.2.3 唯一回复' }
Check 't2-done-ok' ($d1.code -eq 200) ("code=" + $d1.code)

# t3: 终态再 /done -> duplicate，reply 不变
$d2 = Post-Code ($bridge + '/done') @{ id = $j1.id; ok = $true; reply = '第二次' }
$rec1 = Get-Json ($bridge + '/jobs?id=' + $j1.id)
Check 't3-terminal-idempotent' ([string]$d2.body.duplicate -eq 'True' -and [string]$rec1.reply -eq 'R7.2.3 唯一回复') ("dup=" + [string]$d2.body.duplicate + " reply=" + [string]$rec1.reply)

# t4: 终态不再被认领
$claimed2 = Poll 'c-sm' $conv
Check 't4-terminal-not-claimable' ($null -eq $claimed2.job) ("job=" + [string]$claimed2.job.id)

# t5: 取消后 /done -> duplicate，状态保持 canceled
$j2 = (Post-Code ($bridge + '/ask') @{ conversationId = $conv; requestId = "r723-$stamp-b"; text = 'R7.2.3 状态机 B'; claimPolicy = 'headless' }).body
Poll 'c-sm' $conv | Out-Null
$c1 = Post-Code ($bridge + '/cancel') @{ id = $j2.id }
$d3 = Post-Code ($bridge + '/done') @{ id = $j2.id; ok = $true; reply = '取消后不该写' }
$rec2 = Get-Json ($bridge + '/jobs?id=' + $j2.id)
Check 't5-canceled-stays-canceled' ([string]$c1.body.state -eq 'canceled' -and [string]$rec2.state -eq 'canceled' -and [string]$rec2.reply -eq '') ("state=" + [string]$rec2.state + " reply=" + [string]$rec2.reply)

$total = $results.Count
$passed = $total - ($results | Where-Object { -not $_.ok }).Count
Write-Host ("total={0} passed={1} failed={2}" -f $total, $passed, ($total - $passed))
$outDir = Join-Path (Get-Location) 'docs\r7.2'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
[IO.File]::WriteAllText((Join-Path $outDir 'transition-results.json'), ($results | ConvertTo-Json -Depth 3), (New-Object System.Text.UTF8Encoding $true))
if ($passed -ne $total) { exit 1 }
'PASS'