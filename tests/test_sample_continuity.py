import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "luckfox_picopro/ml_suite"))
from sample_continuity import contiguous_ranges
from udp_logger_and_npz_converter import build_float32_windows_from_raw_imu

class ContinuityTests(unittest.TestCase):
    def test_gap_duplicate_and_reversal(self):
        ts = np.array([1000, 1500, 2500, 2500, 2000, 2500], dtype=np.uint64)
        self.assertEqual(list(contiguous_ranges(ts)), [(0, 2), (2, 3), (3, 4), (4, 6)])

    def test_filter_state_resets_on_gap(self):
        n = 384
        accel = np.vstack([np.ones((n,3)), np.zeros((n,3))]).astype(np.float32)
        ts = np.r_[np.arange(n)*500, np.arange(n)*500 + n*500 + 1000].astype(np.uint64)
        windows, stamps = build_float32_windows_from_raw_imu(accel, np.zeros(n*2), np.zeros(n*2), ts, np.zeros_like(accel))
        self.assertEqual(windows.shape, (4, 6, 256))
        np.testing.assert_array_equal(windows[2:, :3], 0)
        self.assertEqual(stamps[2], ts[n+255])

if __name__ == "__main__":
    unittest.main()
