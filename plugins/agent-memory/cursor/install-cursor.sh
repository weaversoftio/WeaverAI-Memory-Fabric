#!/usr/bin/env bash
# Run with --upgrade to keep existing connection settings, or --uninstall to remove.
set -euo pipefail
umask 077
dir="$HOME/.cursor"
mode=install
MF_URL=https://weaverai.platform.weaversoft.io/api/mcp-proxy/memory-mcp
MF_KEY= MF_AGENT= MF_TOKEN=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --upgrade) mode=upgrade; shift ;;
    --uninstall) mode=uninstall; shift ;;
    --url) MF_URL="$2"; shift 2 ;;
    --key) MF_KEY="$2"; shift 2 ;;
    --agent-id) MF_AGENT="$2"; shift 2 ;;
    --platform-token) MF_TOKEN="$2"; shift 2 ;;
    *) echo 'Unknown installer argument' >&2; exit 1 ;;
  esac
done
node --use-system-ca -v >/dev/null || { echo 'Install Node.js 22.15+ or 24 LTS.' >&2; exit 1; }
helper="$(cd "$(dirname "$0")" && pwd)/memory-fabric-hook.cjs"
if [ ! -f "$helper" ]; then
  tmp=$(mktemp -d)
  trap 'rm -f "$tmp/memory-fabric-hook.cjs"; rmdir "$tmp"' EXIT
  helper="$tmp/memory-fabric-hook.cjs"
  curl -fsSL 'https://raw.githubusercontent.com/weaversoftio/WeaverAI-Memory-Fabric/v2.0.7/plugins/agent-memory/cursor/memory-fabric-hook.cjs' -o "$helper"
fi
digest=$(node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$helper")
[ "$digest" = 'c61580f7d1e798a67a2458dcb27380d118cf2b5ffe6a986119705d9acb1e9d39' ] || { echo 'Helper checksum mismatch' >&2; exit 1; }
if [ "$mode" = install ]; then
  case "$MF_URL" in
    http://localhost:*|http://127.0.0.1:*|http://localhost|http://127.0.0.1)
      if [ -z "$MF_KEY" ]; then read -r -s -p 'Memory key: ' MF_KEY; echo; fi ;;
    *)
      if [ -z "$MF_TOKEN" ]; then read -r -s -p 'WAIP token: ' MF_TOKEN; echo; fi ;;
  esac
fi
MF_URL="$MF_URL" MF_KEY="$MF_KEY" MF_AGENT="$MF_AGENT" MF_TOKEN="$MF_TOKEN" node --use-system-ca "$helper" "$mode" "$dir"
