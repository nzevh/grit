#!/usr/bin/env python3
"""
Project NEUMA - Bidirectional WebSocket <-> ESP32-S3 (UDP 9999) & Luckfox Pico Pro (UDP 9998) Bridge
Unpacks SysDiagPayload (0x06), PosePayload (0x02), TofPayload (0x03), and Luckfox RNDIS JSON packets.
"""

import asyncio
import json
import socket
import struct
import websockets

ESP32_IP       = "192.168.4.1"
ESP32_UDP_PORT = 9999
LUCKFOX_PORT   = 9998
WS_PORT        = 8765

SYS_DIAG_FMT = "<QBBBBf4fff4i4fff4f3f3fff3f4fHbB9I"
SYS_DIAG_LEN = struct.calcsize(SYS_DIAG_FMT)  # Exactly 196 bytes

connected_clients = set()


def build_laptop_cmd(logging_state: int, surface_id: int, v_left: float, v_right: float) -> bytes:
    return struct.pack("<BBBff", 0xA5, logging_state, surface_id, v_left, v_right)


async def ws_handler(websocket):
    connected_clients.add(websocket)
    print(f"[WS] Dashboard client connected ({len(connected_clients)} active)")
    sock_tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock_tx.setblocking(False)
    try:
        async for message in websocket:
            cmd = json.loads(message)
            if cmd.get("type") == "rover_control":
                pkt = build_laptop_cmd(
                    int(cmd.get("run_state", 1)),
                    int(cmd.get("surface_id", 0)),
                    float(cmd.get("v_left", 0.0)),
                    float(cmd.get("v_right", 0.0)),
                )
                try:
                    sock_tx.sendto(pkt, (cmd.get("esp_ip", ESP32_IP), ESP32_UDP_PORT))
                except OSError:
                    pass
    finally:
        connected_clients.discard(websocket)
        sock_tx.close()


async def udp_listener_loop():
    sock_esp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock_esp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock_esp.bind(("0.0.0.0", ESP32_UDP_PORT))
    sock_esp.setblocking(False)

    sock_lf = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock_lf.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock_lf.bind(("0.0.0.0", LUCKFOX_PORT))
    sock_lf.setblocking(False)

    print(f"[BRIDGE] Listening on UDP :{ESP32_UDP_PORT} (ESP32-S3) and UDP :{LUCKFOX_PORT} (Luckfox RNDIS)")
    while True:
        # 1. Poll Luckfox Pico Pro RNDIS JSON stream
        while True:
            try:
                data, _ = sock_lf.recvfrom(8192)
                if connected_clients and data.startswith(b"{"):
                    websockets.broadcast(connected_clients, data.decode("utf-8", errors="ignore"))
            except BlockingIOError:
                break

        # 2. Poll ESP32-S3 Binary UDP frames
        while True:
            try:
                data, _ = sock_esp.recvfrom(2048)
            except BlockingIOError:
                break

            if not connected_clients or len(data) < 7 or data[0] != 0x5A:
                continue

            msg_type = data[1]
            surf_id  = data[2]
            seq      = struct.unpack_from("<H", data, 3)[0]
            payload  = data[5:-2]

            if msg_type == 0x02 and len(payload) == 40:
                ts, x, y, z, yaw, pitch, roll, spd, slip = struct.unpack("<Qffffffff", payload)
                websockets.broadcast(connected_clients, json.dumps({
                    "type": "esp32_pose", "seq": seq, "surf_id": surf_id, "ts_us": ts,
                    "x": x, "y": y, "z": z, "yaw": yaw, "pitch": pitch, "roll": roll,
                    "speed": spd, "slip": slip
                }))

            elif msg_type == 0x06 and len(payload) == SYS_DIAG_LEN:
                v = struct.unpack(SYS_DIAG_FMT, payload)
                websockets.broadcast(connected_clients, json.dumps({
                    "type": "esp32_sys_diag",
                    "ts_us": v[0], "mode2": v[1], "run_state": v[2], "surf_id": v[3], "num_wheels": v[4],
                    "batt_v": v[5], "ina_amps": list(v[6:10]), "cur_ema": v[10], "power_w": v[11],
                    "pcnt": list(v[12:16]), "v_wheels": list(v[16:20]),
                    "v_tgt_l": v[20], "v_tgt_r": v[21], "pwm": list(v[22:26]),
                    "ax": v[26], "ay": v[27], "az": v[28], "gx": v[29], "gy": v[30], "gz": v[31],
                    "imu_temp": v[32], "rms_g": v[33], "mx": v[34], "my": v[35], "mz": v[36],
                    "cue_yaw": v[37], "cue_cur": v[38], "cue_vib": v[39], "slip": v[40],
                    "us100_mm": v[41], "us100_temp": v[42], "ina_mask": v[43],
                    "imu_ovf": v[44], "i2c_err": v[45], "uart_tx": v[46], "uart_drops": v[47],
                    "udp_tx": v[48], "udp_drops": v[49], "rtt_us": v[50], "sram_b": v[51], "psram_b": v[52]
                }))

        await asyncio.sleep(0.004)


async def main():
    print(f"=== Project NEUMA WebSocket Bridge Active on ws://localhost:{WS_PORT} ===")
    async with websockets.serve(ws_handler, "0.0.0.0", WS_PORT):
        await udp_listener_loop()


if __name__ == "__main__":
    asyncio.run(main())