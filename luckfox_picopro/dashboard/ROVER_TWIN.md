# Milestone 4 — the GRIT / NEUMA rover digital twin

## Evidence and geometry calibration

The repository has a detailed procedural product-sheet model in
`web/script.js`, function `buildChassisKit`. No tracked CAD, GLB, OBJ, STL,
photograph, or assembly-coordinate file was found. The native model ports
that geometry into metre-scale Godot scene nodes and adds the documented
electronics as explicitly illustrative envelopes. It is not a certified
mechanical CAD reconstruction or a camera image of the assembled rover.

Sources (repository root):
- `luckfox_picopro/dashboard/web/script.js`: product-sheet dimensions, motor
  and caster geometry, chassis placement and fasteners.
- `esp32s3/components/robot_common/include/robot_config.hpp`: TWO_WD,
  MG310, encoder counts, wheel diameter, software track width and battery.
- `esp32s3/components/zkbm1_motor/zkbm1_motor.cpp`: PCNT delta is already
  sign-corrected, cumulative counts and filtered wheel velocity exported.
- `luckfox_picopro/daemon/include/terrain_mapper.hpp` and
  `src/terrain_mapper.cpp`: sensor extrinsics, FOV, ray validity and attitude.
- Root README hardware overview: sensors, controllers, power and storage.
- `luckfox_picopro/ml_suite/telemetry_websocket_bridge.py` and
  `daemon/src/main.cpp`: actual JSON field definitions.

| Parameter | Value | Status |
|---|---:|---|
| Drive topology | 4W2D (2 MG310 driven wheels + 2 passive casters) | firmware |
| Acrylic plate | 144 × 106 × 3 mm | web product-sheet model |
| Plate extent relative to axle | X −28 to +116 mm | web model |
| Plate underside above floor | 37 mm | web model |
| Drive tire diameter / width | 48 / 19 mm | firmware / web |
| Drive wheel visual center spacing | 126 mm | web model (±63 mm) |
| Overall tire width | approximately 145 mm | web model |
| Kinematic track width | 145 mm | firmware + mapper (verify on assembled rover) |
| Passive caster diameter | 25.4 mm | web model |
| Caster pivots | X +94 mm, lateral ±24 mm | web model |
| Caster trail | 7 mm | web model |
| Encoder | 13 PPR × 20 × 4 = 1,040 counts/rev | firmware |
| Maximum drive speed | 0.80 m/s | firmware |
| ToF lens | X +80 mm, Z-up +115 mm, lateral 0 | mapper configuration |
| ToF tilt / FOV | 35° down / 45° × 45°, 8×8 zones | mapper |
| ToF measured range gate | 50–2,200 mm, status 5 or 9 | mapper |
| US-100 mount | representative location at front | illustrative |
| US-100 near-range gate | 25–450 mm | mapper |
| Electronics PCB/pack envelopes and mounting heights | representative | illustrative |

**Calibration discrepancies:** The web chassis visual track of 126 mm
differs from the firmware's 145 mm *center-to-center* calibration. The
visual dimensions are preserved, but estimated caster kinematics use the
firmware track width. Verify the real vehicle and update the two constants
independently. The web simulation uses an 85 mm X / 140 mm height ToF mount;
the live mapper uses 80 / 115 mm. The native model and measurement rays use
the latter together. Actual hardware extrinsics may require calibration.

The plate is tessellated at 1 mm to represent the through-holes and slots
rather than painting hole decals. The rounded tire profiles, treads, ten
rim spokes, encoder assemblies, motor cans and bracket, eight pillar
positions, passive caster pivots and forks are generated at native scale.
The actual component models are not manufacturer CAD. Board envelopes are
illustrative, including the ESP32-S3 N16R8, Luckfox Pico Pro RV1106, two INA226
boards, ICM-42688-P, MMC5983MA, ZK-BM1, 4S LiHV pack and US-100 module.
No RGB camera or physical LiDAR is added.

## Runtime behavior

- Model local axes: +X forward, +Y up, +Z right. Firmware +X forward, +Y
  left, +Z up converts to (X, Z, -Y); orientation is C * Rz(yaw) Ry(pitch)
  Rx(roll) * inverse(C), exactly matching the mapper rotation matrix.
- Pose is authoritative, not independently integrated. The twin remains
  hidden until valid pose data arrives in a new session. The demo is labelled
  synthetic and never records fake live telemetry.
- Signed PCNT differences drive left/right wheel angle using 1,040 counts
  per revolution. The first packet establishes a zero-angle baseline. Large
  jumps or long gaps rebase rather than producing a huge artificial spin.
  When only wheel speed is present, angle integrates v/r with r=24 mm.
  Encoder-driven and speed-driven angles are not integrated simultaneously.
- Passive casters swivel toward the predicted local travel vector and roll
  based on differential-drive kinematics; their angle is estimated, not
  measured. An unsupported four-driven-wheel report disables drive animation
  rather than pretending that the two-wheel model represents that topology.
- Wheel speeds and ranges expire after one second. Last pose is retained,
  so the model does not extrapolate motion from a stale packet.
- 64 ToF rays follow the identical 45°/8 step, 35° tilt and row/column order
  used by the mapper. Status 5 is green; status 9 amber; invalid range or
  overhang excluded. Rays are world-space snapshots using the latest received
  pose (no sensor/pose timestamps are forwarded by the legacy bridge).
  Current Luckfox combined JSON does **not** include the 64 distances or
  statuses; only a raw `esp32_tof` packet provides them. No rays are fabricated.
- The US-100 near-range line uses reported range and a representative module
  origin; it is indicative, not calibrated. Contact crosses project geometric
  wheel/caster centers onto known terrain; unknown cells remain gray. Red
  indicates global slip >= 0.5, not a measured per-wheel slip value.
- Trail: maximum 2,048 points, 2 cm sample spacing; a pose jump >1 m splits
  the trail rather than connecting a discontinuity.
- Orbit, following close view, virtual FPV inspection (not camera feed),
  top and rover close-up camera modes. Overlay buttons independently toggle
  trail, range rays and contact markers. Imported GLB/glTF uses metres,
  +X forward, +Y up and a ground-level axle origin. It replaces only visible
  geometry; it is a static external model, not automatically articulated.
  Kit model restores the native rig.

## Local replay

The Capture JSONL / Replay JSONL buttons record and replay dashboard-received
JSON only, not high-rate raw NPZ data and not rover commands. Capture uses
a local receive-relative clock. Replay disconnects the live inputs, clears
the map and twin, and applies the same packet ingestion path with recorded
relative timestamps; it is bounded to 128 events per frame. Local capture
is bounded to 32 MiB / 100,000 packets; the parser requires a versioned header,
monotonic nonnegative integer timestamps and recognized packet types.

Example:
```json
{"format":"neuma-telemetry-jsonl","version":1,"clock":"receive-relative-ms"}
{"ms":0,"packet":{"type":"esp32_pose","x":0,"y":0,"z":0,"yaw":0,"pitch":0,"roll":0}}
{"ms":100,"packet":{"type":"esp32_sys_diag","num_wheels":2,"pcnt":[100,100],"v_wheels":[0.2,0.2]}}
```

## Tests and static GLB export

```sh
godot --headless --path . --editor --import --quit
godot --headless --path . --script tests/rover_twin.gd
godot --headless --path . --script tests/smoke.gd -- --require-native
mkdir -p dist
godot --headless --path . --script tests/export_rover.gd -- "$(pwd)/dist/NEUMA-Rover.glb"
```

The GLB exporter expands tread instances for interchange, generates an
ordinary static model in metres, and parses the result to validate the GLB.
The native procedural model remains the runtime source of truth. The export
does not carry the runtime animation controller. Test the true physical
configuration and appearance on a graphical desktop; headless tests verify
geometry, transforms and behavior but do not establish pixel accuracy.
Hardware commands, motor watchdog and emergency-stop controls remain
disabled in the native dashboard. No firmware or daemon code is modified.
