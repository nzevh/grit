#!/usr/bin/env python3
"""
Project NEUMA - RKNN-Toolkit2 v2.5.0 INT8 Model Converter & Layer Accuracy Analyzer for RV1106
"""

import argparse
import os
import numpy as np
from rknn.api import RKNN


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--onnx", type=str, default="./artifacts/terrain_cnn.onnx")
    parser.add_argument("--dataset", type=str, default="./artifacts/rknn_calib/calib_dataset.txt")
    parser.add_argument("--out-rknn", type=str, default="./artifacts/terrain_cnn_rv1106.rknn")
    args = parser.parse_args()

    with open(args.dataset, "r", encoding="utf-8") as f:
        sample_paths = [line.strip() for line in f if line.strip()]
    if len(sample_paths) < 200:
        raise ValueError("Need at least 200 measured training-only calibration windows")
    if not os.path.isfile(args.onnx):
        raise FileNotFoundError(args.onnx)
    missing = [p for p in sample_paths if not os.path.isfile(p)]
    if missing:
        raise FileNotFoundError(f"Missing calibration sample: {missing[0]}")
    for sample in sample_paths:
        data = np.load(sample, allow_pickle=False)
        if data.shape != (1, 6, 1, 256) or data.dtype != np.float32 or not np.isfinite(data).all():
            raise ValueError(f"Invalid normalized calibration tensor: {sample}")
    os.makedirs(os.path.dirname(os.path.abspath(args.out_rknn)), exist_ok=True)
    rknn = RKNN(verbose=True)

    try:
        print("--> 1. Configuring RKNN for target_platform='rv1106' (INT8 Quantization)")
        ret = rknn.config(
            target_platform="rv1106",
            quantized_dtype="asymmetric_quantized-8",
            quantized_algorithm="normal",
            optimization_level=3,
        )
        if ret != 0:
            raise RuntimeError("rknn.config failed")

        print(f"--> 2. Loading ONNX model: {args.onnx}")
        ret = rknn.load_onnx(model=args.onnx, inputs=["input"], input_size_list=[[1, 6, 1, 256]])
        if ret != 0:
            raise RuntimeError("rknn.load_onnx failed")

        print(f"--> 3. Building INT8 RKNN model with >=200 real calibration windows: {args.dataset}")
        ret = rknn.build(do_quantization=True, dataset=args.dataset)
        if ret != 0:
            raise RuntimeError("rknn.build failed")

        print(f"--> 4. Exporting RKNN model: {args.out_rknn}")
        ret = rknn.export_rknn(args.out_rknn)
        if ret != 0:
            raise RuntimeError("rknn.export_rknn failed")

        print("--> 5. Running Per-Layer INT8 Accuracy Analysis (Cosine Similarity & Euclidean Error)...")
        analysis_dir = os.path.join(os.path.dirname(args.out_rknn), "rknn_accuracy_analysis")
        ret = rknn.accuracy_analysis(inputs=[sample_paths[0]], output_dir=analysis_dir)
        if ret not in (None, 0):
            raise RuntimeError("RKNN accuracy analysis failed")
        print(f"[REPORT] Layer-by-layer quantization report saved to: {analysis_dir}")
    finally:
        rknn.release()
    print(f"\n[SUCCESS] RV1106 NPU model ready at: {args.out_rknn}")


if __name__ == "__main__":
    main()