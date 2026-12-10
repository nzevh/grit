# NEUMA Mission Control Desktop

Godot project root: `luckfox_picopro/dashboard`. This first migration milestone
is a native, monitoring-only digital twin, not yet a replacement for every
web-dashboard feature. The original HTML/JS/CSS and workers are unchanged under
`web/`.

## Quick start (development)

Use Godot 4.4.1 or newer in the 4.x series. Tested with Godot 4.7.2. Open
`project.godot` in the editor and press F6/F5 (F5 launches the main scene), or:

```sh
cd luckfox_picopro/dashboard
godot --headless --path . --editor --import --quit
godot --path .
```

The default renderer is OpenGL Compatibility for broad desktop support;
try Forward+ with the editor's renderer selector on supported GPUs.

The application opens in synthetic DEMO mode, displaying 6,400 classified
5 cm cells across 4 x 4 m. The data store supports a 20 x 20 m map (400 x 400).
Right-drag orbits, mouse wheel zooms, left-click inspects a measured cell.
Use the mode selector, 3D-details switch, camera buttons and CSV/PLY export.

## Live monitoring

- **UDP:** binds the existing Luckfox JSON telemetry port 9998 on the PC.
  Configure the daemon's laptop IP to match this PC. No command packets are sent.
  Stop the Python bridge before using UDP because it binds the same port.
- **Bridge:** connects to the existing `../ml_suite/telemetry_websocket_bridge.py`
  via `ws://127.0.0.1:8765`. The legacy bridge may reuse prior command state
  when any client connects. **Disable motor power / physically secure the
  rover and close other clients before testing this option.** This app does not
  transmit drive commands, recording commands, or clear-estop commands.
- **Disconnect:** stops reception; it does not provide a hardware emergency stop.
- DEMO and live streams never mix; connecting starts a clean map.
- Legacy 5-value cell packets are supported; optional variance, confidence and
  flags are accepted from extended packets if later provided. Missing uncertainty
  stays unknown, not zero. The current daemon has no snapshot/resync protocol,
  so dropped or historical deltas cannot be recovered by this client.

## Native C++ acceleration (optional)

The app works without the extension. With it, chunk corner-height calculation
uses C++20; GDScript still performs scene construction and GPU uploads.

Prerequisites: Python, SCons, Git and a C++20 compiler (GCC on Linux, MSVC
developer tools on Windows). The build scripts fetch pinned godot-cpp
`godot-4.4.1-stable`, build debug and release, then activate the manifest.

```sh
python3 -m pip install scons
./tools/build_native.sh
godot --headless --path . --editor --import --quit
godot --headless --path . --script tests/smoke.gd -- --require-native
```

On Windows open a Developer PowerShell, then run
`python -m pip install scons` and `./tools/build_native.ps1`.
The extension manifest is generated locally, and binaries are not committed.
For an unaccelerated export remove the generated manifest and reimport first.
Build a native extension for the target platform before exporting it.

## Portable exports

Install matching Godot export templates on the development machine (Editor >
Manage Export Templates). Then:
- Linux: `./tools/build_linux.sh`
- Windows: `./tools/build_windows.ps1`

The generated archives under `dist/` contain the executable, resource pack,
native library if built, and any runtime dependencies. No Godot/Python
installation is required on end-user machines; supported graphics drivers
and OS runtime libraries are still necessary.

For cross-exporting without a target extension, export from a clean checkout
using the GDScript fallback. Never distribute a manifest with a missing target
library.

## Tests

```sh
godot --headless --path . --editor --import --quit
godot --headless --path . --script tests/smoke.gd
g++ -std=c++20 -O2 -Inative/include native/test_grid.cpp -o /tmp/neuma-test
/tmp/neuma-test
```

The smoke test covers invalid data, grid bounds, class changes, dirty chunks,
shared edges, actual mesh instances, live message handling, UDP loopback, and
CSV/PLY exports. The PLY export is a Z-up measured cell-center point cloud,
not the old continuous surface PLY exporter. CSV contains measured cell values.
Decorative meshes are never exported as measurements.

## Organization

- `scenes/main.tscn`: native desktop scene.
- `scripts/main.gd`: interface, camera, rover, telemetry routing and exports.
- `scripts/terrain_grid.gd`: typed cell arrays and dirty tracking.
- `scripts/terrain_renderer.gd`: 1 m chunks, continuous terrain and MultiMesh.
- `scripts/terrain_assets.gd`: deterministic real triangle meshes for 5 classes.
- `scripts/bridge_client.gd`, `scripts/udp_monitor.gd`: receive-only telemetry.
- `native/`: C++ core, binding and build profile.
- `addons/neuma_native/`: optional extension manifest template.
- `tests/`, `tools/`: tests and reproducible build commands.

## Current limitations / next milestones

1. Port remaining diagnostic plots, NPU and experiments panels.
2. Improve rover geometry with the actual chassis GLB and wheel animation.
3. Add PBR texture assets, advanced LOD and native worker-thread mesh buffers.
4. Compare GPU frame times on the same hardware and telemetry replay as the web UI.
5. Restore PLY mesh import/export and model loading parity.
6. Port data recording (including NPZ) and the native command service only after
   packet, timeout, watchdog and emergency-stop simulation and hardware-in-loop
   tests. The existing web dashboard is still the control/recording interface.
7. Add firmware-level delta recovery and uncertainty fields as a separate change.

The realistic appearance is synthetic: sensor values determine the measured
height and classification, not the exact placement of grass or gravel.
