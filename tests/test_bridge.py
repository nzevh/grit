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

if __name__ == "__main__":
    unittest.main()
