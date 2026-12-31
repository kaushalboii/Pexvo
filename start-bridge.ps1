# Pexvo Zero-Manual Bridge Launcher (Windows PowerShell)
param(
  [string]$SiteUrl = "https://kaushalboii.github.io/Pexvo/",
  [int]$Port = 3030,
  [string]$CacheDir = "$env:USERPROFILE\Downloads\pexvo-cache",
  [string]$RqbitVersion = "v9.1.0",
  [switch]$Clean
)
$ErrorActionPreference = "Stop"

if ($Clean) {
  if (Test-Path $CacheDir) { Remove-Item -Recurse -Force $CacheDir }
  New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
  Write-Host "Cleaned $CacheDir"
  exit 0
}

$BinDir = "$env:USERPROFILE\.pexvo\bin"
New-Item -ItemType Directory -Force -Path $CacheDir, $BinDir | Out-Null

$Rqbit = Get-Command rqbit -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue
if (-not $Rqbit) {
  $Rqbit = "$BinDir\rqbit.exe"
  if (-not (Test-Path $Rqbit)) {
    Write-Host "Downloading rqbit.exe ..."
    Invoke-WebRequest -Uri "https://github.com/ikatson/rqbit/releases/download/$RqbitVersion/rqbit.exe" -OutFile $Rqbit
  }
}

$Cf = Get-Command cloudflared -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue
if (-not $Cf) {
  $Cf = "$BinDir\cloudflared.exe"
  if (-not (Test-Path $Cf)) {
    Write-Host "Downloading cloudflared.exe ..."
    Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $Cf
  }
}

$env:RQBIT_HTTP_API_LISTEN_ADDR = "127.0.0.1:$Port"
$env:RQBIT_LISTEN_PORT = "4240"
$env:RQBIT_EXPERIMENTAL_UTP_LISTEN_ENABLE = "true"
$env:RQBIT_PEER_CONNECT_TIMEOUT = "6s"
$env:RQBIT_PEER_READ_WRITE_TIMEOUT = "20s"
$env:RQBIT_UPNP_PORT_FORWARD_DISABLE = "true"
$env:RQBIT_SESSION_PERSISTENCE_DISABLE = "true"
$env:CORS_ALLOW_REGEXP = "^https://kaushalboii\.github\.io$"

$LogDir = "$env:USERPROFILE\.pexvo\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$CfLog = "$LogDir\cloudflared.log"
if (Test-Path $CfLog) { Remove-Item -Force $CfLog }

$RqProc = Start-Process -FilePath $Rqbit -ArgumentList "server","start","`"$CacheDir`"" -NoNewWindow -PassThru
$CfProc = Start-Process -FilePath $Cf -ArgumentList "tunnel","--no-autoupdate","--protocol","http2","--url","http://127.0.0.1:$Port" -RedirectStandardError $CfLog -NoNewWindow -PassThru

try {
  $BridgeUrl = ""
  for ($i = 0; $i -lt 40; $i++) {
    if (Test-Path $CfLog) {
      $m = Select-String -Path $CfLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -AllMatches | Select-Object -First 1
      if ($m) { $BridgeUrl = $m.Matches[0].Value; break }
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $BridgeUrl) { throw "Timed out waiting for Cloudflare Tunnel URL." }

  $AutoLink = "$SiteUrl`?bridge=$BridgeUrl"
  Set-Clipboard -Value $AutoLink
  Write-Host "`nPexvo Bridge is LIVE!"
  Write-Host "Open link (copied & opening): $AutoLink`nPress Ctrl+C to stop.`n"
  Start-Process $AutoLink
  Wait-Process -Id $RqProc.Id
} finally {
  if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force }
  if ($RqProc -and -not $RqProc.HasExited) { Stop-Process -Id $RqProc.Id -Force }
}
