# Restore DeepSeek Harness app.asar to its pre-patch state.
# Closes nothing by itself: stop DeepSeek Harness first, then run this script.
#   pwsh -File __restore-dsh-asar.ps1            # refuses while the app is running
#   pwsh -File __restore-dsh-asar.ps1 -Force     # restore anyway
[CmdletBinding()]
param(
  [string]$InstallDir = 'D:\DEEPSEEK HARNESS',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$resources = Join-Path $InstallDir 'resources'
$asar      = Join-Path $resources 'app.asar'
$backup    = Join-Path $resources 'app.asar.original.bak'
$unpacked  = Join-Path $resources 'app.asar.unpacked\lib\main.js'

function Get-AppProcess {
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -like 'DeepSeek Harness*' }
}

if (-not (Test-Path -LiteralPath $backup)) {
  Write-Host "没有找到备份：$backup" -ForegroundColor Red
  Write-Host '无法自动还原。可尝试重新安装 DeepSeek Harness，或从你自己的备份恢复 app.asar。' -ForegroundColor Yellow
  exit 1
}

$running = Get-AppProcess
if ($running -and -not $Force) {
  Write-Host 'DeepSeek Harness 还在运行，app.asar 被占用。请先退出 DSH 再跑本脚本。' -ForegroundColor Yellow
  $running | ForEach-Object { Write-Host ("  进程: {0} (PID {1})" -f $_.ProcessName, $_.Id) }
  Write-Host '确认要强行覆盖请加 -Force。' -ForegroundColor Yellow
  exit 2
}

$backupSize = (Get-Item -LiteralPath $backup).Length
$currentSize = if (Test-Path -LiteralPath $asar) { (Get-Item -LiteralPath $asar).Length } else { -1 }
Write-Host ("当前 app.asar : {0:N0} 字节" -f $currentSize)
Write-Host ("备份 app.asar : {0:N0} 字节" -f $backupSize)

$staged = Join-Path $resources 'app.asar.restore.tmp'
Copy-Item -LiteralPath $backup -Destination $staged -Force
[System.IO.File]::Copy($staged, $asar, $true)
Remove-Item -LiteralPath $staged -Force

if (Test-Path -LiteralPath $unpacked) {
  Remove-Item -LiteralPath $unpacked -Force
  Write-Host "已删除补丁文件: $unpacked"
  $libDir = Split-Path -Parent $unpacked
  if ((Test-Path -LiteralPath $libDir) -and -not (Get-ChildItem -LiteralPath $libDir -Force | Select-Object -First 1)) {
    Remove-Item -LiteralPath $libDir -Force
  }
}

$restoredSize = (Get-Item -LiteralPath $asar).Length
if ($restoredSize -ne $backupSize) {
  Write-Host ("还原后大小异常: {0:N0} 字节，期望 {1:N0}" -f $restoredSize, $backupSize) -ForegroundColor Red
  exit 3
}

Write-Host ("已还原 app.asar: {0:N0} 字节（原厂 209,083,007）" -f $restoredSize) -ForegroundColor Green
Write-Host '现在可以正常启动 DeepSeek Harness；第三方登录弹窗与登录态持久化会回到默认行为。' -ForegroundColor Green
