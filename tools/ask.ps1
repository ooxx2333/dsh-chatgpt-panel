<#
  向 DSH 侧栏里的 ChatGPT 发一句话，等它答完再返回（对话桥接的最小客户端）。
  用法：
    .\tools\ask.ps1 -Text "你好"
    .\tools\ask.ps1 -Text "继续" -ConversationId 6b1ad9b7-e570-83ec-8229-082f53debb03
    .\tools\ask.ps1 -File .\prompt.md -Force
  不传 -ConversationId 时沿用上一次的会话（宿主会从 webview 心跳里记）。
  -Force 在正文前加 [[force]]：允许覆盖输入框里残留的草稿。
  端口默认自动发现（DSH 重启后端口会变），也可 -BaseUrl 指定。
#>
[CmdletBinding()]
param(
  [string]$Text,
  [string]$File,
  [string]$ConversationId = '',
  [switch]$Force,
  [int]$TimeoutSeconds = 300,
  [string]$BaseUrl = ''
)

$ErrorActionPreference = 'Stop'

function Find-BridgeBase {
  $holders = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
  if (-not $holders) { return $null }
  $ids = $holders.Id
  $ports = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $ids -contains $_.OwningProcess } |
    Select-Object -ExpandProperty LocalPort -Unique
  foreach ($port in $ports) {
    $candidate = "http://127.0.0.1:$port/plugins/dsh-chatgpt-panel/bridge"
    try {
      $null = Invoke-RestMethod "$candidate/state" -TimeoutSec 2
      return $candidate
    } catch {
      continue
    }
  }
  return $null
}

if (-not $BaseUrl) {
  $BaseUrl = Find-BridgeBase
  if (-not $BaseUrl) { throw '没有找到对话桥接（DSH 没开，或面板插件没加载）' }
}

if ($File) { $Text = [System.IO.File]::ReadAllText((Resolve-Path $File), [System.Text.Encoding]::UTF8) }
if (-not $Text) { throw '需要 -Text 或 -File' }
if ($Force -and -not $Text.StartsWith('[[force]]')) { $Text = '[[force]] ' + $Text }

$payload = @{ text = $Text; claimPolicy = 'headless'; timeoutMs = ($TimeoutSeconds * 1000) } | ConvertTo-Json -Depth 3
if ($ConversationId) {
  $payload = @{ text = $Text; conversationId = $ConversationId; claimPolicy = 'headless'; timeoutMs = ($TimeoutSeconds * 1000) } | ConvertTo-Json -Depth 3
}
$bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)

# 中文必须走 UTF-8 字节：Invoke-RestMethod 发字符串会按 ASCII 截断成问号。
$ask = Invoke-RestMethod -Method Post "$BaseUrl/ask" -ContentType 'application/json; charset=utf-8' -Body $bytes
$deadline = (Get-Date).AddSeconds($TimeoutSeconds + 30)
while ((Get-Date) -lt $deadline) {
  $result = Invoke-RestMethod "$BaseUrl/wait?id=$($ask.id)&timeoutMs=20000"
  if (-not $result.pending) {
    if ($result.state -eq 'done') {
      if ($result.meta.contextLimit) { [Console]::Error.WriteLine('上下文到顶，已续接到新对话') }
      $result.reply
      exit 0
    }
    $detail = if ($result.meta) { $result.meta | ConvertTo-Json -Depth 5 -Compress } else { '' }
    [Console]::Error.WriteLine("失败：$($result.error)  $detail")
    exit 1
  }
}
[Console]::Error.WriteLine('超时：ChatGPT 还没有答完')
exit 2