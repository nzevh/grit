#include "npu_engine.hpp"
#include <cmath>
#include <cstring>
#include <chrono>
#include <algorithm>
#include <iostream>

namespace neuma {

// Matches ESP32-S3 model_calib_constants.hpp for physical RMS reconstruction
static constexpr float kInputScale  = 0.045f;
static constexpr float kAccelStd[3] = {0.50f, 0.50f, 0.65f};

NpuEngine::~NpuEngine() {
#if ENABLE_RKNPU2
    if (ctx_ != 0) {
        if (in_mem_)  rknn_destroy_mem(ctx_, in_mem_);
        if (out_mem_) rknn_destroy_mem(ctx_, out_mem_);
        rknn_destroy(ctx_);
    }
#endif
}

bool NpuEngine::init(const std::string& model_path) {
#if ENABLE_RKNPU2
    int ret = rknn_init(&ctx_, const_cast<char*>(model_path.c_str()), 0, 0, nullptr);
    if (ret < 0) {
        std::cerr << "[NPU] rknn_init failed (" << ret << ") for " << model_path << "\n";
        return false;
    }

    in_attr_.index = 0;
    ret = rknn_query(ctx_, RKNN_QUERY_NATIVE_INPUT_ATTR, &in_attr_, sizeof(in_attr_));
    if (ret < 0) {
        std::cerr << "[NPU] rknn_query input attr failed: " << ret << "\n";
        return false;
    }
    in_attr_.type = RKNN_TENSOR_INT8;
    in_attr_.pass_through = 1; // Pre-quantized int8 tensor directly from ESP32-S3

    out_attr_.index = 0;
    ret = rknn_query(ctx_, RKNN_QUERY_NATIVE_OUTPUT_ATTR, &out_attr_, sizeof(out_attr_));
    if (ret < 0) {
        std::cerr << "[NPU] rknn_query output attr failed: " << ret << "\n";
        return false;
    }

    in_mem_  = rknn_create_mem(ctx_, in_attr_.size_with_stride);
    out_mem_ = rknn_create_mem(ctx_, out_attr_.size_with_stride);
    if (!in_mem_ || !out_mem_) {
        std::cerr << "[NPU] Failed to allocate CMA zero-copy buffers\n";
        return false;
    }

    if (rknn_set_io_mem(ctx_, in_mem_, &in_attr_) < 0 ||
        rknn_set_io_mem(ctx_, out_mem_, &out_attr_) < 0) {
        std::cerr << "[NPU] rknn_set_io_mem failed\n";
        return false;
    }

    std::cout << "[NPU] RV1106 Zero-Copy Engine Ready (fmt="
              << (in_attr_.fmt == RKNN_TENSOR_NHWC ? "NHWC" : "NCHW")
              << ", size_with_stride=" << in_attr_.size_with_stride << " B)\n";
    initialized_ = true;
    return true;
#else
    (void)model_path;
    std::cout << "[NPU] Initialized in Host CPU Mock-NPU mode (ENABLE_RKNPU2=0)\n";
    initialized_ = true;
    return true;
#endif
}

bool NpuEngine::infer(const WindowPayload& window, ClassificationEvent& out_event) {
    if (!initialized_) return false;
    const auto t0 = std::chrono::steady_clock::now();

    // 1. Reconstruct physical high-pass accelerometer RMS (in g) from channels 0..2
    float sum_sq = 0.0f;
    for (int i = 0; i < 256; ++i) {
        for (int c = 0; c < 3; ++c) {
            float val_g = (static_cast<float>(window.data[c][i]) * kInputScale) * kAccelStd[c];
            sum_sq += val_g * val_g;
        }
    }
    const float rms_g = std::sqrt(sum_sq / 256.0f);

    float raw_logits[5] = {0.0f, 0.0f, 0.0f, 0.0f, 0.0f};

#if ENABLE_RKNPU2
    auto* dst = static_cast<int8_t*>(in_mem_->virt_addr);
    std::memset(dst, 0, in_attr_.size_with_stride);

    // Transpose ESP32 NCHW (5, 256) -> RV1106 Native NHWC (1, 1, 256, C_stride)
    if (in_attr_.fmt == RKNN_TENSOR_NHWC || in_attr_.fmt == RKNN_TENSOR_NC1HWC2) {
        const uint32_t c_stride = in_attr_.size_with_stride / 256;
        for (int w = 0; w < 256; ++w) {
            for (int c = 0; c < 5; ++c) {
                dst[w * c_stride + c] = window.data[c][w];
            }
        }
    } else {
        std::memcpy(dst, window.data, sizeof(window.data));
    }

    rknn_mem_sync(ctx_, in_mem_, RKNN_MEMORY_SYNC_TO_DEVICE);
    if (rknn_run(ctx_, nullptr) < 0) return false;
    rknn_mem_sync(ctx_, out_mem_, RKNN_MEMORY_SYNC_FROM_DEVICE);

    const auto* out_ptr   = static_cast<const int8_t*>(out_mem_->virt_addr);
    const float out_scale = out_attr_.scale;
    const int32_t out_zp  = out_attr_.zp;
    for (int c = 0; c < 5; ++c) {
        raw_logits[c] = (static_cast<int32_t>(out_ptr[c]) - out_zp) * out_scale;
    }
#else
    raw_logits[0] = (rms_g >= 0.03f && rms_g < 0.09f) ? 2.5f : -1.0f; // 0: TILE
    raw_logits[1] = (rms_g >= 0.09f && rms_g < 0.18f) ? 2.2f : -0.5f; // 1: ASPHALT
    raw_logits[2] = (rms_g >= 0.28f) ? 3.0f : -1.0f;                  // 2: GRAVEL/SAND
    raw_logits[3] = (rms_g >= 0.18f && rms_g < 0.28f) ? 2.1f : -0.5f; // 3: GRASS
    raw_logits[4] = (rms_g < 0.03f) ? 3.2f : -2.0f;                   // 4: LIFTED
#endif

    // 2. Numerically stable Softmax + 3-window EMA probability smoothing
    float max_l = *std::max_element(raw_logits, raw_logits + 5);
    float sum_exp = 0.0f;
    float inst_probs[5];
    for (int c = 0; c < 5; ++c) {
        inst_probs[c] = std::exp(raw_logits[c] - max_l);
        sum_exp += inst_probs[c];
    }

    uint8_t best_c = 0;
    float best_p = -1.0f;
    for (int c = 0; c < 5; ++c) {
        inst_probs[c] /= sum_exp;
        ema_probs_[c] = 0.45f * inst_probs[c] + 0.55f * ema_probs_[c];
        if (ema_probs_[c] > best_p) {
            best_p = ema_probs_[c];
            best_c = static_cast<uint8_t>(c);
        }
    }

    const auto t1 = std::chrono::steady_clock::now();
    out_event.timestamp_us    = window.timestamp_us;
    out_event.class_id        = best_c;
    out_event.confidence      = best_p;
    for (int c = 0; c < 5; ++c) out_event.probs[c] = ema_probs_[c];
    out_event.vibration_rms_g = rms_g;
    out_event.infer_time_ms   = std::chrono::duration<float, std::milli>(t1 - t0).count();
    return true;
}

} // namespace neuma