# Apply the DSH built-in browser patch to resources/app.asar.
#
#   - allows window.open popups that pass the browser tab's navigation allow-list
#     (Google / Apple / Microsoft login)
#   - gives every built-in browser tab one shared persistent cookie jar, so a
#     login survives switching Workspace, closing the tab and restarting DSH
#
# Usage (DeepSeek Harness must be closed):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File __asar-apply.ps1                 # patch the install detected from the running exe path
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File __asar-apply.ps1 -InstallDir 'D:\DEEPSEEK HARNESS'
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File __asar-apply.ps1 -Force          # patch even if DSH looks like it is running
#
# Keep an existing cookie jar: pass -SharedIdentity 'cwd:C:\path\to\workspace'
# (the jar is named after the FNV-1a hash of that string, e.g. cwd:... -> 6370ffd5).
#
# The original app.asar is kept as app.asar.original.bak next to it; undo with
# __restore-dsh-asar.ps1.
[CmdletBinding()]
param(
  [string]$InstallDir = 'D:\DEEPSEEK HARNESS',
  [string]$ElectronExe,
  [string]$SharedIdentity,
  [string]$ExpectHash,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$resources = Join-Path $InstallDir 'resources'
$asar      = Join-Path $resources 'app.asar'
$backup    = Join-Path $resources 'app.asar.original.bak'
$unpacked  = Join-Path $resources 'app.asar.unpacked\lib\main.js'
$work      = Join-Path $PSScriptRoot '.asar-work'
$patchJS   = Join-Path $PSScriptRoot '__asar-patch.js'

if (-not $ElectronExe) { $ElectronExe = Join-Path $InstallDir 'DeepSeek Harness.exe' }

foreach ($p in @($asar, $patchJS)) {
  if (-not (Test-Path -LiteralPath $p)) {
    Write-Host "缺少文件: $p" -ForegroundColor Red
    exit 1
  }
}
if (-not (Test-Path -LiteralPath $ElectronExe)) {
  Write-Host "找不到 DeepSeek Harness.exe: $ElectronExe" -ForegroundColor Red
  Write-Host '用 -InstallDir 指定安装目录，或用 -ElectronExe 指定程序路径。' -ForegroundColor Yellow
  exit 1
}

$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'DeepSeek Harness*' }
if ($running -and -not $Force) {
  Write-Host 'DeepSeek Harness 还在运行，app.asar 被占用。请先退出 DSH（含托盘图标）再跑本脚本。' -ForegroundColor Yellow
  $running | ForEach-Object { Write-Host ("  进程: {0} (PID {1})" -f $_.ProcessName, $_.Id) }
  Write-Host '确认要强行写入请加 -Force。' -ForegroundColor Yellow
  exit 2
}

# 1) source of truth: the pristine backup. Create it from app.asar the first time.
if (-not (Test-Path -LiteralPath $backup)) {
  if (Test-Path -LiteralPath $unpacked) {
    Write-Host '检测到这个安装已经打过补丁，但找不到 app.asar.original.bak。' -ForegroundColor Red
    Write-Host '没有办法安全地重新打补丁：请先重装 DeepSeek Harness，然后再运行本脚本。' -ForegroundColor Yellow
    exit 3
  }
  Write-Host "第一次打补丁，备份 app.asar 到 $backup" -ForegroundColor Cyan
  Copy-Item -LiteralPath $asar -Destination $backup -Force
}
$backupSize = (Get-Item -LiteralPath $backup).Length

# 2) build the patched asar in a work dir (script needs a name ending in .asar)
if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
New-Item -ItemType Directory -Path $work | Out-Null
$stagedOriginal = Join-Path $work 'original.asar'
Write-Host '复制备份到工作目录…' -ForegroundColor Cyan
Copy-Item -LiteralPath $backup -Destination $stagedOriginal -Force

$env:ELECTRON_RUN_AS_NODE = '1'
$env:DSH_ASAR_WORK = $work
$env:DSH_ASAR_ORIGINAL = $stagedOriginal
if ($SharedIdentity) { $env:DSH_SHARED_IDENTITY = $SharedIdentity }
if ($ExpectHash) { $env:DSH_EXPECT_HASH = $ExpectHash }

$outLog = Join-Path $work 'patch.out.log'
$errLog = Join-Path $work 'patch.err.log'
Write-Host '生成补丁版 app.asar…（约 10-30 秒）' -ForegroundColor Cyan
$proc = Start-Process -FilePath $ElectronExe -ArgumentList $patchJS `
  -RedirectStandardOutput $outLog -RedirectStandardError $errLog -Wait -PassThru -NoNewWindow
if ($proc.ExitCode -ne 0) {
  Get-Content -LiteralPath $outLog -ErrorAction SilentlyContinue | Select-Object -Last 6 | ForEach-Object { Write-Host $_ -ForegroundColor DarkGray }
  Get-Content -LiteralPath $errLog -ErrorAction SilentlyContinue | Select-Object -First 8 | ForEach-Object { Write-Host $_ -ForegroundColor Red }
  Write-Host "补丁生成失败（EXIT=$($proc.ExitCode)），安装目录没有被改动。" -ForegroundColor Red
  exit 4
}

$patched      = Join-Path $work 'app-patched.asar'
$patchedMain  = Join-Path $work 'app-patched.asar.unpacked\lib\main.js'
foreach ($p in @($patched, $patchedMain)) {
  if (-not (Test-Path -LiteralPath $p)) { Write-Host "补丁产物缺失: $p" -ForegroundColor Red; exit 5 }
}
$patchedSize = (Get-Item -LiteralPath $patched).Length

# 3) install: unpacked main.js first, then swap app.asar
$unpackedDir = Split-Path -Parent $unpacked
New-Item -ItemType Directory -Path $unpackedDir -Force | Out-Null
Copy-Item -LiteralPath $patchedMain -Destination $unpacked -Force

$stagedAsar = Join-Path $resources 'app.asar.patch.tmp'
Copy-Item -LiteralPath $patched -Destination $stagedAsar -Force
[System.IO.File]::Copy($stagedAsar, $asar, $true)
Remove-Item -LiteralPath $stagedAsar -Force

# 4) verify what actually landed on disk
$installedSize = (Get-Item -LiteralPath $asar).Length
$mainText = [System.IO.File]::ReadAllText($unpacked, [System.Text.Encoding]::UTF8)
$sharedLine = Get-Content -LiteralPath $outLog -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'shared identity' | Select-Object -First 1
if ($sharedLine) { Write-Host ('  ' + $sharedLine.Line) -ForegroundColor DarkGray }
$checks = [ordered]@{
  'app.asar 大小'          = ($installedSize -eq $patchedSize)
  '共用持久分区'            = $mainText.Contains('partition = "persist:dsh-sidebar-browser-')
  'window.open 放行'       = $mainText.Contains('return { action: "allow" };')
  '弹窗守卫'               = $mainText.Contains('did-create-window')
}
if ($ExpectHash) {
  $checks['分区哈希'] = $mainText.Contains('persist:dsh-sidebar-browser-' + $ExpectHash + '"')
}
$allOk = $true
foreach ($k in $checks.Keys) {
  $ok = $checks[$k]
  if (-not $ok) { $allOk = $false }
  Write-Host ("  {0,-14} {1}" -f $k, $(if ($ok) { 'OK' } else { 'FAIL' })) -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
}
Write-Host ("安装目录 app.asar: {0:N0} 字节（原厂备份 {1:N0} 字节）" -f $installedSize, $backupSize)
if (-not $allOk) {
  Write-Host '校验没通过，请跑 __restore-dsh-asar.ps1 还原后再试。' -ForegroundColor Red
  exit 6
}

Write-Host ''
Write-Host '补丁已生效于磁盘，重启 DeepSeek Harness 后开始工作。' -ForegroundColor Green
Write-Host '  撤销：关掉 DSH → powershell.exe -NoProfile -ExecutionPolicy Bypass -File __restore-dsh-asar.ps1' -ForegroundColor DarkGray
Write-Host '  升级 DSH 会覆盖 resources/app.asar，需要重新跑本脚本。' -ForegroundColor DarkGray
