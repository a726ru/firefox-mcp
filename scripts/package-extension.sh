#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="$ROOT_DIR/extension"
DIST_DIR="$ROOT_DIR/dist"

mkdir -p "$DIST_DIR"

if ! command -v zip >/dev/null 2>&1; then
  echo "Error: 'zip' is not installed. Install it with: sudo apt install zip" >&2
  exit 1
fi

rm -f "$DIST_DIR/firefox-mcp.xpi"
(cd "$EXT_DIR" && zip -r -q "$DIST_DIR/firefox-mcp.xpi" .)
echo "Packaged: $DIST_DIR/firefox-mcp.xpi"
