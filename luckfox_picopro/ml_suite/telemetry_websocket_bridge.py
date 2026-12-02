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

SYS_DIAG_FMT = "<QBBBfffffiifffffffffffBBBBffffffHbIIIIIIIII"
SYS_DIAG_LEN = struct.calcsize("<QBBBfffffiifffffffffffffffffffHbIIIIIIIII")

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
                vals = struct.unpack("<QBBBfffffiifffffffffffffffffffHbIIIIIIIII", payload)
                websockets.broadcast(connected_clients, json.dumps({
                    "type": "esp32_sys_diag",
                    "ts_us": vals[0], "mode2": vals[1], "run_state": vals[2], "surf_id": vals[3],
                    "batt_v": vals[4], "ina_l": vals[5], "ina_r": vals[6], "cur_ema": vals[7],
                    "power_w": vals[8], "pcnt_l": vals[9], "pcnt_r": vals[10],
                    "v_l": vals[11], "v_r": vals[12], "v_target": vals[13],
                    "pwm_l": vals[14], "pwm_r": vals[15],
                    "ax": vals[16], "ay": vals[17], "az": vals[18],
                    "gx": vals[19], "gy": vals[20], "gz": vals[21],
                    "imu_temp": vals[22], "rms_g": vals[23],
                    "mx": vals[24], "my": vals[25], "mz": vals[26],
                    "cue_yaw": vals[27], "cue_cur": vals[28], "cue_vib": vals[29], "slip": vals[30],
                    "us100_mm": vals[31], "us100_temp": vals[32],
                    "imu_ovf": vals[33], "i2c_err": vals[34],
                    "uart_tx": vals[35], "uart_drops": vals[36],
                    "udp_tx": vals[37], "udp_drops": vals[38],
                    "rtt_us": vals[39], "sram_b": vals[40], "psram_b": vals[41]
                }))

        await asyncio.sleep(0.004)


async def main():
    print(f"=== Project NEUMA WebSocket Bridge Active on ws://localhost:{WS_PORT} ===")
    async with websockets.serve(ws_handler, "0.0.0.0", WS_PORT):
        await udp_listener_loop()


if __name__ == "__main__":
    asyncio.run(main())