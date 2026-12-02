#!/usr/bin/env python3
"""
Project NEUMA - Phase 4 Training Pipeline:
1. Random Forest & SVM Baselines (Grouped by run_id, Tested on Held-Out Location)
2. Input Ablation Study (3-ch Vibration -> +Speed -> +Current)
3. Speed Robustness Evaluation (Train on 2 speeds, test on 3rd)
4. PyTorch (1, 5, 1, 256) 1xK Conv2d CNN Training, ONNX Export & ESP32 Header Sync
"""

import argparse
import glob
import os
import numpy as np
from scipy import stats
from sklearn.ensemble import RandomForestClassifier
from sklearn.svm import SVC
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from sklearn.metrics import f1_score, confusion_matrix, classification_report
from sklearn.model_selection import GroupKFold

import torch
import torch.nn as nn
from torch.utils.data import Dataset, DataLoader, WeightedRandomSampler


def load_npz_dataset(data_dir: str):
    files = sorted(glob.glob(os.path.join(data_dir, "*.npz")))
    if not files:
        raise FileNotFoundError(f"No .npz files found in {data_dir}. Run with --generate-synthetic first.")

    X_list, y_list, loc_list, run_list, spd_list = [], [], [], [], []
    for fpath in files:
        d = np.load(fpath, allow_pickle=True)
        w_f32 = d["windows_float32"]
        surf_id = int(d["surface_id"])
        if surf_id >= 5:
            continue
        n = w_f32.shape[0]
        X_list.append(w_f32)
        y_list.append(np.full(n, surf_id, dtype=np.int64))
        loc_list.append(np.full(n, str(d["location"])))
        run_list.append(np.full(n, str(d["run_id"])))
        spd_list.append(np.full(n, float(d["target_speed"]), dtype=np.float32))

    return (np.concatenate(X_list, axis=0),
            np.concatenate(y_list, axis=0),
            np.concatenate(loc_list, axis=0),
            np.concatenate(run_list, axis=0),
            np.concatenate(spd_list, axis=0))


def extract_handcrafted_features(X: np.ndarray, num_channels: int = 5) -> np.ndarray:
    feats = []
    for i in range(X.shape[0]):
        w = X[i]
        row = []
        for c in range(3):
            sig = w[c]
            rms = np.sqrt(np.mean(sig ** 2))
            std = np.std(sig)
            skew = float(stats.skew(sig))
            kurt = float(stats.kurtosis(sig))
            crest = float(np.max(np.abs(sig)) / (rms + 1e-6))
            zcr = float(np.mean(np.diff(np.signbit(sig))))
            fft_mag = np.abs(np.fft.rfft(sig)) ** 2
            bands = [float(np.mean(b)) for b in np.array_split(fft_mag[1:], 4)]
            row.extend([rms, std, skew, kurt, crest, zcr] + bands)
        if num_channels >= 4:
            row.append(float(np.mean(w[3])))
        if num_channels >= 5:
            row.append(float(np.mean(w[4])))
        feats.append(row)
    return np.nan_to_num(np.array(feats, dtype=np.float32))


class NeumaTerrainCNN(nn.Module):
    def __init__(self, in_channels: int = 5, num_classes: int = 5):
        super().__init__()
        self.block1 = nn.Sequential(
            nn.Conv2d(in_channels, 16, kernel_size=(1, 7), stride=(1, 2), padding=(0, 3), bias=False),
            nn.BatchNorm2d(16),
            nn.ReLU(inplace=True),
        )
        self.block2 = nn.Sequential(
            nn.Conv2d(16, 32, kernel_size=(1, 5), stride=(1, 2), padding=(0, 2), bias=False),
            nn.BatchNorm2d(32),
            nn.ReLU(inplace=True),
        )
        self.block3 = nn.Sequential(
            nn.Conv2d(32, 64, kernel_size=(1, 3), stride=(1, 2), padding=(0, 1), bias=False),
            nn.BatchNorm2d(64),
            nn.ReLU(inplace=True),
        )
        self.pool = nn.AdaptiveAvgPool2d((1, 1))
        self.classifier = nn.Linear(64, num_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.block1(x)
        x = self.block2(x)
        x = self.block3(x)
        x = self.pool(x)
        x = torch.flatten(x, 1)
        return self.classifier(x)


class ProprioceptiveDataset(Dataset):
    def __init__(self, X_norm: np.ndarray, y: np.ndarray, augment: bool = False):
        self.X = X_norm.astype(np.float32)
        self.y = y.astype(np.int64)
        self.augment = augment

    def __len__(self):
        return len(self.y)

    def __getitem__(self, idx):
        x = self.X[idx].copy()
        if self.augment:
            x[:3] *= np.random.uniform(0.85, 1.15)
            x[:3] = np.roll(x[:3], np.random.randint(-24, 25), axis=1)
            x[:3] += np.random.normal(0.0, 0.03, size=x[:3].shape).astype(np.float32)
        return torch.from_numpy(x[:, None, :]), torch.tensor(self.y[idx], dtype=torch.long)


def train_and_eval_cnn(X_train, y_train, X_val, y_val, in_channels=5, epochs=35, batch_size=64):
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model = NeumaTerrainCNN(in_channels=in_channels, num_classes=5).to(device)

    class_counts = np.bincount(y_train, minlength=5) + 1e-6
    weights = 1.0 / class_counts[y_train]
    sampler = WeightedRandomSampler(weights, num_samples=len(weights), replacement=True)

    train_loader = DataLoader(ProprioceptiveDataset(X_train[:, :in_channels, :], y_train, augment=True),
                              batch_size=batch_size, sampler=sampler)
    val_loader   = DataLoader(ProprioceptiveDataset(X_val[:, :in_channels, :], y_val, augment=False),
                              batch_size=batch_size, shuffle=False)

    criterion = nn.CrossEntropyLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=1.5e-3, weight_decay=1e-4)

    best_f1 = -1.0
    best_state = None
    patience, wait = 8, 0

    for _ in range(1, epochs + 1):
        model.train()
        for bx, by in train_loader:
            bx, by = bx.to(device), by.to(device)
            optimizer.zero_grad()
            loss = criterion(model(bx), by)
            loss.backward()
            optimizer.step()

        model.eval()
        preds, targets = [], []
        with torch.no_grad():
            for bx, by in val_loader:
                logits = model(bx.to(device))
                preds.append(torch.argmax(logits, dim=1).cpu().numpy())
                targets.append(by.numpy())

        preds = np.concatenate(preds)
        targets = np.concatenate(targets)
        val_f1 = f1_score(targets, preds, average="macro")

        if val_f1 > best_f1:
            best_f1 = val_f1
            best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
            wait = 0
        else:
            wait += 1
            if wait >= patience:
                break

    model.load_state_dict(best_state)
    model.eval()
    return model.cpu(), best_f1, preds, targets


def export_calib_header(mean_vec, std_vec, scale, zp, out_hpp_path):
    m_str = ", ".join(f"{v:.5f}f" for v in mean_vec)
    s_str = ", ".join(f"{v:.5f}f" for v in std_vec)
    content = f"""#pragma once
#include <cstdint>

namespace robot::ml {{
// Auto-generated by train_baselines_and_cnn.py — DO NOT EDIT MANUALLY
inline constexpr float kChannelMean[5]  = {{{m_str}}};
inline constexpr float kChannelStd[5]   = {{{s_str}}};
inline constexpr float kInputScale      = {scale:.6f}f;
inline constexpr int8_t kInputZeroPoint = {zp};
}} // namespace robot::ml
"""
    os.makedirs(os.path.dirname(os.path.abspath(out_hpp_path)), exist_ok=True)
    with open(out_hpp_path, "w", encoding="utf-8") as f:
        f.write(content)
    print(f"[SYNCED] Quantization header -> {out_hpp_path}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=str, default="./dataset_npz")
    parser.add_argument("--out-dir", type=str, default="./artifacts")
    parser.add_argument("--esp32-header", type=str,
                        default="../../esp32s3/components/robot_common/include/model_calib_constants.hpp")
    parser.add_argument("--held-out-loc", type=str, default="locB")
    args = parser.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    X, y, locs, runs, spds = load_npz_dataset(args.data_dir)
    print(f"Loaded {len(y)} windows across {len(np.unique(runs))} runs and locations {np.unique(locs)}")

    train_mask = (locs != args.held_out_loc)
    test_mask  = (locs == args.held_out_loc)
    if not np.any(test_mask):
        gkf = GroupKFold(n_splits=5)
        train_idx, _ = next(gkf.split(X, y, groups=runs))
        train_mask = np.zeros(len(y), dtype=bool)
        train_mask[train_idx] = True
        test_mask = ~train_mask

    X_tr_raw, y_tr = X[train_mask], y[train_mask]
    X_te_raw, y_te = X[test_mask], y[test_mask]

    ch_mean = np.mean(X_tr_raw, axis=(0, 2)).astype(np.float32)
    ch_std  = (np.std(X_tr_raw, axis=(0, 2)) + 1e-5).astype(np.float32)

    X_tr_norm = (X_tr_raw - ch_mean[None, :, None]) / ch_std[None, :, None]
    X_te_norm = (X_te_raw - ch_mean[None, :, None]) / ch_std[None, :, None]

    max_abs_z = float(np.percentile(np.abs(X_tr_norm), 99.9))
    input_scale = max(max_abs_z / 127.0, 1e-4)

    export_calib_header(ch_mean, ch_std, input_scale, 0,
                        os.path.join(args.out_dir, "model_calib_constants.hpp"))
    if os.path.exists(os.path.dirname(os.path.abspath(args.esp32_header))):
        export_calib_header(ch_mean, ch_std, input_scale, 0, args.esp32_header)

    print("\n--- Experiment 1: Feature Baselines (Held-Out Location) ---")
    F_tr = extract_handcrafted_features(X_tr_raw, num_channels=5)
    F_te = extract_handcrafted_features(X_te_raw, num_channels=5)

    rf = RandomForestClassifier(n_estimators=200, max_depth=12, class_weight="balanced", random_state=42)
    rf.fit(F_tr, y_tr)
    print(f"Random Forest Macro-F1 : {f1_score(y_te, rf.predict(F_te), average='macro'):.4f}")

    svm = make_pipeline(StandardScaler(), SVC(kernel="rbf", C=3.0, class_weight="balanced"))
    svm.fit(F_tr, y_tr)
    print(f"RBF SVM Macro-F1       : {f1_score(y_te, svm.predict(F_te), average='macro'):.4f}")

    print("\n--- Experiment 2: Input Ablation Study (1xK Conv2d CNN) ---")
    best_full_model = None
    for n_ch, label in [(3, "Vibration Only (3-ch)"),
                        (4, "Vibration + Wheel Speed (4-ch)"),
                        (5, "Vibration + Speed + Current (5-ch Full)")]:
        model, f1_val, preds, targets = train_and_eval_cnn(
            X_tr_norm, y_tr, X_te_norm, y_te, in_channels=n_ch, epochs=30
        )
        print(f"  {label:<40} -> Held-Out Macro-F1 = {f1_val:.4f}")
        if n_ch == 5:
            best_full_model = model
            print("\nConfusion Matrix (5-ch CNN on Held-Out Location):")
            print(confusion_matrix(targets, preds))
            print(classification_report(targets, preds, digits=4))

    unique_speeds = np.unique(np.round(spds, 2))
    if len(unique_speeds) >= 3:
        held_speed = unique_speeds[-1]
        sp_tr_mask = (np.round(spds, 2) != held_speed)
        sp_te_mask = (np.round(spds, 2) == held_speed)
        X_sp_tr = (X[sp_tr_mask] - ch_mean[None, :, None]) / ch_std[None, :, None]
        X_sp_te = (X[sp_te_mask] - ch_mean[None, :, None]) / ch_std[None, :, None]
        _, sp_f1, _, _ = train_and_eval_cnn(X_sp_tr, y[sp_tr_mask], X_sp_te, y[sp_te_mask], in_channels=5, epochs=25)
        print(f"--- Experiment 3: Speed Robustness (Held-out {held_speed:.2f} m/s) Macro-F1 = {sp_f1:.4f} ---")

    onnx_path = os.path.join(args.out_dir, "terrain_cnn.onnx")
    dummy_input = torch.randn(1, 5, 1, 256, dtype=torch.float32)
    torch.onnx.export(
        best_full_model,
        dummy_input,
        onnx_path,
        input_names=["input"],
        output_names=["logits"],
        opset_version=12,
        do_constant_folding=True,
    )
    print(f"\n[EXPORTED] ONNX Model -> {onnx_path}")

    calib_dir = os.path.join(args.out_dir, "rknn_calib")
    os.makedirs(calib_dir, exist_ok=True)
    n_calib = min(250, len(X_tr_norm))
    calib_indices = np.linspace(0, len(X_tr_norm) - 1, n_calib, dtype=int)
    calib_list_path = os.path.join(calib_dir, "calib_dataset.txt")

    with open(calib_list_path, "w", encoding="utf-8") as f:
        for i, idx in enumerate(calib_indices):
            tensor_4d = X_tr_norm[idx][None, :, None, :].astype(np.float32)
            npy_path = os.path.abspath(os.path.join(calib_dir, f"sample_{i:04d}.npy"))
            np.save(npy_path, tensor_4d)
            f.write(npy_path + "\n")

    print(f"[EXPORTED] {n_calib} RKNN calibration windows -> {calib_list_path}")


if __name__ == "__main__":
    main()