"""Pure state machine for the dashboard's guarded bridge. No I/O."""
import math
import secrets
import struct

LEASE_S = 0.20
DIAG_S = 1.5
MAX_SPEED = 0.30  # conservative commissioning cap, below firmware 0.80 m/s
PAUSED = 2
NO_MODE = 255

class ControlGuard:
    def __init__(self, hardware=False):
        self.hardware = hardware
        self.owner = None
        self.token = None
        self.last = -1e9
        self.diag_at = -1e9
        self.mode = None
        self.mode_request = NO_MODE
        self.surface = 0
        self.stopped = False
        self.seq = -1
        self.left = self.right = 0.0
        self.running = False

    def diag(self, mode, now):
        if type(mode) is int and mode in (0, 1):
            self.mode, self.diag_at = mode, now
            if mode == self.mode_request:
                self.mode_request = NO_MODE

    def fresh(self, now):
        return not self.hardware or now - self.diag_at <= DIAG_S

    def arm(self, owner, now):
        self.tick(now)
        if self.owner is not None or self.stopped or not self.fresh(now):
            return None
        self.owner, self.token = owner, secrets.token_hex(16)
        self.last, self.seq = now, -1
        self.running = False
        self.left = self.right = 0.0
        return self.token

    def disarm(self):
        self.owner = self.token = None
        self.running = False
        self.left = self.right = 0.0
        self.mode_request = NO_MODE
        self.seq = -1

    def stop(self):
        self.disarm()
        self.stopped = True

    def owns(self, owner, token):
        return self.owner is owner and self.token is not None and token == self.token

    def tick(self, now):
        if self.owner is not None and (now - self.last > LEASE_S or not self.fresh(now)):
            self.disarm()
        return self.running

    def command(self, owner, msg, now):
        self.tick(now)
        if not self.owns(owner, msg.get("token")):
            return False
        seq = msg.get("seq")
        if type(seq) is not int or seq <= self.seq:
            self.disarm()
            return False
        fields = [msg.get("left"), msg.get("right")]
        if any(type(v) not in (float, int) or abs(v)>MAX_SPEED or not math.isfinite(v) for v in fields):
            self.disarm()
            return False
        if type(msg.get("deadman")) is not bool or type(msg.get("run")) is not bool:
            self.disarm()
            return False
        surface = msg.get("surface")
        if type(surface) is not int or not 0 <= surface <= 4:
            self.disarm()
            return False
        self.seq, self.last, self.surface = seq, now, surface
        self.running = msg["deadman"] and msg["run"] and self.mode_request == NO_MODE and self.mode in (0,1)
        self.left, self.right = fields if self.running else (0.0,0.0)
        return True

    def select_mode(self, owner, token, mode, now):
        self.tick(now)
        if not self.owns(owner, token) or self.running or type(mode) is not int or mode not in (0,1):
            return False
        self.mode_request = mode
        if not self.hardware:
            self.diag(mode, now)
        return True

    def packet(self, now):
        self.tick(now)
        # No remote clear-estop byte is ever sent. This is a soft-stop lease,
        # not a replacement for the physical E-stop.
        return struct.pack("<BBBffBB",0xA5,1 if self.running else PAUSED,self.surface,
                           self.left,self.right,self.mode_request,0)
