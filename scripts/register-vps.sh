#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "Usage: bash scripts/register-vps.sh <name> <mcp_url> <token>"
  echo "Example: bash scripts/register-vps.sh my-mac http://100.64.0.10:8787/mcp your-secret-token"
  exit 1
fi

NAME="$1"
MCP_URL="$2"
TOKEN="$3"

HEALTH_URL="${MCP_URL%/mcp}/health"
echo "[1/3] Checking connectivity to ${HEALTH_URL} ..."
if curl -fsS --max-time 5 "$HEALTH_URL"; then
  echo ""
  echo "      Health check OK!"
else
  echo ""
  echo "[WARN] Could not reach ${HEALTH_URL} right now. Make sure Tailscale is running on both VPS and target PC."
  echo "       Continuing registration anyway..."
fi

# 2. Register in Codex (~/.codex/config.toml)
echo "[2/3] Registering '${NAME}' in Codex (~/.codex/config.toml)..."
mkdir -p "$HOME/.codex"
CODEX_CFG="$HOME/.codex/config.toml"
touch "$CODEX_CFG"

python3 - "$CODEX_CFG" "$NAME" "$MCP_URL" "$TOKEN" <<'PY'
import re, sys, pathlib

cfg_path = pathlib.Path(sys.argv[1])
name = sys.argv[2]
url = sys.argv[3]
token = sys.argv[4]

text = cfg_path.read_text(encoding="utf-8") if cfg_path.exists() else ""

# Remove existing [mcp_servers.<name>] or [mcp_servers."<name>"] section
section_pattern = re.compile(
    rf'(?ms)^\[mcp_servers\.(?:"{re.escape(name)}"|{re.escape(name)})(?:\.[^\]]+)?\]\n.*?(?=^\[|\Z)'
)
text = re.sub(section_pattern, "", text).rstrip()

new_block = f'''[mcp_servers.{name}]
url = "{url}"
http_headers = {{ Authorization = "Bearer {token}" }}
'''

updated = (text + "\n\n" + new_block) if text else new_block
cfg_path.write_text(updated, encoding="utf-8")
print(f"      Updated {cfg_path} with [mcp_servers.{name}]")
PY

# 3. Register in Claude Code (user scope)
echo "[3/3] Registering '${NAME}' in Claude Code (user scope)..."
if command -v claude >/dev/null 2>&1; then
  claude mcp remove -s user "$NAME" >/dev/null 2>&1 || true
  claude mcp add --transport http --scope user "$NAME" "$MCP_URL" --header "Authorization: Bearer ${TOKEN}"
  echo "      Registered in Claude Code!"
else
  echo "      claude CLI not found in PATH; skipped Claude Code registration."
fi

echo ""
echo "Done! Refresh CloudCLI or start a new Codex/Claude session to use '${NAME}'."
