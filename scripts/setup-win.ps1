param(
    [switch]$InstallStartup,
    [string]$MachineName = "my-win",
    [int]$Port = 8788
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectDir = Resolve-Path (Join-Path $ScriptDir "..")
Set-Location $ProjectDir

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Error "Node.js (>= 20) not found. Please install Node.js LTS from https://nodejs.org/"
    exit 1
}

$NodeVersion = (& node -p "process.versions.node.split('.')[0]").Trim()
if ([int]$NodeVersion -lt 20) {
    Write-Error "Node.js >= 20 is required. Current: $(& node -v)"
    exit 1
}

if (-not (Test-Path (Join-Path $ProjectDir "node_modules"))) {
    Write-Host "[1/3] Installing npm dependencies..."
    & npm install --no-audit --no-fund
} else {
    Write-Host "[1/3] Dependencies already installed."
}

$EnvFile = Join-Path $ProjectDir ".env"
if (-not (Test-Path $EnvFile)) {
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $Token = -join ($bytes | ForEach-Object { $_.ToString("x2") })

    $EnvContent = @"
HOST=auto
PORT=$Port
MACHINE_NAME=$MachineName
MCP_TOKEN=$Token
ALLOWED_ROOTS=
COMMAND_TIMEOUT_MS=60000
MAX_OUTPUT_CHARS=40000
ENABLE_DESKTOP_TOOLS=true
SCREENSHOT_MAX_WIDTH=1440
"@
    Set-Content -Path $EnvFile -Value $EnvContent -Encoding UTF8
    Write-Host "[2/3] Created .env with a fresh random MCP_TOKEN."
} else {
    Write-Host "[2/3] Keeping existing .env."
}

$EnvLines = Get-Content $EnvFile
$ReadEnv = {
    param($key, $fallback)
    $line = $EnvLines | Where-Object { $_ -match "^$key=" } | Select-Object -First 1
    if ($line) { return ($line -split "=", 2)[1].Trim() }
    return $fallback
}

$FinalPort = & $ReadEnv "PORT" $Port
$FinalName = & $ReadEnv "MACHINE_NAME" $MachineName
$FinalToken = & $ReadEnv "MCP_TOKEN" ""

# Detect Tailscale IPv4
$TsIp = ""
$TsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
if ($TsCmd) {
    try {
        $TsIp = (& tailscale ip -4 2>$null | Select-Object -First 1).Trim()
    } catch {}
}
if (-not $TsIp) {
    $TsIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match "^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\." } |
        Select-Object -First 1 -ExpandProperty IPAddress)
}

if ($InstallStartup) {
    $LogDir = Join-Path $ProjectDir "logs"
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

    $VbsPath = Join-Path $ProjectDir "scripts\start-hidden.vbs"
    $NodeExe = $NodeCmd.Source
    $EntryJs = Join-Path $ProjectDir "src\index.js"
    $VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$ProjectDir"
WshShell.Run """$NodeExe"" ""$EntryJs""", 0, False
"@
    Set-Content -Path $VbsPath -Value $VbsContent -Encoding ASCII

    $StartupDir = [Environment]::GetFolderPath("Startup")
    $ShortcutPath = Join-Path $StartupDir "RemotePcMcp.lnk"
    $WshShell = New-Object -ComObject WScript.Shell
    $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
    $Shortcut.TargetPath = "wscript.exe"
    $Shortcut.Arguments = "`"$VbsPath`""
    $Shortcut.WorkingDirectory = "$ProjectDir"
    $Shortcut.Save()

    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsPath`""
    Write-Host "[3/3] Installed Windows Startup shortcut & started in background: $ShortcutPath"
} else {
    Write-Host "[3/3] Setup complete! Run 'npm start' to start now, or rerun with '-InstallStartup' for auto-start."
}

$DisplayIp = if ($TsIp) { $TsIp } else { "<YOUR_WIN_TAILSCALE_IP>" }
Write-Host ""
Write-Host "============================================================"
Write-Host "Machine Name : $FinalName"
Write-Host "Tailscale IP : $(if ($TsIp) { $TsIp } else { '<not detected - open Tailscale first>' })"
Write-Host "MCP Endpoint : http://${DisplayIp}:${FinalPort}/mcp"
Write-Host "============================================================"
Write-Host ""
Write-Host "Next step — run this on your VPS (as the CloudCLI user, e.g. coder):"
Write-Host ""
Write-Host "  bash scripts/register-vps.sh $FinalName http://${DisplayIp}:${FinalPort}/mcp $FinalToken"
Write-Host ""
