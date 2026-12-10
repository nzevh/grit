#!/usr/bin/env python3
"""Loopback-only guarded bridge. Default: dry run, no robot UDP sockets."""
import argparse
import asyncio
import json
import ipaddress
import sys
import time
from pathlib import Path
import websockets
from control_guard import ControlGuard, MAX_SPEED

async def serve(args):
    guard = ControlGuard(args.hardware)
    if not args.hardware:
        guard.diag(1,time.monotonic())
    legacy = None
    if args.hardware:
        # Existing verified binary structs and NPZ recorder; importing the
        # legacy module binds its two UDP sockets but never starts its sender.
        sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"ml_suite"))
        import telemetry_websocket_bridge as legacy
    clients=set()
    saving=False

    async def send(ws,msg):
        try:
            await asyncio.wait_for(ws.send(json.dumps(msg,allow_nan=False)),.08)
        except Exception:
            clients.discard(ws)
            if guard.owner is ws: guard.disarm()

    async def broadcast(msg):
        await asyncio.gather(*(send(ws,msg) for ws in list(clients)))

    async def save_recording():
        nonlocal saving
        if legacy is None or not legacy.RECORDER.active or saving: return
        saving=True
        legacy.RECORDER.active=False
        # Compression can block for seconds; it must not block the heartbeat.
        try:
            if not legacy.RECORDER.ts_us:
                await broadcast({"type":"rec_status","recording":False,"raw_samples":0})
                return
            result=await asyncio.to_thread(legacy.RECORDER.stop_and_save)
            await broadcast(dict(result,recording=False))
        except Exception as exc:
            await broadcast({"type":"control_status","message":"NPZ save failed: "+str(exc)})
        finally: saving=False

    async def heartbeat():
        while True:
            now=time.monotonic()
            pkt=guard.packet(now)
            if legacy is not None:
                legacy.CMD_STATE.update(logging_state=1 if guard.running else 2,v_left=guard.left,v_right=guard.right)
                try: legacy.esp_sock.sendto(pkt,(args.esp_ip,legacy.ESP32_PORT))
                except OSError: guard.disarm()
                r=legacy.RECORDER
                if r.active and (guard.owner is None or now-r.t_start>=r.duration_s or guard.mode!=0):
                    guard.disarm()
                    asyncio.create_task(save_recording())
            await asyncio.sleep(.05)

    async def status_loop():
        while True:
            now=time.monotonic()
            await broadcast({"type":"control_status","protocol":1,"hardware":args.hardware,"armed":guard.owner is not None,"running":guard.running,"soft_stop":guard.stopped,"mode":guard.mode,"mode_pending":guard.mode_request!=255,"fresh":guard.fresh(now),"max_speed":MAX_SPEED})
            if legacy is not None and legacy.RECORDER.active:
                await broadcast(legacy.RECORDER.status_dict())
            await asyncio.sleep(.25)

    async def receive():
        # Source-filtered telemetry, bounded work per loop.
        if legacy is None: return
        last_diag_counter=None
        while True:
            for _ in range(32):
                try: data,addr=legacy.esp_sock.recvfrom(2048)
                except BlockingIOError: break
                if addr[0]!=args.esp_ip or len(data)<7 or data[0]!=0x5A or int.from_bytes(data[-2:],"little")!=legacy.crc16_ccitt(data[:-2]): continue
                p=data[5:-2]; t=data[1]
                if t==legacy.MSG_IMU_RAW and len(p)==412:
                    guard.tick(time.monotonic())
                    legacy.RECORDER.append_imu_batch(p,guard.left,guard.right,1 if guard.running else 2)
                elif t==legacy.MSG_POSE and len(p)==40:
                    _,x,y,z,yaw,pitch,roll,spd,slip=legacy.STRUCT_POSE.unpack(p)
                    await broadcast(dict(type="esp32_pose",x=x,y=y,z=z,yaw=yaw,pitch=pitch,roll=roll,speed=spd,slip=slip))
                elif t==legacy.MSG_TOF and len(p)==203:
                    v=legacy.STRUCT_TOF.unpack(p)
                    await broadcast(dict(type="esp32_tof",dist_mm=list(v[1:65]),status=list(v[65:129]),us100_mm=v[129],us100_temp=v[130]))
                elif t==legacy.MSG_SYS_DIAG and len(p)==196:
                    v=legacy.STRUCT_SYS_DIAG.unpack(p)
                    guard.diag(v[1],time.monotonic())
                    await broadcast(dict(type="esp32_sys_diag",mode2=v[1],run_state=v[2],surf_id=v[3],num_wheels=v[4],batt_v=v[5],ina_amps=list(v[6:10]),cur_ema=v[10],power_w=v[11],pcnt=list(v[12:16]),v_wheels=list(v[16:20]),v_tgt_l=v[20],v_tgt_r=v[21],pwm=list(v[22:26]),ax=v[26],ay=v[27],az=v[28],gx=v[29],gy=v[30],gz=v[31],imu_temp=v[32],rms_g=v[33],mx=v[34],my=v[35],mz=v[36],cue_yaw=v[37],cue_cur=v[38],cue_vib=v[39],slip=v[40],us100_mm=v[41],us100_temp=v[42],ina_mask=v[43],imu_ovf=v[44],i2c_err=v[45],rtt_us=v[50],sram_b=v[51],psram_b=v[52]))
            for _ in range(8):
                try: raw,addr=legacy.lf_sock.recvfrom(8192)
                except BlockingIOError: break
                if addr[0]!=args.luckfox_ip: continue
                try: msg=json.loads(raw)
                except (ValueError,UnicodeError): continue
                if isinstance(msg,dict) and msg.get("type")=="neuma_dual_telemetry":
                    counter=msg.get("rx_diag")
                    if type(counter) is int and counter>0 and counter!=last_diag_counter:
                        last_diag_counter=counter
                        guard.diag(msg.get("mode2"),time.monotonic())
                    await broadcast(msg)
            await asyncio.sleep(.005)

    async def handler(ws):
        clients.add(ws)
        await send(ws,{"type":"guard_hello","protocol":1,"hardware":args.hardware,"max_speed":MAX_SPEED})
        try:
            async for raw in ws:
                try: msg=json.loads(raw)
                except (ValueError,TypeError): guard.disarm() if guard.owner is ws else None; continue
                if not isinstance(msg,dict): continue
                t=msg.get("type"); now=time.monotonic()
                guard.tick(now)
                if t=="guard_arm":
                    token=guard.arm(ws,now)
                    await send(ws,{"type":"guard_armed","token":token,"granted":token is not None})
                elif t=="guard_disarm" and guard.owns(ws,msg.get("token")):
                    guard.disarm()
                elif t=="guard_stop":
                    guard.stop()
                    asyncio.create_task(save_recording())
                elif t=="guard_drive":
                    guard.command(ws,msg,now)
                elif t=="guard_mode":
                    if legacy is None or not legacy.RECORDER.active:
                        guard.select_mode(ws,msg.get("token"),msg.get("mode"),now)
                elif t=="guard_rec_start" and guard.owns(ws,msg.get("token")) and guard.mode==0 and guard.mode_request==255 and not guard.running and guard.fresh(now):
                    # Closed allowlists prevent directory traversal; dry-run never writes datasets.
                    surf=msg.get("surface"); loc=msg.get("location"); duration=msg.get("duration")
                    names=["tile","asphalt","gravel","grass","lifted"]
                    if legacy is not None and not saving and not legacy.RECORDER.active and type(surf) is int and 0<=surf<5 and loc in ("locA","locB") and type(duration) is int and duration in (10,30,60,120):
                        legacy.RECORDER.start(names[surf],surf,loc,MAX_SPEED,duration)
                        await broadcast(legacy.RECORDER.status_dict())
                    elif legacy is None:
                        await send(ws,{"type":"control_status","message":"Dry run: no NPZ written"})
                elif t=="guard_rec_stop" and guard.owns(ws,msg.get("token")):
                    guard.disarm()
                    asyncio.create_task(save_recording())
        finally:
            clients.discard(ws)
            if guard.owner is ws:
                guard.disarm()
                asyncio.create_task(save_recording())

    try:
        async with websockets.serve(handler,"127.0.0.1",args.port,max_size=32768,max_queue=16,ping_interval=10,origins=[None]):
            print(f"Guarded bridge localhost:{args.port} | {'HARDWARE ENABLED' if args.hardware else 'DRY RUN / NO UDP'}",flush=True)
            await asyncio.gather(heartbeat(),receive(),status_loop())
    finally:
        guard.disarm()
        if legacy is not None:
            try: legacy.esp_sock.sendto(guard.packet(time.monotonic()),(args.esp_ip,legacy.ESP32_PORT))
            except OSError: pass
            legacy.esp_sock.close(); legacy.lf_sock.close()

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--port",type=int,default=8766)
    p.add_argument("--hardware",action="store_true")
    p.add_argument("--esp-ip")
    p.add_argument("--luckfox-ip")
    args=p.parse_args()
    if args.hardware and not (args.esp_ip and args.luckfox_ip):
        p.error("--hardware requires explicit --esp-ip and --luckfox-ip")
    if args.hardware:
        try:
            args.esp_ip=str(ipaddress.IPv4Address(args.esp_ip))
            args.luckfox_ip=str(ipaddress.IPv4Address(args.luckfox_ip))
        except ValueError:
            p.error("hardware addresses must be literal IPv4 addresses")
    asyncio.run(serve(args))

if __name__=="__main__": main()
