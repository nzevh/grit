# NEUMA v2 migration and mission architecture

This branch changes both the command protocol and the map storage format. Do not
mix old firmware/bridge/dashboard versions. No physical motor tests or model
training have been performed on this branch.

## Motion authentication and reboot reset

The ESP32 accepts only authenticated v2 commands. Supply a private randomly
generated 32-byte key on the firmware build host and bridge host. Generate it
once, store it outside this repository, and transfer it securely:

```sh
umask 077
openssl rand -hex 32 > "$HOME/.neuma-command-key"
export NEUMA_COMMAND_KEY_HEX="$(cat "$HOME/.neuma-command-key")"
```

Reconfigure and build ESP-IDF with that environment variable set; reconfigure
again if rotating the key. The firmware image contains the key, so protect build
artifacts and the ESP32 flash. Never commit the key or share it with the browser.
Without a valid key, remote commands fail closed. The Wi-Fi AP password is
separate; change the checked-in development password locally before deployment.

Start the Python WebSocket bridge with the same key. Default bind is loopback;
serve the dashboard on http://localhost:8080 or http://127.0.0.1:8080. Set
NEUMA_WS_ORIGINS to a comma-separated explicit origin allowlist if using a
different origin. For remote browser access, set a separate strong NEUMA_WS_TOKEN,
require WSS using a TLS reverse proxy, and restrict access to trusted clients.
Enter this browser token in the dashboard connection modal. Never expose raw
unencrypted WebSockets to untrusted networks. NEUMA_ESP32_IP and NEUMA_LUCKFOX_IP
configure source IP filtering in the bridge.

Wire format (little-endian, HMAC-SHA256 over all preceding bytes):

| Packet | Bytes | Fields |
|---|---:|---|
| ESP32 signed challenge (UDP telemetry type 0x08) | 62 | NCH2 (4), random boot nonce (16), ESP timestamp (8), actual run state (1), physical latch (1), HMAC (32) |
| Laptop command | 81 | NMC2 (4), boot nonce (16), echoed ESP timestamp (8), monotonic sequence (8), original 13-byte command payload, HMAC (32) |

Existing sensor data packets retain CRC16 and their wire layout. The UART COBS
link retains CRC16, adds loss diagnostics, and is not cryptographically
authenticated. Signed command challenges, not unsigned sensor diagnostics,
authorize the dashboard's motion state. HMAC does not encrypt telemetry.

Every boot starts physically latched. After stable release, deliberately press
and hold the physical momentary button at least 50 ms, then release; the reset
does not arm. Request arm in the dashboard at zero speed, wait for signed
confirmation, then explicitly Run. A link loss, a fault or STOP disarms. Hardware
motor inhibition stays enabled in bench firmware. A GPIO switch and software are
not a safety-rated power-interruption circuit; implement independent motor power
isolation before powered operation. No remote command resets the physical latch.

## Disk-backed mapping

Each daemon invocation creates a unique neuma_mission_* directory in the selected
map storage directory. The 5 cm grid remains unchanged in resolution. Coordinates
are signed and unbounded by the former 20 m square (numeric guard +/-100 km);
32x32-cell tiles span 1.6 m per side. Up to 32 tiles per layer reside in RAM;
metadata grows with tile count rather than grid area. Dirty tiles are replaced
atomically; per-mission pose, ToF and classification journals support bounded
memory replay. They are native binary recovery artifacts (not cross-version
portable). A reboot creates a new pose frame; the daemon stops the mission on a
detected ESP32 clock reset rather than merging frames.

The daemon flushes tiles/journals every five seconds and closes the mission when
available disk space becomes low. Use microSD, not SPI NAND, for long missions.
There is no automatic restart/resume of prior missions or guaranteed power-loss
durability; unsynced data can be lost. Storage writes are synchronous and real
sensor throughput on RV1106 must be measured. Full exports on orderly shutdown
are streamed CSV and colored PLY **point clouds** (mesh faces are intentionally
omitted to avoid whole-map mesh allocation). Each file replacement is atomic,
not a transaction spanning both files. Full exports require additional space.
The local web 3D view remains a 10 m square; its overview shows received tiles,
and PLY import auto-fits the full exported mission. Live deltas are best effort,
not a reliable whole-map download.

## Experimental localization (off by default)

- ESP32: kEnableExperimentalEkf=false. A planar x/y/yaw/gyro bias EKF uses wheel
  speed and gyro propagation, slip-gated differential-wheel yaw updates and a
  Joseph-form covariance update. Process/measurement covariance values are
  provisional and require calibration; it does not provide absolute positioning.
- Luckfox: --experimental-loop-closure runs a bounded ToF range-feature revisit
  candidate detector. It filters candidates by odometry proximity, heading,
  travel separation and descriptor similarity. It logs candidates only, never
  automatically modifies the map. Flat/repetitive surfaces can be ambiguous.
- An explicit known endpoint correction can rebuild a separate corrected map
  from the journals; arbitrary shutdown is not evidence of loop closure.

## Model training and hardware calibration

Use individually labelled independent runs at locA and separate locB runs;
the trainer checks split integrity, exports run IDs and per-class support, and
filters discontinuous startup windows. Converter requires >=200 real normalized
training-only calibration tensors. Do not deploy the provisional INT8 scale:
query the Luckfox native RKNN input scale/zero point (printed on mismatch),
update the generated model_calib_constants.hpp in BOTH builds, rebuild and
reflash. There is no trained model accuracy claim without real measured data.

Motor gains and EMA coefficients are adjustable in robot_config.hpp. Keep
existing gains until the assembled rover is measured. Validate encoder signs,
gear ratio, actual wheel diameter/track, sensor mounting offsets, stationary gyro
bias and pitch/roll convention; then tune PI gains and noise covariances using
recorded straight, turning and inclined segments. Adaptive motor tuning and
automatic loop optimization should remain disabled until these data exist.

## Sensor observatory

The dashboard's Sensors workspace retains the original plots and adds separate
instrument cards, per-channel histories, a 64-zone distance/status inspector and
a CSV snapshot export. Additive UDP type 0x09 (`<QBBBB8f4I`, 60 bytes) provides
sensor enable/valid flags, individual signed INA226 current and bus voltage, and
sample ages for the IMU, magnetometer and ultrasonic readings. It does not modify
the authenticated command protocol or the existing SYS_DIAG payload. ToF frames
are forwarded to the monitoring UDP endpoint in both operating modes, including
while paused. Live accelerometer and gyro traces use diagnostic averages; the
bridge computes a real 256-sample FFT from contiguous raw 2 kHz batches during
Mode 1 RUN. No raw FFT is fabricated in live mapping mode. Disabled or stale
channels are indicated rather than presented as measured zero values.
