#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== Firefox MCP Installer (Ubuntu / Linux) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed."
  echo "Install Node.js 20+ on Ubuntu:"
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -"
  echo "  sudo apt-get install -y nodejs"
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Error: Node.js >= 18 is required (found $(node -v))."
  exit 1
fi

echo "Installing npm dependencies..."
cd "$ROOT_DIR"
npm install --no-fund --no-audit

chmod +x "$ROOT_DIR/server/index.js"
chmod +x "$ROOT_DIR/scripts/package-extension.sh"

if command -v zip >/dev/null 2>&1; then
  bash "$ROOT_DIR/scripts/package-extension.sh"
fi

echo ""
echo "=== Setup complete! ==="
echo ""
echo "1) Add this to your AI MCP client config (Claude Desktop, Cursor, Antigravity, etc.):"
echo ""
cat <<EOF
{
  "mcpServers": {
    "firefox": {
      "command": "node",
      "args": ["$ROOT_DIR/server/index.js"]
    }
  }
}
EOF
echo ""
echo "2) Load the extension in Firefox:"
echo "   - Open about:debugging#/runtime/this-firefox"
echo "   - Click 'Load Temporary Add-on...'"
echo "   - Select: $ROOT_DIR/extension/manifest.json"
echo ""
