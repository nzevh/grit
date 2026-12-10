# NEUMA Mission Control Desktop

Godot project root: `luckfox_picopro/dashboard`. Milestone 2 brings the original web dashboard
layout into the native, monitoring-only digital twin. It is not yet a
replacement for hardware command and recording features. The original HTML/JS/CSS and workers are unchanged under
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
Use the six render modes, surface/voxel toggle, High/Medium/Low quality,
camera buttons, and CSV/PLY export. Keys 1–4 switch workspaces; L/R/B
toggle the map panels; Space pauses the synthetic demo.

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
uses C++20 on a background worker; GDScript performs scene construction
and GPU uploads on the main thread. The fallback builds up to four dirty chunks
per frame. High-detail meshes switch to simplified variants with distance;
low quality hides procedural detail while preserving measured terrain.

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
CSV/PLY exports. The UI PLY export is a binary little-endian Z-up continuous surface, two
triangles per observed cell with shared corners. The point-cloud export remains
available through export_map. PLY import reads ASCII/little-endian vertices
and bins them into 5 cm unknown-class cells (it does not preserve imported faces).
CSV contains measured cell values.
Decorative meshes are never exported as measurements.

## Organization

- `scenes/main.tscn`: native desktop scene.
- `scripts/main.gd`: camera, rover, telemetry routing and exports.
- `scripts/dashboard_ui.gd`: original web layout, native controls and telemetry.
- `scripts/dashboard_plot.gd`: native diagnostic plot widgets.
- `scripts/terrain_pbr.gdshader`: procedural class-dependent roughness and grain.
- `scripts/terrain_grid.gd`: typed cell arrays and dirty tracking.
- `scripts/terrain_renderer.gd`: 1 m chunks, continuous terrain and MultiMesh.
- `scripts/terrain_assets.gd`: deterministic real triangle meshes for 5 classes.
- `scripts/bridge_client.gd`, `scripts/udp_monitor.gd`: receive-only telemetry.
- `native/`: C++ core, binding and build profile.
- `addons/neuma_native/`: optional extension manifest template.
- `tests/`, `tools/`: tests and reproducible build commands.

## Milestone 2: web UI parity and terrain

The four workspaces, KPI strip, map sidebars, rendering controls, bottom dock,
dark palette and original diagnostic card headings follow the original web UI.
IBM Plex Sans/Mono are used when installed, with local font fallbacks. The
native controls are not pixel-verified against the browser yet.

Live charts are based on received packets (not fabricated 2 kHz samples).
FFT and input tensor are not available through the existing telemetry protocol;
experiment plots remain empty until validated datasets are supplied. The
experiment protocol and targets mirror the web table, not measured results.
Web control widgets are present but disabled for hardware; Run/Pause/Stop
affect the synthetic demo only. E-STOP is disabled, not a safety interlock.

Each known-class tile has a deterministic instanced real 3D mesh. High detail
uses denser grass and faceted stones, and tile/lifted surfaces have raised
edges. The realistic shader adds class-specific procedural grain, roughness
and tile grout to the continuous height field. The material appearance is
synthetic: sensors determine height and classification, not individual grass
or stone locations. Detail is reduced or culled with distance.

## Remaining milestones

- Verify pixel/layout parity and GPU performance on a real Windows/Linux display;
  bundle licensed fonts and add full chart axes and plot parity.
- Load real rover chassis GLB/glTF (runtime loader now present), animate wheels,
  and support OBJ/STL. PLY import currently reconstructs vertices as a grid,
  not arbitrary imported triangle topology.
- Move complete chunk mesh buffer generation to C++ and benchmark with
  hardware telemetry replay; currently only corner calculation runs natively.
- Port NPZ recording and command service after watchdog, timeout, emergency-stop,
  and hardware-in-loop validation. The web dashboard remains the control interface.
- Add firmware-level delta recovery and uncertainty fields.
