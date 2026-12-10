import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "luckfox_picopro/ml_suite"))
from telemetry_websocket_bridge import validated_command, SteeringAwareRecorder, crc16_ccitt

class ProtocolTests(unittest.TestCase):
    def test_arm_requires_paused_zero(self):
        self.assertEqual(validated_command({"logging_state": 2, "clear_estop": 0xA1})["clear_estop"], 0xA1)
        for cmd in ({"logging_state": 1, "clear_estop": 0xA1},
                    {"logging_state": 2, "clear_estop": 0xA1, "v_left": .1},
                    {"clear_estop": 0x5A}, {"v_left": float("nan")}, {"v_right": 1.0}):
            with self.assertRaises(ValueError):
                validated_command(cmd)

    def test_path_traversal_rejected(self):
        with self.assertRaises(ValueError):
            SteeringAwareRecorder().start("tile", 0, "../bad", .1, 10)

    def test_crc(self):
        self.assertEqual(crc16_ccitt(b"123456789"), 0x29B1)


class ArmHandshakeTests(unittest.TestCase):
    def setUp(self):
        import telemetry_websocket_bridge as bridge
        self.bridge = bridge
        bridge.disarm_commands()
        bridge.LAST_DIAG = 0
        bridge.LAST_DIAG_TS = None
        bridge.REPORTED_RUN_STATE = 0
        bridge.esp_sock = None

    def test_fresh_reported_pause_required_before_run(self):
        b = self.bridge
        run = b.validated_command({"logging_state": 1, "v_left": .2})
        arm = b.validated_command({"logging_state": 2, "clear_estop": 0xA1})
        b.handle_owner_command(arm, 1.0)
        self.assertFalse(b.ARM_REQUESTED)
        b.update_reported_state(100, 0, 1.0)
        b.handle_owner_command(arm, 1.1)
        b.handle_owner_command(run, 1.11)
        self.assertEqual(b.CMD_STATE["logging_state"], 2)
        b.update_reported_state(200, 2, 1.12)
        self.assertFalse(b.ARM_CONFIRMED)  # Arm packet not transmitted yet
        b.ARM_SENT = True
        b.update_reported_state(300, 2, 1.13)
        self.assertTrue(b.ARM_CONFIRMED)
        b.handle_owner_command(run, 1.14)
        self.assertEqual(b.CMD_STATE["logging_state"], 1)
        b.update_reported_state(400, 0, 1.15)
        self.assertFalse(b.ARM_CONFIRMED)
        self.assertEqual(b.CMD_STATE["logging_state"], 0)

    def test_clock_reversal_and_stale_diag_disarm(self):
        b = self.bridge
        b.update_reported_state(300, 0, 1)
        b.handle_owner_command(b.validated_command({"logging_state": 2,"clear_estop":0xA1}), 1)
        b.ARM_SENT = True
        b.update_reported_state(400, 2, 1.1)
        self.assertTrue(b.ARM_CONFIRMED)
        self.assertFalse(b.update_reported_state(50, 0, 1.2))
        self.assertFalse(b.ARM_CONFIRMED)
        self.assertFalse(b.telemetry_fresh(1.2))
        b.update_reported_state(100, 0, 2)
        b.handle_owner_command(b.validated_command({"logging_state":2,"clear_estop":0xA1}), 2.6)
        self.assertFalse(b.ARM_REQUESTED)

if __name__ == "__main__":
    unittest.main()
