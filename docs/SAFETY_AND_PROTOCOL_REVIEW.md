# NEUMA safety and protocol review — draft, not deployment approval

## Confirmed requirements
4W2D: two MG310 driven wheels and two passive wheels. Verified defaults: 48 mm
diameter, 145 mm driven track, 13 motor pulses/rev, 20:1 reduction, 1040
quadrature counts/rev, 115 mm ToF height, 35 degree down tilt. No real terrain
dataset or assembled chassis yet. Retain browser dashboard. Geometry changes
are source edits followed by coordinated rebuild/reflash, not live mutation.

## Safety behavior
* Boot and command loss disarm. STOP disarms; PAUSE zeros targets. No command
  can clear the physical E-stop. A subsequent deliberate physical button
  press (at least 50 ms after a stable release, then stable release) resets
  the software latch only; an explicit arm at zero speed must follow.
* Bench no-motors flag is intentionally still true. Do not enable drive
  until the chassis, wiring, battery, independent physical cutoff and
  encoder polarity have been validated. GPIO sampling and software PWM
  coasting are not an independent emergency power isolation circuit.
* The latch is volatile across a controller reboot; boot is disarmed but a
  momentary button alone cannot enforce persistent physical isolation.
  Hardware cutoff with manual reset is necessary before operation.
* 13-byte command layout unchanged; last byte 0xA1 is a one-shot arm
  request, only accepted when state=2 and both targets zero. Old 0x5A
  cannot reset a physical latch. After arm, explicitly select RUN.
  A lost arm packet fails closed. Legacy commands cannot arm.
* Bridge controls one active browser lease, 250 ms; firmware timeout
  300 ms. Default WebSocket listener loopback only; NEUMA_WS_HOST can
  override for isolated test networks. No cryptographic authentication,
  sequence/replay protection or safety certification yet. Do not expose
  to untrusted networks. The AP credential in the historic repository is
  not a secret; rotate and provision unique credentials before deployment.
* The dashboard shows reported run state independently from requested
  controls; the reported state is not proof of actual motor power.

## Source geometry
Edit wheel diameter/track/encoder constants in
`esp32s3/components/robot_common/include/robot_config.hpp`.
Source values replace legacy persisted diameter/track at startup.
Keep `MapperConfig` in daemon/include/terrain_mapper.hpp, dashboard TRACK_WIDTH_M,
TOF_MOUNT_Z and TOF_TILT, and Python TRACK_B_M/TRACK_WIDTH_M aligned.
The unverified ToF forward offset (80 vs 85 mm) remains unchanged pending measurement.

## Fixed in this branch
- Boot gating, single control-task ownership of drive, stale command and
  battery telemetry inhibition, calibration readiness, queue/task creation
  checking, average-IMU telemetry synchronization.
- UDP 1544-byte WINDOW payload now fits 1551-byte datagram; validate
  command shape/speed, check bind and send result.
- UART COBS truncated frame bounds and oversized frame discard; actual
  successful transmit counts, window timestamp association for RTT.
- Linux mock build, partial writes, synchronized map stat reads, failed
  UART open/export status, no forced return-to-start on arbitrary shutdown.
- Default local-only bridge, command validation, recorder path validation,
  timed stop before saving, six-channel logger, trainer uses real gyro
  instead of inventing a steering channel; skip tagged synthetic runs.
- Browser explicit arm request and STOP on focus loss/reconnect;
  no simulation stepping while connected to a bridge without telemetry.

## Follow-up fixes
- ICM42688, INA226, MMC5983MA and US100 initialization failures now propagate; IMU interrupt timestamp is read atomically, raw batches/DSP reset on detected gaps, and source geometry ranges are checked at compile time.
- Mapper validates finite and monotonic poses/class results; class evidence is fused once at its timestamp, not repeatedly every pose; correction preserves live history/drift. Coalesce pending map deltas and count overflows; send actual variance, confidence and flags as appended fields (old consumers can still read the first five).
- Terrain worker uses 32-bit indices and no longer subtracts 8 mm from exported mesh height. PLY worker uses a pinned CDN ESM URL to avoid a bare module specifier (browser/network verification pending).
- RKNN converter rejects absent calibration files/empty list and checks accuracy-analysis result. Exact input scale/zero point still require target metadata.

## Remaining review / next changes requiring measured data or design decisions
| Area | Refinement and acceptance criteria |
|---|---|
| Physical safety | Independent motor-power isolation; measure stop latency, test held/bouncing button, brownout, power cycle, watchdog, network loss and rearm with wheels lifted. No software-only emergency-stop certification. |
| Command security | Agree provisioned per-device authentication, monotonic sequence/nonce, explicit controller ownership, acknowledgement/status and replay rejection. Current UDP protocol cannot prove sender identity. |
| ESP32 drivers | Target build with pinned ESP-IDF; verify PCNT rollover, PWM reversal behavior, I2C sensor dropout, SPI ToF initialization, IMU FIFO timing and 2 kHz gap handling. Check real IMU motion during gyro calibration; measure task jitter and power. |
| Mapping | Validate timestamp alignment on hardware; bounded history and full snapshot recovery remain. Dirty-cell coalescing implemented, packet loss still possible. Current dashboard crops center 10m of daemon 20m grid; agree memory budget before expansion. Export raw vs corrected separately; loop closure requires measured endpoint or independent landmark, never assumed on shutdown. |
| Dashboard | Separate synthetic evaluation/FFT/CPU data from real metrics; explicit stale/unknown display, UI integration tests, browser verify PLY import, offline dependency bundling, complete map flags/obstacle rendering and full-grid display. |
| Training | Collect real disjoint runs and held-out locations; reject gap-crossing windows and reset filter across gaps; audit group splits and preprocessing on actual data. No accuracy claims until real dataset. |
| RKNN | Runtime now checks input quantization metadata; converter must export actual scale/zero point from supported target API and regenerate firmware calibration. Validate exact tensor layout/stride, target inference, output and latency on Pico Pro; mock is not evidence of NPU accuracy. |
| Build/deploy | Add CI for native build, ESP-IDF build, protocol fixtures and dashboard tests; test start script, packaging, storage and safe updates on device. |

## Host checks
```sh
g++ -std=c++17 -I esp32s3/main -I luckfox_picopro/daemon/include tests/test_safety_protocol.cpp -o /tmp/neuma-test
/tmp/neuma-test
python tests/test_bridge.py
python -m py_compile luckfox_picopro/ml_suite/*.py
node --input-type=module --check < luckfox_picopro/dashboard/web/script.js
g++ -std=c++20 -O2 -pthread -DENABLE_RKNPU2=0 -I luckfox_picopro/daemon/include luckfox_picopro/daemon/src/*.cpp -o /tmp/neuma_daemon
mkdir -p /tmp/neuma-smoke
/tmp/neuma_daemon --self-test --out /tmp/neuma-smoke
```

## Third pass: confirmed telemetry, data integrity and regression coverage

* STOP has a separate sticky cross-core flag so a later packet cannot replace
  a pending stop in the one-entry command queue. CPU-load status uses 255
  (unavailable) instead of an invented percentage.
* The browser bridge accepts a new arm request only with direct ESP32 diagnostics
  no more than 500 ms old. It holds RUN until a fresh reported PAUSED state
  follows successful arm-packet transmission. Device clock reversal, reported
  STOP, timeout, lease loss and socket errors remove authorization. This is a
  non-cryptographic reported-state check, not a nonce-bound acknowledgment.
* Standalone UDP logger also waits for reported PAUSED before sending RUN and
  stops on missing diagnostics, reboot indications or subsequent disarm. Neither
  logger nor bridge automatically rearms. Do not run both against the same rover.
* Dashboard prevents RUN before confirmation, clears held controls on stop,
  distinguishes disconnected hardware from the twin and does not append demo
  samples to a live map. To connect after a demo, first clear the demo map or
  export then clear it. Reload to return to the twin after a hardware session.
  FFT, exact tensor, per-thread CPU, UART hex, and filter history plots are
  unavailable unless actually streamed; experimental results remain blank
  until measured. The current map viewport and transport protocol are retained.
* Luckfox reports freshness of pose and NPU output separately, and missing
  system-health measurements are null. Direct ESP32 diagnostics take precedence.
* Recorder validates length, refuses replacement of an active recording,
  detaches before background save and uses a unique filename plus atomic replace.
  Both offline pipelines reset the filter at timestamp discontinuities; training
  skips raw files without measured speed/current/gyro/timestamp context.
* New host tests cover arm acknowledgment, clock reversal, stale diagnostics,
  sample gaps and filter reset. These are not hardware-in-the-loop tests.
