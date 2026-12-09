# V5.2-G3.6.1 read-only Windows evidence probe.
#
# Supplies the facts Node cannot read portably: process start time, TCP listener
# ownership, junction link type/target, and a hash of the deployed directory.
# It writes nothing except --out and never touches the process, the queue, or
# the plugin.
#
# usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/v52g36-host-probe.ps1 -Out facts.json \
#       -ProbePath <junction path> [-HostPid 13808]
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$ProbePath,
  [int]$HostPid = 0
)

$ErrorActionPreference = 'Stop'

function Get-DirHash([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if (-not $item.PSIsContainer) { throw "not a directory: $Path" }
  $lines = New-Object System.Collections.ArrayList
  Get-ChildItem -LiteralPath $Path -Recurse -File -Force | Sort-Object FullName | ForEach-Object {
    $rel = $_.FullName.Substring($item.FullName.Length + 1)
    $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    [void]$lines.Add("$rel`t$($_.Length)`t$hash")
  }
  $payload = [Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))
  $sha = [Security.Cryptography.SHA256]::Create()
  $digest = [BitConverter]::ToString($sha.ComputeHash($payload)).Replace('-', '').ToLowerInvariant()
  return [pscustomobject]@{ path = $item.FullName; files = $lines.Count; hash = $digest }
}

$probeItem = Get-Item -LiteralPath $ProbePath -Force
$linkType = $probeItem.LinkType
$target = $null
if ($probeItem.Target) { $target = @($probeItem.Target)[0] }
$realpath = $null
try { $realpath = (Get-Item -LiteralPath $ProbePath -Force).Target } catch { }
if (-not $realpath) { $realpath = (Resolve-Path -LiteralPath $ProbePath).ProviderPath }

$process = $null
if ($HostPid -gt 0) {
  $p = Get-Process -Id $HostPid -ErrorAction Stop
  $process = [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; startTime = $p.StartTime.ToString('o') }
}

$listeners = @()
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $listeners += [pscustomobject]@{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess; address = $_.LocalAddress }
}

$facts = [pscustomobject]@{
  takenAt = (Get-Date).ToString('o')
  host = [pscustomobject]@{ pid = $HostPid }
  process = $process
  listeners = $listeners
  junction = [pscustomobject]@{ path = $probeItem.FullName; linkType = $linkType; target = $target; realpath = $realpath }
  deployDir = (Get-DirHash -Path $ProbePath)
}

$json = $facts | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText($Out, $json + "`n", (New-Object Text.UTF8Encoding($false)))
Write-Output "host-facts written: $Out"

