#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../native"
if [ ! -d godot-cpp/.git ]; then
  git clone --depth 1 --branch godot-4.4.1-stable https://github.com/godotengine/godot-cpp.git godot-cpp
fi
for target in template_debug template_release; do
  python3 -m SCons build_profile="$(pwd)/build_profile.json" platform=linux target="$target" arch=x86_64 -j "${JOBS:-4}"
done
cp ../addons/neuma_native/neuma.gdextension.template ../addons/neuma_native/neuma.gdextension
