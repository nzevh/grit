"""Common 2 kHz sample-continuity helpers for offline NEUMA preprocessing."""
import numpy as np


def contiguous_ranges(timestamps_us):
    """Yield half-open sample ranges; duplicates, reversal and gaps split ranges."""
    timestamps = np.asarray(timestamps_us)
    if timestamps.ndim != 1:
        raise ValueError("Expected one timestamp per sample")
    if not len(timestamps):
        return
    # Compare direction separately to reject unsigned wraparound.
    boundaries = np.flatnonzero(
        (timestamps[1:] <= timestamps[:-1]) |
        ((timestamps[1:] - timestamps[:-1]) != 500)
    ) + 1
    start = 0
    for end in [*boundaries, len(timestamps)]:
        yield start, int(end)
        start = int(end)
