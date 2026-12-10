#!/usr/bin/env python3
"""
Project NEUMA — Dual-Board WebSocket Bridge & Steering-Aware Mode 1 .NPZ Recorder.
  - Listens on ESP32-S3 Wi-Fi UDP :9999 (POSE, TOF, SYS_DIAG 196B, IMU_RAW 412B)
  - Listens on Luckfox Pico Pro RNDIS UDP :9998 (10 Hz JSON + 5 cm voxel deltas)
  - Serves WebSocket on ws://0.0.0.0:8765 (Laptop & Phone Browser Mission Control)
  - Drives ESP32-S3 at a steady 20 Hz (< 300 ms command watchdog) and saves .npz runs
"""

import asyncio
import datetime
import json
import hashlib
import hmac
import math
import re
import os
import socket
import struct
import time
import uuid
from pathlib import Path

import numpy as np
import websockets
from websockets.exceptions import ConnectionClosed

ESP32_IP     = os.environ.get("NEUMA_ESP32_IP", "192.168.4.1")
LUCKFOX_IP   = os.environ.get("NEUMA_LUCKFOX_IP", "172.32.0.93")
ESP32_PORT   = 9999
LUCKFOX_PORT = 9998
WS_HOST      = os.environ.get("NEUMA_WS_HOST", "127.0.0.1")
WS_PORT      = 8765
WS_TOKEN = os.environ.get("NEUMA_WS_TOKEN", "")
WS_ORIGINS = os.environ.get("NEUMA_WS_ORIGINS", "http://localhost:8080,http://127.0.0.1:8080").split(",")
KEY_HEX = os.environ.get("NEUMA_COMMAND_KEY_HEX", "")
COMMAND_KEY = bytes.fromhex(KEY_HEX) if re.fullmatch(r"[0-9a-fA-F]{64}", KEY_HEX) else b""
TRACK_B_M    = 0.145
DATASET_ROOT = Path(__file__).resolve().parent / "dataset_npz"

# Wire message IDs (synchronized with protocol_defs.hpp & luckfox_link.hpp)
MSG_POSE     = 0x02  # 40 B
MSG_TOF      = 0x03  # 203 B
MSG_SYS_DIAG = 0x06  # 196 B (2WD/4WD ZK-BM1 + 4x R002 INA226)
MSG_CMD_CHALLENGE = 0x08
MSG_SENSOR_DETAIL = 0x09
MSG_IMU_RAW  = 0x07  # 412 B (32 x int16 triaxial accel + gyro @ 2 kHz)

ACCEL_SCALE_G     = 16.0 / 32768.0
GYRO_SCALE_RAD_S  = (2000.0 / 32768.0) * (np.pi / 180.0)

STRUCT_POSE     = struct.Struct("<Q8f")
STRUCT_TOF      = struct.Struct("<Q64H64BHb")
STRUCT_SYS_DIAG = struct.Struct("<QBBBBf4fff4i4fff4f3f3fff3f4fHbB9I")
STRUCT_SENSOR_DETAIL = struct.Struct("<QBBBB8f4I")
assert STRUCT_SENSOR_DETAIL.size == 60
STRUCT_IMU_HDR  = struct.Struct("<QHBBffff")   # 28 B header + 32*12 B = 412 B
STRUCT_IMU_SMP  = struct.Struct("<6h")

assert STRUCT_POSE.size     == 40
assert STRUCT_TOF.size      == 203
assert STRUCT_SYS_DIAG.size == 196
assert STRUCT_IMU_HDR.size + 32 * STRUCT_IMU_SMP.size == 412


def crc16_ccitt(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= (b << 8)
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
    return crc


class SteeringAwareRecorder:
    """Buffers 2 kHz Mode 1 IMU_RAW + steering commands and exports anti-leakage .npz runs."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.active        = False
        self.paused        = False
        self.surface       = "tile"
        self.surface_id    = 0
        self.location      = "locA"
        self.target_speed  = 0.35
        self.duration_s    = 120
        self.t_start       = 0.0
        self.steer_samples = 0

        self.ts_us         = []
        self.ax_g          = []
        self.ay_g          = []
        self.az_g          = []
        self.gx_rad_s      = []
        self.gy_rad_s      = []
        self.gz_rad_s      = []
        self.v_left        = []
        self.v_right       = []
        self.current_ema   = []
        self.batt_v        = []
        self.cmd_v_left    = []
        self.cmd_v_right   = []
        self.cmd_omega     = []
        self.is_turning    = []

    def start(self, surface: str, surface_id: int, location: str, target_speed: float, duration_s: int):
        if not all(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", part) for part in (surface, location)):
            raise ValueError("Invalid recording path component")
        if not 0 <= surface_id < 5 or not math.isfinite(target_speed) or not 0 <= target_speed <= 0.8 or not 0 <= duration_s <= 3600:
            raise ValueError("Invalid recording parameters")
        if self.active:
            raise ValueError("Recording already active; save it first")
        self.reset()
        self.active       = True
        self.surface      = surface
        self.surface_id   = surface_id
        self.location     = location
        self.target_speed = float(target_speed)
        # A manual session still has a one-hour resource ceiling.
        self.duration_s   = int(duration_s) or 3600
        self.t_start      = time.monotonic()

    def append_imu_batch(self, payload: bytes, cmd_vl: float, cmd_vr: float, run_state: int):
        # Only record when actively running (run_state == 1) and not paused
        if not self.active or self.paused or run_state != 1:
            return
        if len(payload) != STRUCT_IMU_HDR.size + 32 * STRUCT_IMU_SMP.size:
            return
        ts0, dt_us, count, _surf_id, vl, vr, cur_ema, batt = STRUCT_IMU_HDR.unpack_from(payload, 0)
        if not 1 <= count <= 32 or dt_us != 500 or _surf_id != self.surface_id or not all(map(math.isfinite, (vl, vr, cur_ema, batt))):
            return
        if self.ts_us and ts0 <= self.ts_us[-1]:
            return
        cmd_w = (cmd_vr - cmd_vl) / TRACK_B_M

        offset = STRUCT_IMU_HDR.size
        for i in range(count):
            ax_i, ay_i, az_i, gx_i, gy_i, gz_i = STRUCT_IMU_SMP.unpack_from(payload, offset)
            offset += STRUCT_IMU_SMP.size

            gz = gz_i * GYRO_SCALE_RAD_S
            turning = 1 if (abs(gz) > 0.25 or abs(cmd_vr - cmd_vl) > 0.04) else 0
            self.steer_samples += turning

            self.ts_us.append(ts0 + i * dt_us)
            self.ax_g.append(ax_i * ACCEL_SCALE_G)
            self.ay_g.append(ay_i * ACCEL_SCALE_G)
            self.az_g.append(az_i * ACCEL_SCALE_G)
            self.gx_rad_s.append(gx_i * GYRO_SCALE_RAD_S)
            self.gy_rad_s.append(gy_i * GYRO_SCALE_RAD_S)
            self.gz_rad_s.append(gz)
            self.v_left.append(vl)
            self.v_right.append(vr)
            self.current_ema.append(cur_ema)
            self.batt_v.append(batt)
            self.cmd_v_left.append(cmd_vl)
            self.cmd_v_right.append(cmd_vr)
            self.cmd_omega.append(cmd_w)
            self.is_turning.append(turning)

    def status_dict(self) -> dict:
        n = len(self.ts_us)
        return {
            "type": "rec_status",
            "recording": self.active,
            "raw_samples": n,
            "steer_pct": round(100.0 * self.steer_samples / n, 1) if n > 0 else 0.0,
            "elapsed_s": round(time.monotonic() - self.t_start, 1) if self.active else 0.0,
        }

    def stop_and_save(self) -> dict:
        n = len(self.ts_us)
        steer_pct = round(100.0 * self.steer_samples / n, 1) if n > 0 else 0.0
        self.active = False

        stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_%f") + "_" + uuid.uuid4().hex[:8]
        spd_tag = f"{self.target_speed:.2f}".replace(".", "")
        out_dir = DATASET_ROOT / self.location / self.surface
        out_dir.mkdir(parents=True, exist_ok=True)
        fname = f"{self.surface}_{self.location}_v{spd_tag}_{stamp}.npz"
        fpath = out_dir / fname

        temp_path = fpath.with_suffix(".tmp.npz")
        np.savez_compressed(
            temp_path,
            surface=np.array(self.surface),
            surface_id=np.int32(self.surface_id),
            location=np.array(self.location),
            run_id=np.array(fname.replace(".npz", "")),
            target_speed_m_s=np.float32(self.target_speed),
            sample_rate_hz=np.int32(2000),
            timestamp_us=np.asarray(self.ts_us, dtype=np.uint64),
            ax_g=np.asarray(self.ax_g, dtype=np.float32),
            ay_g=np.asarray(self.ay_g, dtype=np.float32),
            az_g=np.asarray(self.az_g, dtype=np.float32),
            gx_rad_s=np.asarray(self.gx_rad_s, dtype=np.float32),
            gy_rad_s=np.asarray(self.gy_rad_s, dtype=np.float32),
            gz_rad_s=np.asarray(self.gz_rad_s, dtype=np.float32),
            v_left_m_s=np.asarray(self.v_left, dtype=np.float32),
            v_right_m_s=np.asarray(self.v_right, dtype=np.float32),
            current_ema_a=np.asarray(self.current_ema, dtype=np.float32),
            batt_volts=np.asarray(self.batt_v, dtype=np.float32),
            cmd_v_left_m_s=np.asarray(self.cmd_v_left, dtype=np.float32),
            cmd_v_right_m_s=np.asarray(self.cmd_v_right, dtype=np.float32),
            cmd_omega_rad_s=np.asarray(self.cmd_omega, dtype=np.float32),
            is_turning=np.asarray(self.is_turning, dtype=np.uint8),
        )
        os.replace(temp_path, fpath)
        print(f"[REC] Saved {fpath} ({n} samples @ 2 kHz, {steer_pct}% steering)")
        return {"type": "rec_saved", "filename": str(fpath.relative_to(DATASET_ROOT)), "raw_samples": n, "steer_pct": steer_pct}


CLIENTS = set()
RECORDER = SteeringAwareRecorder()
CMD_STATE = {
    "logging_state": 0,   # Disarmed
    "surface_id": 0,
    "v_left": 0.0,
    "v_right": 0.0,
    "mode_cmd": 0xFF,
    "clear_estop": 0,
}

COMMAND_OWNER = None
LAST_COMMAND = 0.0
ARM_REQUESTED = False
ARM_CONFIRMED = False
ARM_SENT = False
ARM_REQUEST_TIME = 0.0
LAST_DIAG = 0.0
LAST_DIAG_TS = None
REPORTED_RUN_STATE = 0
DIAG_TIMEOUT_SECONDS = 0.5
COMMAND_LEASE_SECONDS = 0.25
esp_sock = lf_sock = None
BOOT_NONCE = None
CHALLENGE_TS = 0
CHALLENGE_RX_TIME = 0.0
PHYSICAL_LATCHED = True
COMMAND_SEQ = 0
ARM_SENT_TS = 0

def authenticated_send(st, surf, vl, vr, mode, action):
    global COMMAND_SEQ, ARM_SENT_TS
    if not COMMAND_KEY or BOOT_NONCE is None or time.monotonic() - CHALLENGE_RX_TIME > 0.25:
        return False
    COMMAND_SEQ = max(COMMAND_SEQ + 1, CHALLENGE_TS * 1024)
    body = struct.pack("<4s16sQQBBBffBB", b"NMC2", BOOT_NONCE, CHALLENGE_TS, COMMAND_SEQ,
                       0xA5, st, surf, vl, vr, mode, action)
    esp_sock.sendto(body + hmac.digest(COMMAND_KEY, body, "sha256"), (ESP32_IP, ESP32_PORT))
    if action == 0xA1:
        ARM_SENT_TS = CHALLENGE_TS
    return True

def receive_challenge(payload, now):
    global BOOT_NONCE, CHALLENGE_TS, CHALLENGE_RX_TIME, PHYSICAL_LATCHED, LAST_DIAG_TS, LAST_DIAG
    if len(payload) != 62 or not COMMAND_KEY or payload[:4] != b"NCH2":
        return False
    if not hmac.compare_digest(payload[30:], hmac.digest(COMMAND_KEY, payload[:30], "sha256")):
        return False
    nonce, timestamp, state, physical = struct.unpack("<16sQBB", payload[4:30])
    if state not in (0, 1, 2) or physical not in (0, 1):
        return False
    if nonce != BOOT_NONCE:
        BOOT_NONCE, CHALLENGE_TS, LAST_DIAG_TS, LAST_DIAG = nonce, 0, None, 0.0
        disarm_commands()
    if timestamp <= CHALLENGE_TS:
        return False
    CHALLENGE_TS, CHALLENGE_RX_TIME, PHYSICAL_LATCHED = timestamp, now, bool(physical)
    if PHYSICAL_LATCHED:
        disarm_commands()
    return update_reported_state(timestamp, state, now)


def disarm_commands():
    global ARM_REQUESTED, ARM_CONFIRMED, ARM_SENT
    was_active = ARM_REQUESTED or CMD_STATE["logging_state"] != 0
    ARM_REQUESTED = ARM_CONFIRMED = ARM_SENT = False
    CMD_STATE.update(logging_state=0, v_left=0.0, v_right=0.0, clear_estop=0)

    if was_active and esp_sock is not None:
        try:
            authenticated_send(0, CMD_STATE["surface_id"], 0., 0., 255, 0)
        except OSError:
            pass

def update_reported_state(timestamp_us, run_state, now):
    global LAST_DIAG, LAST_DIAG_TS, REPORTED_RUN_STATE, ARM_CONFIRMED
    if run_state not in (0, 1, 2):
        return False
    if LAST_DIAG_TS is not None and timestamp_us <= LAST_DIAG_TS:
        # A backwards device clock may be a reboot; never retain arm authorization.
        if timestamp_us < LAST_DIAG_TS:
            disarm_commands()
            LAST_DIAG_TS = timestamp_us
            LAST_DIAG = 0.0
        return False
    LAST_DIAG_TS, LAST_DIAG, REPORTED_RUN_STATE = timestamp_us, now, run_state
    if ARM_REQUESTED and ARM_SENT and not ARM_CONFIRMED and run_state == 2 and timestamp_us > ARM_SENT_TS and not PHYSICAL_LATCHED:
        ARM_CONFIRMED = True
    elif ARM_CONFIRMED and run_state == 0:
        disarm_commands()
    return True


def telemetry_fresh(now):
    return LAST_DIAG > 0 and 0 <= now - LAST_DIAG <= DIAG_TIMEOUT_SECONDS


def handle_owner_command(command, now):
    global ARM_REQUESTED, ARM_CONFIRMED, ARM_REQUEST_TIME, ARM_SENT
    if command["logging_state"] == 0 or not telemetry_fresh(now) or PHYSICAL_LATCHED:
        disarm_commands()
    elif command["clear_estop"] == 0xA1:
        ARM_REQUESTED, ARM_CONFIRMED, ARM_REQUEST_TIME, ARM_SENT = True, False, now, False
        CMD_STATE.update(command)
    elif ARM_REQUESTED:
        if command["logging_state"] == 1 and not ARM_CONFIRMED:
            # A RUN command cannot supersede a pending zero-speed arm handshake.
            return
        if command["logging_state"] == 2:
            command["clear_estop"] = CMD_STATE["clear_estop"]
        CMD_STATE.update(command)
    else:
        disarm_commands()


def detach_recording():
    global RECORDER
    old = RECORDER
    RECORDER = SteeringAwareRecorder()
    old.active = False
    return old

async def save_recording(old):
    if not old.ts_us:
        old.active = False
        await broadcast({"type": "rec_error", "message": "No measured samples; nothing saved"})
        return
    old.active = False
    try:
        saved = await asyncio.to_thread(old.stop_and_save)
        await broadcast(saved)
    except OSError as exc:
        await broadcast({"type": "rec_error", "message": str(exc)})

def validated_command(msg):
    st, surf, mode = (int(msg.get(key, default)) for key, default in
                      (("logging_state", 0), ("surface_id", 0), ("mode_cmd", 255)))
    vl, vr = float(msg.get("v_left", 0)), float(msg.get("v_right", 0))
    action = int(msg.get("clear_estop", 0))
    if st not in (0, 1, 2) or not 0 <= surf <= 5 or mode not in (0, 1, 255):
        raise ValueError("Invalid command state")
    if not all(math.isfinite(v) and abs(v) <= 0.8 for v in (vl, vr)):
        raise ValueError("Invalid wheel speed")
    if action not in (0, 0xA1) or (action and (st != 2 or vl != 0 or vr != 0)):
        raise ValueError("Invalid arm request")
    return dict(logging_state=st, surface_id=surf, mode_cmd=mode,
                v_left=vl if st == 1 else 0.0, v_right=vr if st == 1 else 0.0,
                clear_estop=action)

def open_udp(port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("0.0.0.0", port))
    sock.setblocking(False)
    return sock


# Each connection has its own bounded writer. Slow browser clients cannot
# block UDP reads or delay delivery to the other clients.
WS_OUTBOXES = {}

async def ws_writer(ws, queue):
    try:
        while True:
            msg = await queue.get()
            await asyncio.wait_for(ws.send(msg), timeout=0.25)
    except (asyncio.TimeoutError, OSError, ConnectionClosed):
        if COMMAND_OWNER is ws:
            disarm_commands()
        CLIENTS.discard(ws)
        await ws.close(code=1013, reason="Telemetry consumer too slow")


async def broadcast(payload_dict: dict):
    if not CLIENTS:
        return
    try:
        msg = json.dumps(payload_dict, allow_nan=False)
    except (ValueError, TypeError):
        return
    for ws in list(CLIENTS):
        queue = WS_OUTBOXES.get(ws)
        if queue is None:
            continue
        try:
            queue.put_nowait(msg)
        except asyncio.QueueFull:
            if COMMAND_OWNER is ws:
                disarm_commands()
            CLIENTS.discard(ws)
            asyncio.create_task(ws.close(code=1013, reason="Telemetry backlog exceeded"))


async def esp32_cmd_heartbeat_loop():
    """Sends LaptopCmdPacket at 20 Hz (50 ms) to satisfy the ESP32-S3 300 ms watchdog."""
    global ARM_SENT
    while True:
        await asyncio.sleep(0.05)
        now = time.monotonic()
        if (COMMAND_OWNER not in CLIENTS or now - LAST_COMMAND > COMMAND_LEASE_SECONDS
                or not telemetry_fresh(now)
                or (ARM_REQUESTED and not ARM_CONFIRMED and now - ARM_REQUEST_TIME > DIAG_TIMEOUT_SECONDS)):
            disarm_commands()

        # Disarm before any potentially slow dataset processing.
        if RECORDER.active and RECORDER.duration_s > 0:
            if time.monotonic() - RECORDER.t_start >= RECORDER.duration_s:
                disarm_commands()
                asyncio.create_task(save_recording(detach_recording()))

        st = CMD_STATE["logging_state"]
        vl = CMD_STATE["v_left"] if st == 1 else 0.0
        vr = CMD_STATE["v_right"] if st == 1 else 0.0
        clear_flag = CMD_STATE["clear_estop"]
        CMD_STATE["clear_estop"] = 0

        try:
            sent = authenticated_send(st, CMD_STATE["surface_id"], vl, vr, CMD_STATE["mode_cmd"], clear_flag)
            if sent and clear_flag == 0xA1:
                ARM_SENT = True
            if not sent:
                disarm_commands()
        except OSError:
            disarm_commands()


async def udp_rx_loop():
    """Reads ESP32-S3 binary UDP (:9999) and Luckfox RNDIS JSON (:9998)."""
    last_rec_push = 0.0
    last_seq = None
    gap_count = 0
    reordered_count = 0
    fft_samples = []
    fft_next_ts = None
    last_fft_push = 0.0
    while True:
        # 1. Drain ESP32-S3 UDP packets
        for _ in range(32):
            try:
                data, source = esp_sock.recvfrom(2048)
            except BlockingIOError:
                break
            if source[0] != ESP32_IP or len(data) < 7 or data[0] != 0x5A:
                continue
            rx_crc = struct.unpack_from("<H", data, len(data) - 2)[0]
            if rx_crc != crc16_ccitt(data[:-2]):
                continue

            seq = struct.unpack_from("<H", data, 3)[0]
            if last_seq is not None:
                distance = (seq - last_seq) & 0xFFFF
                if distance == 0 or distance >= 0x8000:
                    reordered_count += 1
                else:
                    gap_count += distance - 1
                    last_seq = seq
            else:
                last_seq = seq
            msg_type = data[1]
            payload  = data[5:-2]

            if msg_type == MSG_CMD_CHALLENGE:
                if receive_challenge(payload, time.monotonic()):
                    await broadcast({"type": "motion_auth", "version": 2, "authenticated": True,
                                     "run_state": REPORTED_RUN_STATE, "physical_latched": PHYSICAL_LATCHED,
                                     "arm_confirmed": ARM_CONFIRMED})
            elif msg_type == MSG_SENSOR_DETAIL and len(payload) == STRUCT_SENSOR_DETAIL.size:
                v = STRUCT_SENSOR_DETAIL.unpack(payload)
                if all(math.isfinite(x) for x in v[5:13]):
                    await broadcast({"type": "esp32_sensor_detail", "timestamp_us": v[0],
                                     "enabled_mask": v[1], "valid_mask": v[2], "ina_enabled_mask": v[3],
                                     "ina_online_mask": v[4], "ina_signed_a": list(v[5:9]),
                                     "ina_bus_v": list(v[9:13]), "age_ms": list(v[13:17])})
            elif msg_type == MSG_IMU_RAW and len(payload) == 412:
                RECORDER.append_imu_batch(payload, CMD_STATE["v_left"], CMD_STATE["v_right"], REPORTED_RUN_STATE if telemetry_fresh(time.monotonic()) else 0)
                ts, dt_us, count, *_ = STRUCT_IMU_HDR.unpack_from(payload)
                if dt_us == 500 and 1 <= count <= 32:
                    if fft_next_ts != ts:
                        fft_samples.clear()
                    fft_next_ts = ts + count * dt_us
                    for i in range(count):
                        sample = STRUCT_IMU_SMP.unpack_from(payload, STRUCT_IMU_HDR.size + i * STRUCT_IMU_SMP.size)
                        fft_samples.append(sample[:3])
                    fft_samples = fft_samples[-256:]
                    now = time.monotonic()
                    if len(fft_samples) == 256 and now - last_fft_push >= 0.2:
                        values = np.asarray(fft_samples, dtype=np.float64) * ACCEL_SCALE_G
                        values -= values.mean(axis=0)
                        win = np.hanning(256)
                        spec = 2.0 * np.abs(np.fft.rfft(values * win[:, None], axis=0)) / win.sum()
                        amplitude = np.linalg.norm(spec, axis=1)
                        await broadcast({"type": "esp32_imu_spectrum", "timestamp_us": ts,
                                         "bin_hz": 2000.0 / 256, "amplitude_g": amplitude.tolist()})
                        last_fft_push = now
            elif msg_type == MSG_POSE and len(payload) == 40:
                ts, x, y, z, yaw, pitch, roll, spd, slip = STRUCT_POSE.unpack(payload)
                if not all(map(math.isfinite, (x, y, z, yaw, pitch, roll, spd, slip))):
                    continue
                await broadcast({"type": "esp32_pose", "x": x, "y": y, "z": z, "yaw": yaw, "pitch": pitch, "roll": roll, "speed": spd, "slip": slip})
            elif msg_type == MSG_TOF and len(payload) == 203:
                vals = STRUCT_TOF.unpack(payload)
                await broadcast({"type": "esp32_tof", "dist_mm": list(vals[1:65]), "status": list(vals[65:129]), "us100_mm": vals[129], "us100_temp": vals[130]})
            elif msg_type == MSG_SYS_DIAG and len(payload) == 196:
                v = STRUCT_SYS_DIAG.unpack(payload)
                if not all(math.isfinite(x) for x in v) or v[4] not in (2, 4):
                    continue
                await broadcast({
                    "type": "esp32_sys_diag", "timestamp_us": v[0], "arm_confirmed": ARM_CONFIRMED and telemetry_fresh(time.monotonic()),
                    "udp_missing_estimate": gap_count, "udp_reordered": reordered_count,
                    "mode2": v[1], "run_state": v[2], "surf_id": v[3], "num_wheels": v[4],
                    "batt_v": v[5], "ina_amps": list(v[6:10]), "cur_ema": v[10], "power_w": v[11],
                    "pcnt": list(v[12:16]), "v_wheels": list(v[16:20]),
                    "v_tgt_l": v[20], "v_tgt_r": v[21], "pwm": list(v[22:26]),
                    "ax": v[26], "ay": v[27], "az": v[28], "gx": v[29], "gy": v[30], "gz": v[31],
                    "imu_temp": v[32], "rms_g": v[33], "mx": v[34], "my": v[35], "mz": v[36],
                    "cue_yaw": v[37], "cue_cur": v[38], "cue_vib": v[39], "slip": v[40],
                    "us100_mm": v[41], "us100_temp": v[42], "ina_mask": v[43],
                    "imu_ovf": v[44], "i2c_err": v[45], "rtt_us": v[50], "sram_b": v[51], "psram_b": v[52],
                })

        # 2. Drain Luckfox Pico Pro RNDIS JSON packets
        for _ in range(8):
            try:
                raw, source = lf_sock.recvfrom(8192)
                if source[0] != LUCKFOX_IP:
                    continue
                payload = json.loads(raw.decode("utf-8"))
                if isinstance(payload, dict) and payload.get("type") == "neuma_dual_telemetry":
                    cells = payload.get("cells", [])
                    if isinstance(cells, list) and len(cells) <= 32:
                        await broadcast(payload)
            except BlockingIOError:
                break
            except Exception:
                pass

        # 3. Push recorder status at 4 Hz
        now = time.monotonic()
        if RECORDER.active and (now - last_rec_push) >= 0.25:
            last_rec_push = now
            await broadcast(RECORDER.status_dict())

        await asyncio.sleep(0.005)


async def ws_handler(websocket):
    global COMMAND_OWNER, LAST_COMMAND, ARM_REQUESTED
    try:
        auth = json.loads(await asyncio.wait_for(websocket.recv(), timeout=5))
        if not isinstance(auth, dict) or auth.get("type") != "authenticate" or not isinstance(auth.get("token"), str) or not hmac.compare_digest(auth["token"].encode("utf-8"), WS_TOKEN.encode("utf-8")):
            await websocket.close(code=1008, reason="Authentication required")
            return
    except (ValueError, asyncio.TimeoutError, ConnectionClosed):
        await websocket.close(code=1008, reason="Authentication required")
        return
    await websocket.send(json.dumps({"type": "bridge_auth", "authenticated": True}))
    queue = asyncio.Queue(maxsize=32)
    WS_OUTBOXES[websocket] = queue
    CLIENTS.add(websocket)
    writer = asyncio.create_task(ws_writer(websocket, queue))
    print(f"[WS] Client connected ({len(CLIENTS)} active)")
    try:
        async for raw in websocket:
            if websocket not in CLIENTS:
                break
            try:
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    continue
                t = msg.get("type")
                if t == "cmd":
                    command = validated_command(msg)
                    if COMMAND_OWNER is None or COMMAND_OWNER not in CLIENTS or time.monotonic() - LAST_COMMAND > COMMAND_LEASE_SECONDS:
                        disarm_commands()
                        COMMAND_OWNER = websocket
                    if COMMAND_OWNER is websocket:
                        handle_owner_command(command, time.monotonic())
                        LAST_COMMAND = time.monotonic()
                    continue
                if COMMAND_OWNER is not websocket:
                    continue
            except (ValueError, TypeError, OverflowError):
                if COMMAND_OWNER is websocket:
                    disarm_commands()
                continue
            if t == "rec_start":
                RECORDER.start(
                    surface=msg.get("surface", "tile"),
                    surface_id=int(msg.get("surface_id", 0)),
                    location=msg.get("location", "locA"),
                    target_speed=float(msg.get("target_speed", 0.35)),
                    duration_s=int(msg.get("duration_s", 120)),
                )
                CMD_STATE["mode_cmd"]   = 0  # Ensure Mode 1
                CMD_STATE["surface_id"] = RECORDER.surface_id
                await broadcast(RECORDER.status_dict())
            elif t == "rec_pause":
                disarm_commands()
                RECORDER.paused = True
                await broadcast(RECORDER.status_dict())
            elif t == "rec_resume":
                RECORDER.paused = False
                await broadcast(RECORDER.status_dict())
            elif t == "rec_stop_save":
                disarm_commands()
                await save_recording(detach_recording())
    except (ValueError, TypeError, OverflowError, OSError) as exc:
        print(f"[WS] Rejected request: {exc}")
    finally:
        if COMMAND_OWNER is websocket:
            disarm_commands()
            COMMAND_OWNER = None
        CLIENTS.discard(websocket)
        WS_OUTBOXES.pop(websocket, None)
        writer.cancel()
        await asyncio.gather(writer, return_exceptions=True)
        print(f"[WS] Client disconnected ({len(CLIENTS)} active)")


async def main():
    global esp_sock, lf_sock
    if WS_HOST not in ("127.0.0.1", "::1", "localhost") and not WS_TOKEN:
        raise RuntimeError("Non-loopback bridge requires NEUMA_WS_TOKEN and explicit NEUMA_WS_ORIGINS")
    if not COMMAND_KEY:
        print("[SECURITY] Missing NEUMA_COMMAND_KEY_HEX; monitoring only, motion disabled")
    esp_sock, lf_sock = open_udp(ESP32_PORT), open_udp(LUCKFOX_PORT)
    print(f"[NEUMA BRIDGE] WS ws://{WS_HOST}:{WS_PORT} | ESP32 UDP :{ESP32_PORT} | Luckfox UDP :{LUCKFOX_PORT}")
    print(f"[NEUMA BRIDGE] Saving Mode 1 .npz datasets under: {DATASET_ROOT}")
    async with websockets.serve(ws_handler, WS_HOST, WS_PORT, max_size=8192, max_queue=16, origins=WS_ORIGINS):
        await asyncio.gather(esp32_cmd_heartbeat_loop(), udp_rx_loop())


if __name__ == "__main__":
    asyncio.run(main())