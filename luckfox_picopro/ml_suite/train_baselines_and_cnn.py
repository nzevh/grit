#!/usr/bin/env python3
"""
Project NEUMA — 6-Channel Steering-Conditioned Terrain Classification Training Suite.

Input Tensor: (1, 6, 1, 256)
  Ch 0: ax_hp        — 5 Hz 2nd-order Butterworth HPF X-acceleration (g)
  Ch 1: ay_hp        — 5 Hz 2nd-order Butterworth HPF Y-acceleration (g)
  Ch 2: az_hp        — 5 Hz 2nd-order Butterworth HPF Z-acceleration (g)
  Ch 3: mean_speed   — Mean wheel linear speed |v_L + v_R|/2 (m/s), constant over window
  Ch 4: current_ema  — Smoothed INA226 total motor current (A), constant over window
  Ch 5: abs_omega_z  — Mean |ω_z| yaw/steering angular rate (rad/s), constant over window

Anti-Leakage Protocol:
  - Trims 1.0 s (2,000 samples) from start and end of every run
  - Fits Z-score (mu, sigma) ONLY on training runs (never validation or held-out locB)
  - Groups CV strictly by run_id (StratifiedGroupKFold / GroupKFold)
  - Evaluates final metrics on physically separate held-out Location B (locB)
  - Reports Overall, Straight-Only, and Turning-Only Macro-F1 & confusion matrices
"""

import argparse
import glob
import json
import math
import os
import random
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy import signal, stats
from sample_continuity import contiguous_ranges
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import classification_report, confusion_matrix, f1_score
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVC

import torch
import torch.nn as nn
from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler

# ============================================================================
# CONSTANTS (Synchronized with ESP32-S3 & Luckfox C++20 Daemon)
# ============================================================================
SAMPLE_RATE_HZ  = 2000.0
HPF_CUTOFF_HZ   = 5.0
HPF_Q           = 0.70710678  # 1/sqrt(2) Butterworth
TRIM_SAMPLES    = 2000        # 1.0 s stripped off both ends of every run
WIN_LEN         = 256         # 128 ms @ 2 kHz
HOP_LEN         = 128         # 50% overlap (15.625 Hz)
NUM_CHANNELS    = 6
NUM_CLASSES     = 5
TRACK_WIDTH_M   = 0.145
TURN_OMEGA_THR  = 0.25        # rad/s threshold defining active steering/turning
TURN_VDIFF_THR  = 0.04        # m/s differential wheel speed threshold


CLASS_NAMES = ["tile", "asphalt", "gravel", "grass", "lifted"]
CHANNEL_NAMES = ["ax_hp", "ay_hp", "az_hp", "mean_speed", "current_ema", "abs_omega_z"]


def set_seed(seed: int = 42) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


# ============================================================================
# 1. EXACT ESP-DSP PARITY 5 HZ BUTTERWORTH HIGH-PASS FILTER
# ============================================================================
def esp_dsp_biquad_hpf_coeffs(fc_hz: float = HPF_CUTOFF_HZ,
                              fs_hz: float = SAMPLE_RATE_HZ,
                              q: float = HPF_Q) -> Tuple[np.ndarray, np.ndarray]:
    """Matches esp-dsp dsps_biquad_gen_hpf_f32(fc/fs, Q) exactly (Audio EQ Cookbook)."""
    w0 = 2.0 * math.pi * (fc_hz / fs_hz)
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * q)
    a0 = 1.0 + alpha
    b = np.array([
        ((1.0 + cos_w0) * 0.5) / a0,
        (-(1.0 + cos_w0)) / a0,
        ((1.0 + cos_w0) * 0.5) / a0,
    ], dtype=np.float64)
    a = np.array([
        1.0,
        (-2.0 * cos_w0) / a0,
        (1.0 - alpha) / a0,
    ], dtype=np.float64)
    return b, a


def apply_esp_dsp_hpf(x: np.ndarray) -> np.ndarray:
    b, a = esp_dsp_biquad_hpf_coeffs()
    return signal.lfilter(b, a, x.astype(np.float64)).astype(np.float32)


# ============================================================================
# 2. DATA LOADING & STEERING-AWARE 6-CHANNEL WINDOWING
# ============================================================================
@dataclass
class WindowDatasetArrays:
    X: np.ndarray            # (N, 6, 256) float32
    y: np.ndarray            # (N,) int64
    run_ids: np.ndarray      # (N,) str
    locations: np.ndarray    # (N,) str
    speeds: np.ndarray       # (N,) float32
    omega_z: np.ndarray      # (N,) float32 (mean |ω_z| per window)
    v_diff: np.ndarray       # (N,) float32 (mean |v_R - v_L| per window)
    is_turning: np.ndarray   # (N,) uint8   (1 = turning/steering, 0 = straight)


def _scalar_str(arr, default: str) -> str:
    if arr is None:
        return default
    v = arr.item() if isinstance(arr, np.ndarray) and arr.ndim == 0 else arr
    return str(v).strip()


def _infer_surface_id(d, fpath: Path) -> int:
    if "surface_id" in d:
        return int(np.asarray(d["surface_id"]).item())
    surf_name = _scalar_str(d["surface"], "").lower() if "surface" in d else ""
    text = f"{surf_name} {fpath.as_posix().lower()}"
    for idx, name in enumerate(CLASS_NAMES):
        if name in text:
            return idx
    raise ValueError(f"Cannot determine surface_id for {fpath}")


def _infer_location(d, fpath: Path) -> str:
    if "location" in d:
        value = _scalar_str(d["location"], "").lower()
        return {"loca": "locA", "locb": "locB", "bench": "bench"}.get(value, value)
    p = fpath.as_posix().lower()
    if "locb" in p or "loc_b" in p:
        return "locB"
    if "bench" in p:
        return "bench"
    return "locA"


def load_all_runs(data_dir: Path, trim_samples: int = TRIM_SAMPLES) -> WindowDatasetArrays:
    npz_files = sorted(glob.glob(str(data_dir / "**" / "*.npz"), recursive=True))
    if not npz_files:
        raise FileNotFoundError(f"No .npz files found under {data_dir}")

    X_list, y_list = [], []
    run_list, loc_list, spd_list = [], [], []
    omega_list, vdiff_list, turn_list = [], [], []

    for fp_str in npz_files:
        fp = Path(fp_str)
        with np.load(fp, allow_pickle=False) as d:

            if "synthetic" in d and bool(d["synthetic"]):
                print(f"[WARN] Skipping synthetic run {fp.name}")
                continue
            surf_id = _infer_surface_id(d, fp)
            if not 0 <= surf_id < 5:
                continue
            loc = _infer_location(d, fp)
            run_id = _scalar_str(d["run_id"], fp.stem) if "run_id" in d else fp.stem
            tgt_speed = float(np.asarray(d["target_speed_m_s"]).item()) if "target_speed_m_s" in d else float("nan")

            # Case 1: Raw 2 kHz time-series .npz (from telemetry_websocket_bridge.py or udp_logger)
            if "ax_g" in d and "ay_g" in d and "az_g" in d:
                ax_raw = np.asarray(d["ax_g"], dtype=np.float32)
                ay_raw = np.asarray(d["ay_g"], dtype=np.float32)
                az_raw = np.asarray(d["az_g"], dtype=np.float32)
                n_total = len(ax_raw)
                if n_total < WIN_LEN + 64:
                    print(f"[WARN] Skipping too-short run {fp.name} ({n_total} samples)")
                    continue

                required = ("timestamp_us", "v_left_m_s", "v_right_m_s", "current_ema_a", "gz_rad_s")
                if not all(k in d for k in required):
                    print(f"[WARN] Missing measured 6-channel context in {fp.name}; skipping")
                    continue
                ts = np.asarray(d["timestamp_us"])
                v_left = np.asarray(d["v_left_m_s"], dtype=np.float32)
                v_right = np.asarray(d["v_right_m_s"], dtype=np.float32)
                cur_ema = np.asarray(d["current_ema_a"], dtype=np.float32)
                gz = np.asarray(d["gz_rad_s"], dtype=np.float32)
                arrays = (ts, ax_raw, ay_raw, az_raw, v_left, v_right, cur_ema, gz)
                if any(arr.shape != (n_total,) or not np.isfinite(arr).all() for arr in arrays):
                    print(f"[WARN] Invalid raw array shape or value in {fp.name}; skipping")
                    continue
                ax_hp, ay_hp, az_hp = (np.empty(n_total, dtype=np.float32) for _ in range(3))
                ranges = list(contiguous_ranges(ts))
                for first, last in ranges:
                    for src, dst in ((ax_raw, ax_hp), (ay_raw, ay_hp), (az_raw, az_hp)):
                        dst[first:last] = apply_esp_dsp_hpf(src[first:last])

                cmd_vl = np.asarray(d["cmd_v_left_m_s"], dtype=np.float32) if "cmd_v_left_m_s" in d else v_left
                cmd_vr = np.asarray(d["cmd_v_right_m_s"], dtype=np.float32) if "cmd_v_right_m_s" in d else v_right
                turn_arr = np.asarray(d["is_turning"], dtype=np.uint8) if "is_turning" in d else None

                optional = (cmd_vl, cmd_vr) + ((turn_arr,) if turn_arr is not None else ())
                if any(arr.shape != (n_total,) or not np.isfinite(arr).all() for arr in optional):
                    continue

                # Trim 1.0 s from both ends if run is long enough; otherwise trim 10%
                trim = trim_samples if n_total > (2 * trim_samples + WIN_LEN * 2) else min(256, n_total // 10)
                s_idx = trim
                e_idx = n_total - trim

                # Match firmware hop boundaries after every discontinuity; skip HPF startup.
                starts = (start for first, last in ranges
                          for start in range(first + HOP_LEN * math.ceil((max(first + 2000, s_idx) - first) / HOP_LEN),
                                             min(last, e_idx)-WIN_LEN+1, HOP_LEN))
                for start in starts:
                    end = start + WIN_LEN
                    mean_spd = float(abs(0.5 * (v_left[end-1] + v_right[end-1])))
                    mean_cur = float(cur_ema[end-1])
                    mean_abs_gz = float(np.mean(np.abs(gz[end-HOP_LEN:end])))
                    mean_vdiff = float(np.mean(np.abs(v_right[start:end] - v_left[start:end])))
                    mean_cmd_vdiff = float(np.mean(np.abs(cmd_vr[start:end] - cmd_vl[start:end])))

                    if turn_arr is not None:
                        turning_flag = 1 if (np.mean(turn_arr[start:end]) >= 0.30 or mean_abs_gz > TURN_OMEGA_THR) else 0
                    else:
                        turning_flag = 1 if (mean_abs_gz > TURN_OMEGA_THR or mean_cmd_vdiff > TURN_VDIFF_THR) else 0

                    win = np.empty((NUM_CHANNELS, WIN_LEN), dtype=np.float32)
                    win[0] = ax_hp[start:end]
                    win[1] = ay_hp[start:end]
                    win[2] = az_hp[start:end]
                    win[3] = mean_spd
                    win[4] = mean_cur
                    win[5] = mean_abs_gz

                    X_list.append(win)
                    y_list.append(surf_id)
                    run_list.append(run_id)
                    loc_list.append(loc)
                    spd_list.append(tgt_speed if math.isfinite(tgt_speed) else mean_spd)
                    omega_list.append(mean_abs_gz)
                    vdiff_list.append(mean_vdiff)
                    turn_list.append(turning_flag)

            # Case 2: Pre-windowed .npz (legacy synthetic generator with 'windows' shape (M, 5/6, 256))
            elif "windows" in d:
                wins = np.asarray(d["windows"], dtype=np.float32)
                labels = np.asarray(d["labels"], dtype=np.int64) if "labels" in d else np.full(len(wins), surf_id, dtype=np.int64)
                if wins.ndim != 3 or wins.shape[1:] != (NUM_CHANNELS, WIN_LEN) or labels.shape != (len(wins),):
                    print(f"[WARN] Invalid window/label shape in {fp.name}; skipping")
                    continue
                for i in range(len(wins)):
                    w = wins[i]
                    if w.shape != (NUM_CHANNELS, WIN_LEN) or not np.isfinite(w).all() or not 0 <= labels[i] < 5:
                        continue
                    w6 = w
                    abs_gz = float(np.mean(np.abs(w6[5])))
                    X_list.append(w6)
                    y_list.append(int(labels[i]))
                    run_list.append(run_id)
                    loc_list.append(loc)
                    spd_list.append(float(np.mean(w6[3])))
                    omega_list.append(abs_gz)
                    vdiff_list.append(abs_gz * TRACK_WIDTH_M)
                    turn_list.append(1 if abs_gz > TURN_OMEGA_THR else 0)

    if not X_list:
        raise RuntimeError(f"Loaded 0 valid 256-sample windows from {data_dir}")

    return WindowDatasetArrays(
        X=np.stack(X_list, axis=0),
        y=np.asarray(y_list, dtype=np.int64),
        run_ids=np.asarray(run_list),
        locations=np.asarray(loc_list),
        speeds=np.asarray(spd_list, dtype=np.float32),
        omega_z=np.asarray(omega_list, dtype=np.float32),
        v_diff=np.asarray(vdiff_list, dtype=np.float32),
        is_turning=np.asarray(turn_list, dtype=np.uint8),
    )


# ============================================================================
# 3. ANTI-LEAKAGE LOCATION & RUN SPLITTING + Z-SCORE FIT ON TRAIN ONLY
# ============================================================================
def split_train_val_test(ds: WindowDatasetArrays, seed: int = 42) -> Tuple[np.ndarray, np.ndarray, np.ndarray, str]:
    """
    Holds out 'locB' completely for test (plus 20% of 'bench' lifted runs so all 5 classes
    appear in the test set). Inside train/val, splits strictly by run_id.
    If no 'locB' runs exist yet, falls back to stratified run-grouped 70/15/15 split.
    """
    has_loc_b = np.any(ds.locations == "locB")
    rng = np.random.default_rng(seed)

    if has_loc_b:
        test_mask = np.isin(ds.run_ids, np.unique(ds.run_ids[ds.locations == "locB"]))
        # Include 20% of held-out lifted-wheel runs (location=='bench') in test if lifted has no locB
        lifted_test_exists = np.any(test_mask & (ds.y == 4))
        if not lifted_test_exists:
            lifted_runs = np.unique(ds.run_ids[(ds.y == 4) & (ds.locations == "bench")])
            if len(lifted_runs) >= 2:
                n_hold = max(1, len(lifted_runs) // 5)
                hold_runs = rng.choice(lifted_runs, size=n_hold, replace=False)
                test_mask = test_mask | np.isin(ds.run_ids, hold_runs)

        trainval_idx = np.where(~test_mask)[0]
        test_idx = np.where(test_mask)[0]
        split_mode = "HELD_OUT_LOC_B"
    else:
        print("[WARN] No 'locB' runs found — falling back to run-grouped 70/15/15 split (record locB for final thesis eval).")
        test_runs = []
        for cls in np.unique(ds.y):
            cls_runs = np.unique(ds.run_ids[ds.y == cls])
            rng.shuffle(cls_runs)
            n_t = max(1, int(round(0.20 * len(cls_runs)))) if len(cls_runs) >= 3 else 0
            test_runs.extend(cls_runs[:n_t])
        test_mask = np.isin(ds.run_ids, test_runs)
        trainval_idx = np.where(~test_mask)[0]
        test_idx = np.where(test_mask)[0]
        split_mode = "RUN_GROUPED_FALLBACK"

    # Split trainval_idx into train / val strictly by run_id per class
    val_runs = []
    for cls in np.unique(ds.y[trainval_idx]):
        cls_runs = np.unique(ds.run_ids[trainval_idx][ds.y[trainval_idx] == cls])
        rng.shuffle(cls_runs)
        if len(cls_runs) >= 2:
            n_v = max(1, int(round(0.20 * len(cls_runs))))
            val_runs.extend(cls_runs[:n_v])

    val_mask = np.isin(ds.run_ids[trainval_idx], val_runs)
    val_idx = trainval_idx[val_mask]
    train_idx = trainval_idx[~val_mask]

    # Strict anti-leakage assertion: zero run_id overlap across splits
    assert len(set(ds.run_ids[train_idx]) & set(ds.run_ids[val_idx])) == 0, "LEAKAGE: train & val share run_id!"
    assert len(set(ds.run_ids[train_idx]) & set(ds.run_ids[test_idx])) == 0, "LEAKAGE: train & test share run_id!"
    assert not set(ds.run_ids[val_idx]) & set(ds.run_ids[test_idx]), "LEAKAGE: val & test share run_id!"
    if min(len(train_idx), len(val_idx), len(test_idx)) == 0:
        raise ValueError("Insufficient independent runs for train/validation/test")
    for split_name, indices in (("train", train_idx), ("validation", val_idx), ("test", test_idx)):
        missing = sorted(set(range(NUM_CLASSES)) - set(ds.y[indices]))
        if split_name == "train" and missing:
            raise ValueError(f"Training split lacks classes: {missing}; collect independent labelled runs")
        if missing:
            print(f"[WARN] {split_name} lacks classes {missing}; macro-F1 includes zero scores for absent classes")
    return train_idx, val_idx, test_idx, split_mode


def fit_zscore(X_train: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Computes per-channel mean & std strictly on X_train (N, C, 256)."""
    mu = X_train.mean(axis=(0, 2)).astype(np.float32)
    sd = X_train.std(axis=(0, 2)).astype(np.float32)
    sd = np.maximum(sd, 1e-4)  # Guard against constant channels
    return mu, sd


def apply_zscore(X: np.ndarray, mu: np.ndarray, sd: np.ndarray) -> np.ndarray:
    return ((X - mu[None, :, None]) / sd[None, :, None]).astype(np.float32)


# ============================================================================
# 4. CLASSICAL BASELINES: 34-FEATURE VECTOR (TIME + FFT + SPEED + CUR + STEER)
# ============================================================================
def extract_classical_features(ds: WindowDatasetArrays, indices: np.ndarray) -> np.ndarray:
    """
    34 features per window:
      - Per vibration axis (ax_hp, ay_hp, az_hp): RMS, std, skew, kurtosis, crest, ZCR, 4 FFT bands (10 * 3 = 30)
      - Proprioceptive & Steering context: mean_speed, current_ema, mean_abs_omega_z, mean_abs_v_diff (4)
    """
    X = ds.X[indices]
    vdiff = ds.v_diff[indices]
    freqs = np.fft.rfftfreq(WIN_LEN, d=1.0 / SAMPLE_RATE_HZ)
    bands = [(5.0, 40.0), (40.0, 120.0), (120.0, 250.0), (250.0, 500.0)]
    band_masks = [(freqs >= lo) & (freqs < hi) for lo, hi in bands]

    feats = np.empty((len(indices), 34), dtype=np.float32)
    for i in range(len(indices)):
        row = []
        for c in range(3):
            sig = X[i, c]
            rms = float(np.sqrt(np.mean(sig * sig)) + 1e-8)
            sd = float(np.std(sig))
            sk = float(stats.skew(sig)) if sd > 1e-6 else 0.0
            ku = float(stats.kurtosis(sig)) if sd > 1e-6 else 0.0
            crest = float(np.max(np.abs(sig)) / rms)
            zcr = float(np.mean(sig[:-1] * sig[1:] < 0.0))
            psd = np.abs(np.fft.rfft(sig * np.hanning(WIN_LEN))) ** 2
            psd_sum = float(np.sum(psd) + 1e-12)
            band_pows = [float(np.sum(psd[m]) / psd_sum) for m in band_masks]
            row.extend([rms, sd, sk, ku, crest, zcr, *band_pows])
        row.extend([
            float(X[i, 3, 0]),    # mean_speed
            float(X[i, 4, 0]),    # current_ema
            float(X[i, 5, 0]),    # abs_omega_z (steering rate)
            float(vdiff[i]),      # |v_R - v_L| (differential steering slip proxy)
        ])
        feats[i] = row
    return np.nan_to_num(feats, nan=0.0, posinf=0.0, neginf=0.0)


def evaluate_predictions(y_true: np.ndarray, y_pred: np.ndarray, is_turning: np.ndarray, name: str) -> Dict:
    overall_f1 = float(f1_score(y_true, y_pred, labels=list(range(NUM_CLASSES)), average="macro", zero_division=0))
    straight_mask = (is_turning == 0)
    turning_mask = (is_turning == 1)

    straight_f1 = float(f1_score(y_true[straight_mask], y_pred[straight_mask], labels=list(range(NUM_CLASSES)), average="macro", zero_division=0)) if np.any(straight_mask) else None
    turning_f1 = float(f1_score(y_true[turning_mask], y_pred[turning_mask], labels=list(range(NUM_CLASSES)), average="macro", zero_division=0)) if np.any(turning_mask) else None
    cm = confusion_matrix(y_true, y_pred, labels=list(range(NUM_CLASSES))).tolist()

    s_str = f"{straight_f1:.4f}" if straight_f1 is not None else "N/A"
    t_str = f"{turning_f1:.4f}" if turning_f1 is not None else "N/A"
    print(f"  [{name:<22}] Overall F1={overall_f1:.4f} | Straight F1={s_str} ({int(straight_mask.sum())}) | Turning F1={t_str} ({int(turning_mask.sum())})")

    return {
        "overall_macro_f1": overall_f1,
        "straight_macro_f1": straight_f1,
        "turning_macro_f1": turning_f1,
        "n_straight": int(straight_mask.sum()),
        "n_turning": int(turning_mask.sum()),
        "confusion_matrix": cm,
        "class_support": np.bincount(y_true, minlength=NUM_CLASSES).tolist(),
    }


def run_classical_baselines(ds: WindowDatasetArrays, train_idx: np.ndarray,
                            val_idx: np.ndarray, test_idx: np.ndarray) -> Dict:
    print("\n=== Experiment 1A: Classical Baselines (34-Feature RF & RBF SVM) ===")
    tr_full = np.concatenate([train_idx, val_idx])
    F_tr = extract_classical_features(ds, tr_full)
    y_tr = ds.y[tr_full]
    F_te = extract_classical_features(ds, test_idx)
    y_te = ds.y[test_idx]
    turn_te = ds.is_turning[test_idx]

    # GroupKFold CV inside train+val
    n_groups = len(np.unique(ds.run_ids[tr_full]))
    n_splits = min(5, max(2, n_groups))
    gkf = GroupKFold(n_splits=n_splits)

    rf_cv_scores, svm_cv_scores = [], []
    for g_tr, g_va in gkf.split(F_tr, y_tr, groups=ds.run_ids[tr_full]):
        rf_g = RandomForestClassifier(n_estimators=200, class_weight="balanced", random_state=42, n_jobs=-1)
        rf_g.fit(F_tr[g_tr], y_tr[g_tr])
        rf_cv_scores.append(f1_score(y_tr[g_va], rf_g.predict(F_tr[g_va]), labels=list(range(NUM_CLASSES)), average="macro", zero_division=0))

        if len(np.unique(y_tr[g_tr])) < 2:
            continue
        svm_g = make_pipeline(StandardScaler(), SVC(kernel="rbf", C=3.0, class_weight="balanced"))
        svm_g.fit(F_tr[g_tr], y_tr[g_tr])
        svm_cv_scores.append(f1_score(y_tr[g_va], svm_g.predict(F_tr[g_va]), labels=list(range(NUM_CLASSES)), average="macro", zero_division=0))

    rf = RandomForestClassifier(n_estimators=200, class_weight="balanced", random_state=42, n_jobs=-1)
    rf.fit(F_tr, y_tr)
    rf_res = evaluate_predictions(y_te, rf.predict(F_te), turn_te, "RandomForest (34-feat)")
    rf_res["group_cv_f1_mean"] = float(np.mean(rf_cv_scores))

    svm = make_pipeline(StandardScaler(), SVC(kernel="rbf", C=3.0, class_weight="balanced"))
    svm.fit(F_tr, y_tr)
    svm_res = evaluate_predictions(y_te, svm.predict(F_te), turn_te, "RBF-SVM (34-feat)")
    svm_res["group_cv_f1_mean"] = float(np.mean(svm_cv_scores)) if svm_cv_scores else None

    return {"random_forest": rf_res, "rbf_svm": svm_res}


# ============================================================================
# 5. PYTORCH 1xK CONV2D CNN (100% NATIVE RV1106 RKNPU2 EXECUTION)
# ============================================================================
class TerrainCNN(nn.Module):
    """
    Hardware-friendly 4D (1, C, 1, 256) CNN with (1, K) Conv2d kernels.
    Zero Reshape/Transpose CPU fallback on Rockchip RV1106 RKNPU2.
    """
    def __init__(self, in_channels: int = NUM_CHANNELS, num_classes: int = NUM_CLASSES, dropout: float = 0.20):
        super().__init__()
        self.features = nn.Sequential(
            # Block 1: (1, C, 1, 256) -> (1, 16, 1, 128)
            nn.Conv2d(in_channels, 16, kernel_size=(1, 7), stride=(1, 2), padding=(0, 3), bias=False),
            nn.BatchNorm2d(16),
            nn.ReLU(inplace=True),
            # Block 2: (1, 16, 1, 128) -> (1, 32, 1, 64)
            nn.Conv2d(16, 32, kernel_size=(1, 5), stride=(1, 2), padding=(0, 2), bias=False),
            nn.BatchNorm2d(32),
            nn.ReLU(inplace=True),
            # Block 3: (1, 32, 1, 64) -> (1, 64, 1, 32)
            nn.Conv2d(32, 64, kernel_size=(1, 3), stride=(1, 2), padding=(0, 1), bias=False),
            nn.BatchNorm2d(64),
            nn.ReLU(inplace=True),
            # Global Average Pool: (1, 64, 1, 32) -> (1, 64, 1, 1)
            nn.AdaptiveAvgPool2d((1, 1)),
        )
        self.dropout = nn.Dropout(p=dropout)
        self.classifier = nn.Linear(64, num_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.features(x)
        x = torch.flatten(x, 1)
        x = self.dropout(x)
        return self.classifier(x)


class ProprioceptiveDataset(Dataset):
    """Applies steering-aware time-series augmentations on normalized (C, 256) windows."""
    def __init__(self, X_norm: np.ndarray, y: np.ndarray, augment: bool = False):
        self.X = X_norm
        self.y = y
        self.augment = augment

    def __len__(self) -> int:
        return len(self.y)

    def __getitem__(self, idx: int):
        x = self.X[idx].copy()  # (C, 256)
        if self.augment:
            # 1. Circular time shift on vibration axes (Ch 0..2)
            shift = np.random.randint(0, WIN_LEN)
            x[:3] = np.roll(x[:3], shift, axis=1)
            # 2. Random amplitude gain scaling on vibration axes [0.85, 1.15]
            gain = np.random.uniform(0.85, 1.15)
            x[:3] *= gain
            # 3. Additive Gaussian sensor noise on vibration axes
            x[:3] += np.random.normal(0.0, 0.04, size=x[:3].shape).astype(np.float32)
            # 4. Small jitter on scalar context channels (speed, current, |ωz| steering)
            for c in range(3, x.shape[0]):
                x[c] += float(np.random.normal(0.0, 0.03))
            # 5. Random sign flip on lateral acceleration ay_hp (left-turn <-> right-turn symmetry!)
            if np.random.rand() < 0.5:
                x[1] = -x[1]

        # Format as 4D (C, 1, 256) -> DataLoader batches to (B, C, 1, 256)
        return torch.from_numpy(x[:, None, :]), torch.tensor(self.y[idx], dtype=torch.long)


def build_balanced_sampler(y: np.ndarray, is_turning: np.ndarray) -> WeightedRandomSampler:
    """Balances BOTH terrain classes and Straight-vs-Turning strata during mini-batch sampling."""
    strata = y * 2 + is_turning.astype(np.int64)
    counts = np.bincount(strata, minlength=NUM_CLASSES * 2).astype(np.float64)
    inv_w = np.divide(1.0, counts, out=np.zeros_like(counts), where=counts > 0)
    sample_weights = inv_w[strata]
    return WeightedRandomSampler(
        weights=torch.from_numpy(sample_weights).double(),
        num_samples=len(y),
        replacement=True,
    )


def train_cnn_model(
    X_tr: np.ndarray, y_tr: np.ndarray, turn_tr: np.ndarray,
    X_va: np.ndarray, y_va: np.ndarray,
    X_te: np.ndarray, y_te: np.ndarray, turn_te: np.ndarray,
    channel_indices: List[int],
    label: str,
    epochs: int = 45,
    batch_size: int = 64,
    lr: float = 1.2e-3,
    patience: int = 12,
    device: torch.device = torch.device("cpu"),
) -> Tuple[TerrainCNN, Dict, np.ndarray, np.ndarray]:
    X_tr_c = X_tr[:, channel_indices, :]
    X_va_c = X_va[:, channel_indices, :]
    X_te_c = X_te[:, channel_indices, :]

    mu, sd = fit_zscore(X_tr_c)
    X_tr_n = apply_zscore(X_tr_c, mu, sd)
    X_va_n = apply_zscore(X_va_c, mu, sd)
    X_te_n = apply_zscore(X_te_c, mu, sd)

    train_ds = ProprioceptiveDataset(X_tr_n, y_tr, augment=True)
    val_ds = ProprioceptiveDataset(X_va_n, y_va, augment=False)
    test_ds = ProprioceptiveDataset(X_te_n, y_te, augment=False)

    sampler = build_balanced_sampler(y_tr, turn_tr)
    train_loader = DataLoader(train_ds, batch_size=batch_size, sampler=sampler, drop_last=False)
    val_loader = DataLoader(val_ds, batch_size=256, shuffle=False)
    test_loader = DataLoader(test_ds, batch_size=256, shuffle=False)

    model = TerrainCNN(in_channels=len(channel_indices), num_classes=NUM_CLASSES, dropout=0.20).to(device)
    criterion = nn.CrossEntropyLoss(label_smoothing=0.05)
    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=3e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs)

    best_val_f1 = -1.0
    best_state = None
    no_improve = 0

    for ep in range(1, epochs + 1):
        model.train()
        for xb, yb in train_loader:
            xb, yb = xb.to(device), yb.to(device)
            optimizer.zero_grad(set_to_none=True)
            loss = criterion(model(xb), yb)
            loss.backward()
            optimizer.step()
        scheduler.step()

        # Validation on run-grouped val set
        model.eval()
        va_preds, va_targets = [], []
        with torch.no_grad():
            for xb, yb in val_loader:
                logits = model(xb.to(device))
                va_preds.append(logits.argmax(dim=1).cpu().numpy())
                va_targets.append(yb.numpy())
        va_f1 = f1_score(np.concatenate(va_targets), np.concatenate(va_preds), labels=list(range(NUM_CLASSES)), average="macro", zero_division=0)

        if va_f1 > best_val_f1:
            best_val_f1 = va_f1
            best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
            no_improve = 0
        else:
            no_improve += 1
            if no_improve >= patience:
                break

    if best_state is not None:
        model.load_state_dict(best_state)

    # Final Evaluation on held-out test set
    model.eval()
    te_preds, te_targets = [], []
    with torch.no_grad():
        for xb, yb in test_loader:
            logits = model(xb.to(device))
            te_preds.append(logits.argmax(dim=1).cpu().numpy())
            te_targets.append(yb.numpy())
    y_pred = np.concatenate(te_preds)
    y_true = np.concatenate(te_targets)

    metrics = evaluate_predictions(y_true, y_pred, turn_te, label)
    metrics["best_val_macro_f1"] = float(best_val_f1)
    return model.cpu(), metrics, mu, sd


# ============================================================================
# 6. EXPORT ONNX, 250 STRATIFIED CALIB WINDOWS & ESP32-S3 6-CH C++ HEADER
# ============================================================================
def export_artifacts(
    model: TerrainCNN,
    X_train_norm: np.ndarray,
    y_train: np.ndarray,
    turn_train: np.ndarray,
    mu: np.ndarray,
    sd: np.ndarray,
    out_dir: Path,
    num_calib: int = 250,
) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    calib_dir = out_dir / "rknn_calib"
    calib_dir.mkdir(parents=True, exist_ok=True)

    # 1. Save PyTorch checkpoint
    pt_path = out_dir / "terrain_cnn_6ch.pt"
    torch.save({
        "state_dict": model.state_dict(),
        "in_channels": NUM_CHANNELS,
        "num_classes": NUM_CLASSES,
        "channel_mean": mu,
        "channel_std": sd,
        "class_names": CLASS_NAMES,
    }, pt_path)

    # 2. Export static FP32 ONNX (opset 12 — maximally compatible with RKNN-Toolkit2 v2.x)
    model.eval()
    onnx_path = out_dir / "terrain_cnn.onnx"
    dummy = torch.randn(1, NUM_CHANNELS, 1, WIN_LEN, dtype=torch.float32)
    torch.onnx.export(
        model,
        dummy,
        str(onnx_path),
        input_names=["input"],
        output_names=["logits"],
        opset_version=12,
        do_constant_folding=True,
    )
    print(f"[EXPORT] ONNX saved -> {onnx_path} (shape: 1x{NUM_CHANNELS}x1x{WIN_LEN})")

    # 3. Export >= 250 stratified calibration windows (all classes + straight + turning)
    rng = np.random.default_rng(42)
    chosen = []
    strata = y_train * 2 + turn_train.astype(np.int64)
    active_strata = [s for s in range(NUM_CLASSES * 2) if np.any(strata == s)]
    per_stratum = max(1, math.ceil(num_calib / len(active_strata)))

    for s in active_strata:
        idx_s = np.where(strata == s)[0]
        take = min(len(idx_s), per_stratum)
        chosen.extend(rng.choice(idx_s, size=take, replace=False).tolist())

    if len(chosen) < min(num_calib, len(X_train_norm)):
        rem = list(set(range(len(X_train_norm))) - set(chosen))
        need = min(len(rem), num_calib - len(chosen))
        chosen.extend(rng.choice(rem, size=need, replace=False).tolist())

    # Avoid truncating the last class when quotas round up.
    rng.shuffle(chosen)
    chosen = chosen[:num_calib]
    calib_txt = calib_dir / "calib_dataset.txt"
    with open(calib_txt, "w", encoding="utf-8") as f:
        for i, idx in enumerate(chosen):
            # Save as (1, 6, 1, 256) float32 NCHW for RKNN-Toolkit2 PTQ calibration
            npy_path = calib_dir / f"win_{i:04d}.npy"
            np.save(npy_path, X_train_norm[idx][None, :, None, :].astype(np.float32))
            f.write(f"{npy_path.resolve()}\n")
    print(f"[EXPORT] {len(chosen)} stratified calibration windows -> {calib_txt}")

    # 4. Estimate symmetric 99.9th-percentile INT8 input scale & write ESP32-S3 header
    #    Provisional only: exact RKNN native input metadata must replace this estimate.
    abs_p999 = float(np.percentile(np.abs(X_train_norm[chosen]), 99.9))
    est_scale = max(abs_p999 / 127.0, 1e-3)
    est_zp = 0

    hdr_path = out_dir / "model_calib_constants.hpp"
    mu_str = ", ".join(f"{float(v):.6f}f" for v in mu)
    sd_str = ", ".join(f"{float(v):.6f}f" for v in sd)
    hdr_text = f"""#pragma once
#include <cstdint>

namespace robot::ml {{
// Auto-generated by train_baselines_and_cnn.py (6-Channel Steering-Conditioned CNN)
// Channels: [0]=ax_hp, [1]=ay_hp, [2]=az_hp, [3]=mean_speed, [4]=current_ema, [5]=abs_omega_z
inline constexpr int    kNumInputChannels = {NUM_CHANNELS};
inline constexpr float  kChannelMean[{NUM_CHANNELS}]   = {{{mu_str}}};
inline constexpr float  kChannelStd[{NUM_CHANNELS}]    = {{{sd_str}}};
inline constexpr float  kInputScale       = {est_scale:.6f}f;
inline constexpr int8_t kInputZeroPoint   = {est_zp};
}} // namespace robot::ml
"""
    hdr_path.write_text(hdr_text, encoding="utf-8")
    print(f"[EXPORT] PROVISIONAL ESP32-S3 header -> {hdr_path}; replace estimated scale/zp with exact RKNN native input metadata before deployment")


# ============================================================================
# 7. MAIN PIPELINE (EXP 1, EXP 2 ABLATION, EXP 3 SPEED ROBUSTNESS)
# ============================================================================
def main() -> None:
    parser = argparse.ArgumentParser(description="Project NEUMA 6-Channel Steering-Aware Terrain Classifier Trainer")
    parser.add_argument("--data-dir", type=Path, default=Path("./dataset_npz"), help="Directory of Mode 1 .npz runs")
    parser.add_argument("--out-dir", type=Path, default=Path("./artifacts"), help="Output directory for ONNX, calib & header")
    parser.add_argument("--epochs", type=int, default=45)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--lr", type=float, default=1.2e-3)
    parser.add_argument("--skip-ablation", action="store_true", help="Skip Exp 2 (3/4/5/6-ch ablation)")
    parser.add_argument("--skip-speed-exp", action="store_true", help="Skip Exp 3 (unseen speed robustness)")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    if args.epochs <= 0 or args.batch_size <= 0 or not math.isfinite(args.lr) or args.lr <= 0:
        parser.error("epochs, batch size and learning rate must be positive")
    set_seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[NEUMA TRAIN] Device: {device} | Loading runs from: {args.data_dir}")

    ds = load_all_runs(args.data_dir)
    n_runs = len(np.unique(ds.run_ids))
    turn_pct = 100.0 * float(np.mean(ds.is_turning))
    print(f"[DATASET] {len(ds.y):,} windows from {n_runs} runs | Steering/Turning windows: {turn_pct:.1f}%")
    for c, name in enumerate(CLASS_NAMES):
        cnt = int(np.sum(ds.y == c))
        t_cnt = int(np.sum((ds.y == c) & (ds.is_turning == 1)))
        print(f"   Class {c} ({name:<8}): {cnt:6d} windows ({t_cnt:5d} turning)")

    train_idx, val_idx, test_idx, split_mode = split_train_val_test(ds, seed=args.seed)
    print(f"[SPLIT] Mode={split_mode} | Train={len(train_idx):,} | Val={len(val_idx):,} | Test={len(test_idx):,}")

    report: Dict = {
        "split_mode": split_mode,
        "seed": args.seed,
        "split_run_ids": {name: sorted(set(ds.run_ids[idx].tolist())) for name, idx in (("train", train_idx), ("validation", val_idx), ("test", test_idx))},
        "num_channels": NUM_CHANNELS,
        "channel_names": CHANNEL_NAMES,
        "total_windows": int(len(ds.y)),
        "total_runs": int(n_runs),
        "turning_window_pct": round(turn_pct, 2),
    }

    # --- Experiment 1A: Classical Baselines (RF & SVM) ---
    report["exp1_baselines"] = run_classical_baselines(ds, train_idx, val_idx, test_idx)

    # --- Experiment 1B: Primary 6-Channel Steering-Conditioned CNN ---
    print("\n=== Experiment 1B: 6-Channel Steering-Conditioned 1xK Conv2d CNN ===")
    cnn_6ch, cnn_metrics, mu6, sd6 = train_cnn_model(
        ds.X[train_idx], ds.y[train_idx], ds.is_turning[train_idx],
        ds.X[val_idx], ds.y[val_idx],
        ds.X[test_idx], ds.y[test_idx], ds.is_turning[test_idx],
        channel_indices=[0, 1, 2, 3, 4, 5],
        label="CNN 6-Ch (+|ωz| Steer)",
        epochs=args.epochs, batch_size=args.batch_size, lr=args.lr, device=device,
    )
    report["exp1_cnn_6ch"] = cnn_metrics

    # Export ONNX, calibration dataset, and ESP32-S3 6-channel header
    X_train_norm6 = apply_zscore(ds.X[train_idx], mu6, sd6)
    export_artifacts(cnn_6ch, X_train_norm6, ds.y[train_idx], ds.is_turning[train_idx], mu6, sd6, args.out_dir)

    # --- Experiment 2: Input Channel Ablation (3-ch -> 4-ch -> 5-ch -> 6-ch) ---
    if not args.skip_ablation:
        print("\n=== Experiment 2: Input Channel Ablation (Impact of Speed, Current & Steering) ===")
        ablation = {"6ch_vib_spd_cur_steer": cnn_metrics}
        configs = [
            ("3ch_vib_only",       [0, 1, 2],          "CNN 3-Ch (Vib Only)"),
            ("4ch_vib_spd",        [0, 1, 2, 3],       "CNN 4-Ch (+Speed)"),
            ("5ch_vib_spd_cur",    [0, 1, 2, 3, 4],    "CNN 5-Ch (+Current)"),
        ]
        for key, ch_idx, lbl in configs:
            _, m, _, _ = train_cnn_model(
                ds.X[train_idx], ds.y[train_idx], ds.is_turning[train_idx],
                ds.X[val_idx], ds.y[val_idx],
                ds.X[test_idx], ds.y[test_idx], ds.is_turning[test_idx],
                channel_indices=ch_idx, label=lbl,
                epochs=max(25, args.epochs - 10), batch_size=args.batch_size, lr=args.lr, device=device,
            )
            ablation[key] = m
        report["exp2_ablation"] = ablation

    # --- Experiment 3: Unseen Speed Robustness (Train 0.20 & 0.35 m/s -> Test 0.50 m/s) ---
    if not args.skip_speed_exp:
        fast_mask = ds.speeds >= 0.45
        # Hold out whole runs containing any high-speed windows.
        fast_runs = np.unique(ds.run_ids[fast_mask])
        slow_med_mask = (ds.speeds < 0.45) & ~np.isin(ds.run_ids, fast_runs)
        if np.any(fast_mask) and np.any(slow_med_mask):
            print("\n=== Experiment 3: Unseen Speed Robustness (Train <=0.35 m/s -> Test >=0.50 m/s) ===")
            sm_idx = np.where(slow_med_mask)[0]
            fast_idx = np.where(fast_mask)[0]
            # Split slow_med_idx by run_id into train/val
            sm_runs = np.unique(ds.run_ids[sm_idx])
            rng = np.random.default_rng(args.seed)
            rng.shuffle(sm_runs)
            n_val_r = max(1, len(sm_runs) // 5)
            v_mask = np.isin(ds.run_ids[sm_idx], sm_runs[:n_val_r])
            if not np.any(v_mask) or not np.any(~v_mask) or set(ds.y[sm_idx[~v_mask]]) != set(range(NUM_CLASSES)):
                print("[WARN] Insufficient independent slow-speed training/validation runs; speed experiment skipped")
                report["exp3_speed_robustness"] = {"status": "insufficient_data"}
            else:
                _, spd_m, _, _ = train_cnn_model(
                    ds.X[sm_idx[~v_mask]], ds.y[sm_idx[~v_mask]], ds.is_turning[sm_idx[~v_mask]],
                    ds.X[sm_idx[v_mask]], ds.y[sm_idx[v_mask]],
                    ds.X[fast_idx], ds.y[fast_idx], ds.is_turning[fast_idx],
                    channel_indices=[0, 1, 2, 3, 4, 5], label="CNN 6-Ch (Unseen 0.50m/s)",
                    epochs=max(25, args.epochs - 10), batch_size=args.batch_size, lr=args.lr, device=device,
                )
                report["exp3_speed_robustness"] = spd_m

    report_path = args.out_dir / "training_report.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\n[DONE] Full training & steering-aware evaluation report saved -> {report_path}")


if __name__ == "__main__":
    main()