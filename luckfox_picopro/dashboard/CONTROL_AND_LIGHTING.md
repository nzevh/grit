# Milestone 5 — guarded controls and environment presentation

## Rendering
The existing 5 × 5 cm mapped cells, C++ chunk mesh and per-class MultiMesh
instances remain authoritative. No synthetic environmental objects are added
to the measured grid. Lighting controls in Map include Daylight, Overcast,
Studio and Night; these are visualization presets, not local weather
or measured illumination. A separate toggle shows the neutral 20 m survey
boundary outside the grid.

The runtime generates six tile/asphalt/gravel/grass/lifted/unknown material
layers (128 × 128 albedo, normal and roughness images with mipmaps). Cellular
noise adds grain and pebble structure, with deterministic seed values,
world-space macro variation and subtle material micro-occlusion. Existing
per-cell meshes provide larger geometry. The procedural sky, diffuse ambient
lighting, directional cascaded shadows and material roughness improve shading
without third-party downloaded assets or network dependency. The default GL
Compatibility renderer remains; Forward+ additionally enables SSAO when
selected. Render appearance and frame rate require a GPU/display check.

## Dry-run commissioning
Run from the dashboard source directory with Python 3 and websockets installed:

    python tools/guarded_bridge.py

This starts only a WebSocket service at ws://127.0.0.1:8766. It does not
import the hardware bridge, bind robot UDP sockets or write NPZ files.
Launch Godot, choose Connect, connect to that address, then Arm. In the
Map dock, choose Mode 1 or Mode 2, Run, and hold Space + WASD. A dry run
exercises the control protocol; it does not animate a physical or virtual
vehicle in response, produce a simulated dataset or generate fake map data.
Release Space, use Pause or Disarm, switch pages, hide the dock, close
the connection or lose window focus to remove the drive request.
Soft Stop disarms and latches the service; restart it to clear that local
latch. This is not the hardware emergency stop.

## Native control and transport
Only a local endpoint with guard_hello protocol 1 exposes control messages.
Legacy WebSocket and passive UDP connections remain monitor-only. The
guarded bridge owns the lease, not the UI. One client can arm at a time;
commands include an opaque token and increasing sequence. Targets must
be finite signed speeds no greater than 0.30 m/s in magnitude. Held
deadman and Run are needed for nonzero targets; a new arm must see the
deadman released before accepting a hold. Lease expiry (200 ms), a
disconnect, invalid owner sequence or stale hardware diagnostic (1.5 s)
disarms. The 20 Hz heartbeat uses the firmware's existing 13-byte
little-endian <BBBffBB packet: magic 0xA5, run state, surface,
left/right speed, mode command and clear flag. The clear flag is always
zero. A mode request is permitted only paused and requires matching
diagnostics before the guard permits running. Local soft stop is latched;
physical E-stop reset is deliberately not provided.

The loopback service rejects browser Origin headers; this is not
authentication against malicious local processes. Do not expose it via
proxies or port forwarding.

## Mode 1 and Mode 2
With actual telemetry, the recorder uses the original ml_suite
SteeringAwareRecorder and 2 kHz IMU packet layout. Mode 1 must be confirmed
and paused before starting; choose one of five surfaces, locA/locB and
10/30/60/120 seconds. Run + deadman permits appending samples. Saving,
lease loss, expiry or exiting Mode 1 disarms and schedules compressed
NPZ save; empty recordings are discarded. Filename, sample count and
steering data come from the original recorder. target_speed_m_s is
the commissioning target cap, not measured wheel speed. The arrays contain
commanded and measured wheel velocities separately. NPZ storage remains
under ml_suite/dataset_npz. Mode 2 uses existing Luckfox cell deltas and
pose; no firmware, mapper or data schema changed.

Hardware integration requires the original repository, numpy and
websockets on the bridge host. The standalone exported dashboard can
still run demo/replay offline without Python or Godot installed, but
actual control and NPZ recording require this separate host service.
Hardware mode is explicitly opt-in and requires both literal IPv4
addresses. Do not run the legacy bridge simultaneously. Hardware
operation has not been tested; bench verification with motors physically
isolated and independent physical E-stop is required before enabling
motion. Software timing is not real-time or safety-certified.

## Tests
    python -m unittest discover -s tools -p test_control_guard.py -v
    godot --headless --path . --script tests/smoke.gd -- --require-native
    godot --headless --path . --script tests/mesh_pipeline.gd
    godot --headless --path . --script tests/rover_twin.gd

For the Godot handshake/lighting test, start the dry-run bridge separately:

    python tools/guarded_bridge.py --port 18766
    godot --headless --path . --script tests/lighting_control.gd

Tests cover the state machine, dry-run socket handshake, expiry and
focus-loss disarming, lighting resource creation and PBR texture dimensions.
No physical hardware commands are transmitted by these tests.
