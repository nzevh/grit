#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT HUP INT TERM
g++ -std=c++17 -Wall -Wextra -fsanitize=undefined -I esp32s3/main -I luckfox_picopro/daemon/include tests/test_safety_protocol.cpp -o "$work/safety"
"$work/safety"
python -m unittest discover -s tests -p 'test_*.py'
python -m py_compile luckfox_picopro/ml_suite/*.py
for f in luckfox_picopro/dashboard/web/*.js; do
    node --input-type=module --check < "$f"
done
node tests/test_terrain_worker.cjs
g++ -std=c++20 -Wall -Wextra -O2 -pthread -DENABLE_RKNPU2=0 -I luckfox_picopro/daemon/include luckfox_picopro/daemon/src/*.cpp -o "$work/daemon"
mkdir "$work/maps"
"$work/daemon" --self-test --out "$work/maps"
test -s "$work/maps/neuma_map_raw.ply"
test -s "$work/maps/neuma_map_raw.csv"
