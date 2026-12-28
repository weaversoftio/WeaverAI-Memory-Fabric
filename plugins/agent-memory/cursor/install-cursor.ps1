# Use -Upgrade to preserve the existing connection, or -Uninstall to remove.
param(
  [string]$Url = "https://weaverai.platform.weaversoft.io/api/mcp-proxy/memory-mcp",
  [string]$Key,
  [string]$AgentId,
  [string]$PlatformToken,
  [switch]$Upgrade,
  [switch]$Uninstall,
  [string]$CursorDir = (Join-Path $HOME ".cursor")
)
$ErrorActionPreference = "Stop"
function Read-MemorySecret([string]$prompt) {
  $secret = Read-Host -AsSecureString $prompt
  return (New-Object System.Net.NetworkCredential("", $secret)).Password
}
node --use-system-ca -v | Out-Null
if ($LASTEXITCODE) { throw "Install Node.js 22.15+ or 24 LTS." }
$helper = Join-Path $PSScriptRoot 'memory-fabric-hook.cjs'
$tempDir = $null
$old = @{}
foreach ($name in 'MF_URL','MF_KEY','MF_AGENT','MF_TOKEN') {
  $old[$name] = [Environment]::GetEnvironmentVariable($name)
}
try {
  if (-not (Test-Path -LiteralPath $helper)) {
    $tempDir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
    $helper = Join-Path $tempDir.FullName 'memory-fabric-hook.cjs'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/weaversoftio/WeaverAI-Memory-Fabric/v2.0.7/plugins/agent-memory/cursor/memory-fabric-hook.cjs' -OutFile $helper
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($helper))).Replace('-', '') }
  finally { $sha.Dispose() }
  if ($digest -ne 'c61580f7d1e798a67a2458dcb27380d118cf2b5ffe6a986119705d9acb1e9d39') {
    throw "Helper checksum mismatch"
  }
  $mode = "install"
  if ($Uninstall) { $mode = "uninstall" }
  elseif ($Upgrade) { $mode = "upgrade" }
  elseif (([uri]$Url).IsLoopback) {
    if (-not $Key) { $Key = Read-MemorySecret "Memory key" }
  } elseif (-not $PlatformToken) { $PlatformToken = Read-MemorySecret "WAIP token" }
  $env:MF_URL = $Url
  $env:MF_AGENT = $AgentId
  $env:MF_TOKEN = $PlatformToken
  $env:MF_KEY = $Key
  node --use-system-ca $helper $mode $CursorDir
  if ($LASTEXITCODE) { throw "Cursor setup failed" }
} finally {
  foreach ($name in $old.Keys) { [Environment]::SetEnvironmentVariable($name, $old[$name]) }
  if ($tempDir) {
    if (Test-Path -LiteralPath $helper) { Remove-Item -LiteralPath $helper }
    Remove-Item -LiteralPath $tempDir.FullName
  }
}
