# One 启动 round from the command line: brief -> GPT -> record.
# Same endpoints the panel button calls, so a PASS here means the button works.
[CmdletBinding()]
param(
  [string]$Base = 'http://127.0.0.1:64384',
  [int]$TimeoutSeconds = 480
)

$ErrorActionPreference = 'Stop'
$briefUrl = $Base + '/plugins/dsh-chatgpt-panel/collab?action=brief'
$askUrl = $Base + '/plugins/dsh-chatgpt-panel/bridge/ask'
$jobsUrl = $Base + '/plugins/dsh-chatgpt-panel/bridge/jobs'
$recordUrl = $Base + '/plugins/dsh-chatgpt-panel/collab'
$tmp = Join-Path $env:TEMP ('collab-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

function Write-Utf8([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}
function Read-Json([string]$Url) {
  $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 60
  return [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray()) | ConvertFrom-Json
}
function Post-Json([string]$Url, [string]$BodyFile) {
  $out = & curl.exe -s -X POST -H 'content-type: application/json' --data-binary "@$BodyFile" $Url
  return $out | ConvertFrom-Json
}

$brief = Read-Json $briefUrl
if ($brief.ok -ne $true) { throw "brief failed: $($brief.error)" }
$requestId = 'collab-test-' + (Get-Date -Format 'HHmmss')
Write-Host "repo=$($brief.repo) branch=$($brief.branch) dirty=$($brief.dirty) conv=$($brief.conversationId)"
Write-Host "requestId=$requestId"

$askBody = Join-Path $tmp 'ask.json'
Write-Utf8 $askBody (@{ conversationId = $brief.conversationId; requestId = $requestId; text = $brief.text; claimPolicy = 'headless'; timeoutMs = 300000 } | ConvertTo-Json -Compress)
$asked = Post-Json $askUrl $askBody
if ($asked.ok -ne $true) { throw "ask failed: $($asked.error)" }
$jobId = [string]$asked.id
Write-Host "job=$jobId duplicate=$($asked.duplicate)"

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$record = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  $record = Read-Json ($jobsUrl + '?id=' + $jobId)
  Write-Host "  state=$($record.state)"
  if ($record.state -eq 'failed') { throw "job failed: $($record.error)" }
  if ($record.state -eq 'done') { break }
}
if ($null -eq $record -or $record.state -ne 'done') { throw 'timed out waiting for GPT' }

$reply = [string]$record.reply
if ($reply.Trim() -eq '') { throw 'empty reply' }
Write-Host ("reply chars=" + $reply.Length)
Write-Host $reply

$recBody = Join-Path $tmp 'record.json'
Write-Utf8 $recBody (@{ requestId = $requestId; conversationId = $brief.conversationId; brief = $brief.text; reply = $reply } | ConvertTo-Json -Compress)
$saved = Post-Json $recordUrl $recBody
Write-Host "recorded=$($saved.ok) file=$($saved.file)"
Remove-Item -Recurse -Force $tmp
