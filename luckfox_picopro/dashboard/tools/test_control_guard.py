import asyncio
import json
import struct
import subprocess
import sys
import time
import unittest
from pathlib import Path
import websockets
from control_guard import ControlGuard, LEASE_S

class GuardTest(unittest.TestCase):
    def setUp(self):
        self.g=ControlGuard()
        self.o=object()
        self.g.diag(1,0)
        self.token=self.g.arm(self.o,0)
        self.msg=dict(token=self.token,seq=1,left=.2,right=-.2,deadman=True,run=True,surface=0)

    def test_wire_and_expiry(self):
        self.assertTrue(self.g.command(self.o,self.msg,.01))
        p=struct.unpack("<BBBffBB",self.g.packet(.02))
        self.assertEqual((p[0],p[1],p[2],p[-2],p[-1]),(0xA5,1,0,255,0))
        self.assertAlmostEqual(p[3],.2)
        self.assertEqual(struct.unpack("<BBBffBB",self.g.packet(.01+LEASE_S+.001))[1:5],(2,0,0,0))
        self.assertIsNone(self.g.owner)

    def test_deadman_and_invalid(self):
        self.assertTrue(self.g.command(self.o,dict(self.msg,deadman=False),.01))
        self.assertFalse(self.g.running)
        self.assertFalse(self.g.command(self.o,dict(self.msg,seq=2,left=float("nan")),.02))
        self.assertIsNone(self.g.owner)

    def test_exclusive_replay_and_stop(self):
        self.assertIsNone(self.g.arm(object(),.01))
        self.assertFalse(self.g.command(object(),self.msg,.01))
        self.assertTrue(self.g.command(self.o,self.msg,.02))
        self.assertFalse(self.g.command(self.o,self.msg,.03))
        self.g.stop()
        self.assertIsNone(self.g.arm(self.o,.04))

    def test_mode_and_freshness(self):
        g=ControlGuard(True)
        self.assertIsNone(g.arm(self.o,0))
        g.diag(1,1)
        t=g.arm(self.o,1)
        self.assertTrue(g.select_mode(self.o,t,0,1.01))
        self.assertTrue(g.command(self.o,dict(self.msg,token=t),1.02))
        self.assertFalse(g.running)
        g.diag(0,1.03)
        self.assertTrue(g.command(self.o,dict(self.msg,token=t,seq=2),1.04))
        self.assertTrue(g.running)
        g.tick(3)
        self.assertIsNone(g.owner)

class LoopbackTest(unittest.IsolatedAsyncioTestCase):
    async def test_dry_run(self):
        proc=subprocess.Popen([sys.executable,str(Path(__file__).with_name("guarded_bridge.py")),"--port","18766"],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        try:
            for _ in range(50):
                try:
                    ws=await websockets.connect("ws://127.0.0.1:18766")
                    break
                except OSError:
                    await asyncio.sleep(.05)
            else: self.fail("bridge unavailable")
            async with ws:
                async def get(kind):
                    while True:
                        v=json.loads(await asyncio.wait_for(ws.recv(),2))
                        if v["type"]==kind: return v
                self.assertFalse((await get("guard_hello"))["hardware"])
                await ws.send(json.dumps({"type":"guard_arm"}))
                token=(await get("guard_armed"))["token"]
                self.assertTrue(token)
                await ws.send(json.dumps(dict(type="guard_drive",token=token,seq=1,deadman=True,run=True,surface=0,left=.2,right=.2)))
                await asyncio.sleep(.35)
                while True:
                    status=await get("control_status")
                    if not status["armed"]: break
                self.assertFalse(status["running"])
                await ws.send(json.dumps({"type":"guard_stop"}))
                await ws.send(json.dumps({"type":"guard_arm"}))
                self.assertFalse((await get("guard_armed"))["granted"])
        finally:
            proc.terminate()
            proc.communicate(timeout=5)

if __name__=="__main__": unittest.main()
