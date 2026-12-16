#!/usr/bin/env bash
# Prepares the scratch folder the demos in docs/DEMOS.md run in.
# Run from the repository root:  bash demo-kit/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f package.json ] && grep -q '"name": "nametag"' package.json || { echo "run this from the nametag repository" >&2; exit 1; }
[ -d node_modules ] || npm ci

# practice/ is git-ignored scratch space: demos wipe and rebuild parts of it.
mkdir -p practice
cp demo-kit/env.sh demo-kit/slow-server.mjs demo-kit/load.mjs practice/
cp demo-kit/apps/*.cjs practice/

# Signing keys (git-ignored). Reuses yours if they exist.
[ -f keys/signing.key ] || npm run release -- keygen --out keys

# The launcher executable the demos install. Self-update demos build a second one themselves.
[ -x dist/launcher/nametag ] || npm run build -- launcher --out-dir dist/launcher

echo
echo "Ready. In each terminal:  source practice/env.sh"
echo "Then follow docs/DEMOS.md. Run stopall to stop leftover servers and clients."
