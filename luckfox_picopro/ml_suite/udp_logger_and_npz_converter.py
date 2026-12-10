#!/usr/bin/env python3
"""
Project NEUMA - Mode 1 Bidirectional UDP Logger, Raw 2 kHz IMU Recorder & NPZ Converter
Logs unquantized 2 kHz IMU_RAW (0x07) batches, computes float32 high-pass filtered windows
offline (solving the quantization chicken-and-egg problem), and records firmware WINDOW (0x01),
POSE (0x02), and TOF (0x03) packets.
"""

import argparse
import os
import socket
import struct
import sys
import time
from datetime import datetime
import numpy as np
from scipy import signal
from sample_continuity import contiguous_ranges

SURFACE_MAP = {
    "tile": 0,
    "asphalt": 1,
    "gravel": 2,
    "grass": 3,
    "lifted": 4,
    "unknown": 5,
}

MSG_WINDOW   = 0x01
MSG_POSE     = 0x02
MSG_TOF      = 0x03
MSG_SYS_DIAG = 0x06
MSG_IMU_RAW  = 0x07


def crc16_ccitt(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= (b << 8)
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else ((crc << 1) & 0xFFFF)
    return crc


def build_laptop_cmd(logging_state: int, surface_id: int, v_left: float, v_right: float,
                     mode_cmd: int = 0, clear_estop: int = 0) -> bytes:
    return struct.pack("<BBBffBB", 0xA5, logging_state, surface_id, v_left, v_right, mode_cmd, clear_estop)


def esp_dsp_biquad_hpf_coeffs(fc: float = 5.0, fs: float = 2000.0, Q: float = 0.70710678):
    """Exact Direct Form II Transposed biquad coefficients matching dsps_biquad_gen_hpf_f32."""
    w0 = 2.0 * np.pi * (fc / fs)
    cos_w0 = np.cos(w0)
    alpha = np.sin(w0) / (2.0 * Q)
    b0 =  (1.0 + cos_w0) / 2.0
    b1 = -(1.0 + cos_w0)
    b2 =  (1.0 + cos_w0) / 2.0
    a0 =   1.0 + alpha
    a1 =  -2.0 * cos_w0
    a2 =   1.0 - alpha
    b = np.array([b0, b1, b2], dtype=np.float64) / a0
    a = np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64)
    return b, a


def build_float32_windows_from_raw_imu(raw_accel_g: np.ndarray, raw_speed: np.ndarray,
                                       raw_current: np.ndarray, raw_ts_us: np.ndarray, raw_gyro_rad_s: np.ndarray):
    """
    Runs the exact 5 Hz Butterworth high-pass filter on the continuous 2 kHz raw_accel_g stream
    and slices 256-sample windows with a 128-sample hop (trimming 1 second off both ends).
    """
    n_samples = raw_accel_g.shape[0]
    if (raw_accel_g.shape != (n_samples, 3) or raw_gyro_rad_s.shape != (n_samples, 3)
            or any(arr.shape != (n_samples,) for arr in (raw_speed, raw_current, raw_ts_us))):
        raise ValueError("Raw IMU/context arrays have inconsistent shapes")
    if not all(np.isfinite(arr).all() for arr in (raw_accel_g, raw_speed, raw_current, raw_gyro_rad_s)):
        raise ValueError("Non-finite measured samples")
    b, a = esp_dsp_biquad_hpf_coeffs(5.0, 2000.0)
    win_list, ts_list = [], []
    for first, last in contiguous_ranges(raw_ts_us):
        segment = raw_accel_g[first:last]
        if len(segment) < 256:
            continue
        # Reset IIR history at each discontinuity, just like the firmware.
        hp = signal.lfilter(b, a, segment, axis=0).astype(np.float32)
        trim = 2000 if len(segment) >= 4500 else 0
        for offset in range(trim, len(segment) - trim - 256 + 1, 128):
            start = first + offset
            stop = start + 256
            w_f32 = np.vstack([
                hp[offset:offset+256].T,
                np.full(256, abs(raw_speed[stop-1]), dtype=np.float32),
                np.full(256, raw_current[stop-1], dtype=np.float32),
                np.full(256, np.mean(np.abs(raw_gyro_rad_s[stop-128:stop, 2])), dtype=np.float32),
            ])
            win_list.append(w_f32)
            ts_list.append(raw_ts_us[stop-1])

    if not win_list:
        return np.empty((0, 6, 256), dtype=np.float32), np.empty((0,), dtype=np.uint64)
    return np.stack(win_list, axis=0), np.array(ts_list, dtype=np.uint64)


def verify_esp_dsp_vs_scipy_parity():
    fs = 2000.0
    fc = 5.0
    t = np.arange(2000, dtype=np.float32) / fs
    raw_sig = 1.0 + 0.25 * np.sin(2 * np.pi * 1.2 * t) + 0.35 * np.sin(2 * np.pi * 65.0 * t)

    b_sci, a_sci = signal.butter(2, fc / (0.5 * fs), btype="highpass")
    y_scipy = signal.lfilter(b_sci, a_sci, raw_sig)

    b_esp, a_esp = esp_dsp_biquad_hpf_coeffs(fc, fs)
    y_esp = signal.lfilter(b_esp, a_esp, raw_sig)

    max_err = float(np.max(np.abs(y_scipy[200:] - y_esp[200:])))
    print(f"[PHASE 3 EXIT CHECK] ESP-DSP vs scipy.signal steady-state max diff = {max_err:.6e} g")
    assert max_err < 1e-3, "Filter parity tolerance exceeded!"
    print("[PASS] Firmware biquad filter and scipy.signal match within tolerance.")


def generate_synthetic_dataset(out_dir: str):
    os.makedirs(out_dir, exist_ok=True)
    rng = np.random.default_rng(42)
    surfaces = ["tile", "asphalt", "gravel", "grass", "lifted"]
    speeds = [0.20, 0.35, 0.50]
    locations = ["locA", "locB"]

    profiles = {
        "tile":    {"amp": 0.06, "freq": 45.0,  "cur_base": 0.22},
        "asphalt": {"amp": 0.14, "freq": 65.0,  "cur_base": 0.28},
        "gravel":  {"amp": 0.42, "freq": 110.0, "cur_base": 0.48},
        "grass":   {"amp": 0.24, "freq": 28.0,  "cur_base": 0.62},
        "lifted":  {"amp": 0.02, "freq": 80.0,  "cur_base": 0.12},
    }

    t_axis = np.arange(256, dtype=np.float32) / 2000.0
    run_idx = 0

    for loc in locations:
        loc_scale = 1.0 if loc == "locA" else 1.08
        for surf_name in surfaces:
            prof = profiles[surf_name]
            surf_id = SURFACE_MAP[surf_name]
            for spd in speeds:
                for rep in range(3):
                    run_idx += 1
                    n_win = 120
                    win_ts = np.zeros(n_win, dtype=np.uint64)
                    win_f32 = np.zeros((n_win, 5, 256), dtype=np.float32)

                    for w in range(n_win):
                        win_ts[w] = np.uint64((w + 1) * 64000)
                        spd_actual = spd + rng.normal(0.0, 0.015)
                        cur_actual = (prof["cur_base"] + 0.55 * spd_actual) * loc_scale + rng.normal(0.0, 0.02)

                        amp = prof["amp"] * (0.6 + 1.2 * spd_actual) * loc_scale
                        freq = prof["freq"] * (0.7 + 0.8 * spd_actual)
                        phase = rng.uniform(0, 2 * np.pi, size=3)

                        ax = amp * 0.6 * np.sin(2 * np.pi * freq * t_axis + phase[0]) + rng.normal(0, amp * 0.4, 256)
                        ay = amp * 0.5 * np.sin(2 * np.pi * (freq * 1.3) * t_axis + phase[1]) + rng.normal(0, amp * 0.4, 256)
                        az = amp * 1.0 * np.sin(2 * np.pi * (freq * 0.9) * t_axis + phase[2]) + rng.normal(0, amp * 0.5, 256)

                        win_f32[w] = np.vstack([
                            ax.astype(np.float32),
                            ay.astype(np.float32),
                            az.astype(np.float32),
                            np.full(256, spd_actual, dtype=np.float32),
                            np.full(256, cur_actual, dtype=np.float32),
                        ])

                    fname = f"run_{run_idx:03d}_{surf_name}_{loc}_spd{int(spd*100):02d}_rep{rep}.npz"
                    np.savez_compressed(
                        os.path.join(out_dir, fname),
                        surface_name=surf_name,
                        surface_id=np.int32(surf_id),
                        location=loc,
                        target_speed=np.float32(spd),
                        run_id=f"{loc}_{surf_name}_s{int(spd*100)}_r{rep}",
                        window_timestamps_us=win_ts,
                        synthetic=np.bool_(True),
                        windows_float32=win_f32,
                    )
    print(f"[OK] Generated {run_idx} synthetic runs in '{out_dir}/'")


def run_live_udp_logger(args):
    if not args.arm:
        raise SystemExit("Live logger requires explicit --arm; use the browser bridge for interactive driving.")
    if not np.isfinite(args.speed) or not 0 <= args.speed <= 0.8 or not 0 < args.duration <= 3600:
        raise SystemExit("Invalid speed or duration")
    os.makedirs(args.out_dir, exist_ok=True)
    surf_id = SURFACE_MAP[args.surface.lower()]

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
    sock.bind(("0.0.0.0", args.port))
    sock.setblocking(False)

    esp_addr = (args.esp_ip, args.port)
    raw_imu_ts, raw_accel_list, raw_gyro_list, raw_spd_list, raw_cur_list = [], [], [], [], []
    raw_left, raw_right = [], []
    fw_win_ts_list, fw_win_i8_list = [], []
    pose_ts_list, pose_list = [], []
    tof_ts_list, tof_dist_list, tof_status_list, us100_list = [], [], [], []
    batt_volts_last = 0.0

    crc_errors = 0
    seq_gaps = 0
    last_seq = None
    start_time = time.monotonic()
    last_cmd_time = 0.0
    last_diag_time = 0.0
    last_diag_ts = None
    armed = False
    saw_running = False

    accel_scale = 16.0 / 32768.0
    gyro_scale  = (2000.0 / 32768.0) * (np.pi / 180.0)

    print(f"=== Project NEUMA Mode 1 Raw 2kHz UDP Logger ===")
    print(f"Target ESP32 : {args.esp_ip}:{args.port} | Surface={args.surface.upper()} | Speed={args.speed:.2f} m/s")

    try:
        # One deliberate arm request at zero speed; do not automatically rearm.
        sock.sendto(build_laptop_cmd(2, surf_id, 0, 0, clear_estop=0xA1), esp_addr)
        while True:
            now = time.monotonic()
            elapsed = now - start_time
            if elapsed >= args.duration:
                break

            if (not armed and elapsed > 0.5) or (armed and now - last_diag_time > 0.5):
                print("\n[STOP] Missing arm confirmation or stale telemetry")
                break
            if now - last_cmd_time >= 0.10:
                last_cmd_time = now
                try:
                    sock.sendto(build_laptop_cmd(1 if armed else 2, surf_id, args.speed if armed else 0, args.speed if armed else 0, mode_cmd=0), esp_addr)
                except OSError:
                    break

            for _ in range(128):
                try:
                    data, source = sock.recvfrom(2048)
                except BlockingIOError:
                    break

                if source[0] != args.esp_ip or len(data) < 7 or data[0] != 0x5A:
                    continue

                rx_crc = struct.unpack_from("<H", data, len(data) - 2)[0]
                if rx_crc != crc16_ccitt(data[:-2]):
                    crc_errors += 1
                    continue

                msg_type = data[1]
                seq = struct.unpack_from("<H", data, 3)[0]
                if last_seq is not None:
                    delta = (seq - last_seq) & 0xFFFF
                    if 1 < delta < 0x8000:
                        seq_gaps += delta - 1
                    if 0 < delta < 0x8000:
                        last_seq = seq
                else:
                    last_seq = seq
                payload = data[5:-2]

                if msg_type == MSG_SYS_DIAG and len(payload) == 196:
                    diag_ts, _, run_state = struct.unpack_from("<QBB", payload)
                    if last_diag_ts is not None and diag_ts <= last_diag_ts:
                        if diag_ts < last_diag_ts:
                            raise KeyboardInterrupt("ESP32 clock reversed")
                        continue
                    last_diag_ts, last_diag_time = diag_ts, time.monotonic()
                    if run_state == 2 and not armed:
                        armed = True
                    elif run_state == 1 and armed:
                        saw_running = True
                    elif armed and (run_state == 0 or (saw_running and run_state != 1)):
                        raise KeyboardInterrupt("ESP32 disarmed or paused")
                    continue

                if not saw_running:
                    continue
                if msg_type == MSG_IMU_RAW and len(payload) == 412:
                    first_ts, dt_us, count, batch_surface = struct.unpack_from("<QHBB", payload, 0)
                    v_l, v_r, cur_ema, batt_v = struct.unpack_from("<ffff", payload, 12)
                    if dt_us != 500 or not 1 <= count <= 32 or batch_surface != surf_id or not np.isfinite([v_l,v_r,cur_ema,batt_v]).all():
                        continue
                    if raw_imu_ts and first_ts <= raw_imu_ts[-1]:
                        continue
                    batt_volts_last = batt_v
                    samples_i16 = np.frombuffer(payload, dtype="<i2", count=32 * 6, offset=28).reshape((32, 6))
                    n_valid = min(int(count), 32)
                    for k in range(n_valid):
                        raw_imu_ts.append(first_ts + k * dt_us)
                        raw_accel_list.append(samples_i16[k, :3].astype(np.float32) * accel_scale)
                        raw_gyro_list.append(samples_i16[k, 3:].astype(np.float32) * gyro_scale)
                        raw_left.append(v_l); raw_right.append(v_r)
                        raw_spd_list.append(0.5 * (v_l + v_r))
                        raw_cur_list.append(cur_ema)

                elif msg_type == MSG_WINDOW and len(payload) == 1544:
                    ts_us = struct.unpack_from("<Q", payload, 0)[0]
                    arr_i8 = np.frombuffer(payload, dtype=np.int8, offset=8).reshape((6, 256)).copy()
                    fw_win_ts_list.append(ts_us)
                    fw_win_i8_list.append(arr_i8)

                elif msg_type == MSG_POSE and len(payload) == 40:
                    unpacked = struct.unpack("<Qffffffff", payload)
                    pose_ts_list.append(unpacked[0])
                    pose_list.append(unpacked[1:])

                elif msg_type == MSG_TOF and len(payload) == 203:
                    ts_us = struct.unpack_from("<Q", payload, 0)[0]
                    dists = np.frombuffer(payload, dtype="<u2", count=64, offset=8).copy()
                    status = np.frombuffer(payload, dtype=np.uint8, count=64, offset=136).copy()
                    us100_mm, us100_temp = struct.unpack_from("<Hb", payload, 200)
                    tof_ts_list.append(ts_us)
                    tof_dist_list.append(dists)
                    tof_status_list.append(status)
                    us100_list.append((us100_mm, us100_temp))

            sys.stdout.write(
                f"\r[REC {elapsed:5.1f}s] RAW_IMU={len(raw_imu_ts):6d} | FW_WIN={len(fw_win_ts_list):4d} | "
                f"POSE={len(pose_ts_list):5d} | TOF={len(tof_ts_list):4d} | BATT={batt_volts_last:4.2f}V | "
                f"GAPS={seq_gaps:2d} | CRC_ERR={crc_errors:2d}"
            )
            sys.stdout.flush()
            time.sleep(0.002)

    except KeyboardInterrupt:
        print("\n[INFO] Stopping run early...")
    finally:
        stop_pkt = build_laptop_cmd(0, surf_id, 0.0, 0.0, mode_cmd=0)
        for _ in range(3):
            try:
                sock.sendto(stop_pkt, esp_addr)
            except OSError:
                pass
            time.sleep(0.02)
        sock.close()

    print()
    if len(raw_accel_list) < 256:
        print("[WARN] Fewer than 256 raw 2kHz IMU samples captured; skipping save.")
        return

    raw_accel_arr = np.array(raw_accel_list, dtype=np.float32)
    raw_gyro_arr  = np.array(raw_gyro_list, dtype=np.float32)
    raw_spd_arr   = np.array(raw_spd_list, dtype=np.float32)
    raw_cur_arr   = np.array(raw_cur_list, dtype=np.float32)
    raw_ts_arr    = np.array(raw_imu_ts, dtype=np.uint64)

    win_f32, win_ts = build_float32_windows_from_raw_imu(
        raw_accel_arr, raw_spd_arr, raw_cur_arr, raw_ts_arr, raw_gyro_arr
    )

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    run_id = f"{args.location}_{args.surface}_s{int(args.speed*100)}_{stamp}"
    out_path = os.path.join(args.out_dir, f"{run_id}.npz")

    np.savez_compressed(
        out_path,
        surface_name=args.surface.lower(),
        surface_id=np.int32(surf_id),
        location=args.location,
        target_speed=np.float32(args.speed),
        battery_volts=np.float32(batt_volts_last),
        run_id=run_id,
        raw_imu_timestamps_us=raw_ts_arr,
        raw_accel_g=raw_accel_arr,
        ax_g=raw_accel_arr[:, 0], ay_g=raw_accel_arr[:, 1], az_g=raw_accel_arr[:, 2],
        gz_rad_s=raw_gyro_arr[:, 2], timestamp_us=raw_ts_arr,
        v_left_m_s=np.asarray(raw_left, dtype=np.float32), v_right_m_s=np.asarray(raw_right, dtype=np.float32),
        current_ema_a=raw_cur_arr, target_speed_m_s=np.float32(args.speed),
        raw_gyro_rad_s=raw_gyro_arr,
        raw_speed_m_s=raw_spd_arr,
        raw_current_ema_a=raw_cur_arr,
        window_timestamps_us=win_ts,
        windows_float32=win_f32,
        firmware_windows_int8=np.stack(fw_win_i8_list, axis=0) if fw_win_i8_list else np.empty((0, 6, 256), dtype=np.int8),
        pose_timestamps_us=np.array(pose_ts_list, dtype=np.uint64),
        poses=np.array(pose_list, dtype=np.float32),
        tof_timestamps_us=np.array(tof_ts_list, dtype=np.uint64),
        tof_distances_mm=np.array(tof_dist_list, dtype=np.uint16) if tof_dist_list else np.empty((0, 64), dtype=np.uint16),
        tof_statuses=np.array(tof_status_list, dtype=np.uint8) if tof_status_list else np.empty((0, 64), dtype=np.uint8),
        us100_readings=np.array(us100_list, dtype=np.int32) if us100_list else np.empty((0, 2), dtype=np.int32),
    )
    print(f"[SAVED] {out_path} ({len(raw_ts_arr)} raw 2kHz samples -> {len(win_f32)} float32 windows)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--surface", type=str, default="tile", choices=list(SURFACE_MAP.keys()))
    parser.add_argument("--speed", type=float, default=0.0)
    parser.add_argument("--arm", action="store_true", help="Explicitly request arm; nonzero --speed commands motion")
    parser.add_argument("--location", type=str, default="locA")
    parser.add_argument("--duration", type=float, default=120.0)
    parser.add_argument("--esp-ip", type=str, default="192.168.4.1")
    parser.add_argument("--port", type=int, default=9999)
    parser.add_argument("--out-dir", type=str, default="./dataset_npz")
    parser.add_argument("--generate-synthetic", action="store_true")
    parser.add_argument("--verify-filter-parity", action="store_true")
    args = parser.parse_args()

    if args.verify_filter_parity:
        verify_esp_dsp_vs_scipy_parity()
    elif args.generate_synthetic:
        generate_synthetic_dataset(args.out_dir)
    else:
        run_live_udp_logger(args)