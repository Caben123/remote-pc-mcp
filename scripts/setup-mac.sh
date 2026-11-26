#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR"

INSTALL_SERVICE=false
for arg in "$@"; do
  case "$arg" in
    --install-service) INSTALL_SERVICE=true ;;
    *) echo "Unknown argument: $arg"; exit 1 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (>= 20) not found. Install it first (e.g. brew install node)."
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[ERROR] Node.js >= 20 required (current: $("$NODE_BIN" -v))."
  exit 1
fi

if [ ! -d "$PROJECT_DIR/node_modules" ]; then
  echo "[1/3] Installing npm dependencies..."
  npm install --no-audit --no-fund
else
  echo "[1/3] Dependencies already installed."
fi

ENV_FILE="$PROJECT_DIR/.env"
if [ ! -f "$ENV_FILE" ]; then
  TOKEN="$(openssl rand -hex 24)"
  cat > "$ENV_FILE" <<EOF
HOST=auto
PORT=8787
MACHINE_NAME=my-mac
MCP_TOKEN=${TOKEN}
ALLOWED_ROOTS=
COMMAND_TIMEOUT_MS=60000
MAX_OUTPUT_CHARS=40000
ENABLE_DESKTOP_TOOLS=true
SCREENSHOT_MAX_WIDTH=1440
EOF
  chmod 600 "$ENV_FILE"
  echo "[2/3] Created .env with a fresh random MCP_TOKEN."
else
  echo "[2/3] Keeping existing .env."
fi

# Read values from .env
PORT="$(grep -E '^PORT=' "$ENV_FILE" | head -n1 | cut -d= -f2- || echo 8787)"
MACHINE_NAME="$(grep -E '^MACHINE_NAME=' "$ENV_FILE" | head -n1 | cut -d= -f2- || echo my-mac)"
MCP_TOKEN="$(grep -E '^MCP_TOKEN=' "$ENV_FILE" | head -n1 | cut -d= -f2-)"

TS_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
fi

if [ "$INSTALL_SERVICE" = true ]; then
  PLIST_DIR="$HOME/Library/LaunchAgents"
  PLIST_PATH="$PLIST_DIR/com.remote-pc-mcp.plist"
  LOG_DIR="$PROJECT_DIR/logs"
  mkdir -p "$PLIST_DIR" "$LOG_DIR"

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.remote-pc-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${PROJECT_DIR}/src/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

  launchctl bootout "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
  launchctl kickstart -k "gui/$(id -u)/com.remote-pc-mcp" 2>/dev/null || true
  echo "[3/3] Installed and started macOS LaunchAgent: $PLIST_PATH"
else
  echo "[3/3] Setup complete! Run 'npm start' to start now, or rerun with '--install-service' for auto-start."
fi

echo ""
echo "============================================================"
echo "Machine Name : ${MACHINE_NAME}"
echo "Tailscale IP : ${TS_IP:-<not detected - open Tailscale first>}"
echo "MCP Endpoint : http://${TS_IP:-<YOUR_MAC_TAILSCALE_IP>}:${PORT}/mcp"
echo "============================================================"
echo ""
echo "Next step — run this on your VPS (as the CloudCLI user, e.g. coder):"
echo ""
echo "  bash scripts/register-vps.sh ${MACHINE_NAME} http://${TS_IP:-<YOUR_MAC_TAILSCALE_IP>}:${PORT}/mcp ${MCP_TOKEN}"
echo ""
echo "macOS Permissions (for desktop GUI tools):"
echo "  System Settings -> Privacy & Security -> Accessibility & Screen Recording"
echo "  Grant access to Terminal / iTerm / Node (${NODE_BIN})."
