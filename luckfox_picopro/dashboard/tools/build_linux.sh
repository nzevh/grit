#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
GODOT="${GODOT:-godot}"
mkdir -p dist/linux
"$GODOT" --headless --path . --editor --import --quit
"$GODOT" --headless --path . --script tests/smoke.gd
"$GODOT" --headless --path . --export-release Linux dist/linux/NEUMA.x86_64
chmod +x dist/linux/NEUMA.x86_64
tar -czf dist/NEUMA-Linux-x64.tar.gz -C dist/linux .
