#include "npu_engine.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <iostream>

namespace neuma {

static constexpr int kNumChannels = 6;
static constexpr int kWinLen      = 256;
static constexpr int kNumClasses  = 5;

NpuEngine::~NpuEngine() {
#if ENABLE_RKNPU2
    if (in_mem_)  rknn_destroy_mem(ctx_, in_mem_);
    if (out_mem_) rknn_destroy_mem(ctx_, out_mem_);
    if (ctx_)     rknn_destroy(ctx_);
#endif
}

bool NpuEngine::init(const std::string& model_path) {
    ema_probs_.fill(1.0f / static_cast<float>(kNumClasses));

#if ENABLE_RKNPU2
    int ret = rknn_init(&ctx_, const_cast<char*>(model_path.c_str()), 0, 0, nullptr);
    if (ret < 0) {
        std::cerr << "[NPU] rknn_init failed for " << model_path << " (ret=" << ret << ")\n";
        return false;
    }

    rknn_input_output_num io_num{};
    ret = rknn_query(ctx_, RKNN_QUERY_IN_OUT_NUM, &io_num, sizeof(io_num));
    if (ret < 0 || io_num.n_input < 1 || io_num.n_output < 1) {
        std::cerr << "[NPU] Invalid model IO count.\n";
        return false;
    }

    std::memset(&in_attr_, 0, sizeof(in_attr_));
    in_attr_.index = 0;
    ret = rknn_query(ctx_, RKNN_QUERY_NATIVE_INPUT_ATTR, &in_attr_, sizeof(in_attr_));
    if (ret < 0) {
        std::cerr << "[NPU] RKNN_QUERY_NATIVE_INPUT_ATTR failed (ret=" << ret << ")\n";
        return false;
    }
    in_attr_.type = RKNN_TENSOR_INT8;
    in_attr_.pass_through = 1; // ESP32-S3 already quantized inputs to INT8

    std::memset(&out_attr_, 0, sizeof(out_attr_));
    out_attr_.index = 0;
    ret = rknn_query(ctx_, RKNN_QUERY_NATIVE_OUTPUT_ATTR, &out_attr_, sizeof(out_attr_));
    if (ret < 0) {
        std::cerr << "[NPU] RKNN_QUERY_NATIVE_OUTPUT_ATTR failed (ret=" << ret << ")\n";
        return false;
    }

    in_mem_  = rknn_create_mem(ctx_, in_attr_.size_with_stride);
    out_mem_ = rknn_create_mem(ctx_, out_attr_.size_with_stride);
    if (!in_mem_ || !out_mem_) {
        std::cerr << "[NPU] rknn_create_mem CMA allocation failed.\n";
        return false;
    }

    if (rknn_set_io_mem(ctx_, in_mem_, &in_attr_) < 0 ||
        rknn_set_io_mem(ctx_, out_mem_, &out_attr_) < 0) {
        std::cerr << "[NPU] rknn_set_io_mem failed.\n";
        return false;
    }

    std::cout << "[NPU] RV1106 Zero-Copy Engine Ready (6-Ch | fmt="
              << (in_attr_.fmt == RKNN_TENSOR_NHWC ? "NHWC" : "NCHW")
              << ", size_with_stride=" << in_attr_.size_with_stride
              << ", in_scale=" << in_attr_.scale << ", in_zp=" << in_attr_.zp << ")\n";
    ready_ = true;
    return true;
#else
    std::cout << "[NPU] Host Mock-NPU mode active (6-Ch, ENABLE_RKNPU2=0).\n";
    ready_ = true;
    return true;
#endif
}

bool NpuEngine::infer(const WindowPayload& win, ClassificationEvent& out_ev) {
    if (!ready_) return false;
    const auto t0 = std::chrono::steady_clock::now();

    float logits[kNumClasses]{0.0f};

#if ENABLE_RKNPU2
    auto* dst = static_cast<int8_t*>(in_mem_->virt_addr);
    std::memset(dst, 0, in_attr_.size_with_stride);

    if (in_attr_.fmt == RKNN_TENSOR_NHWC) {
        // Transpose 6-channel NCHW (6, 256) -> stride-aligned NHWC (1, 1, 256, c_stride)
        const uint32_t c_stride = in_attr_.size_with_stride / static_cast<uint32_t>(kWinLen);
        for (int t = 0; t < kWinLen; ++t) {
            int8_t* row = dst + static_cast<size_t>(t) * c_stride;
            for (int c = 0; c < kNumChannels; ++c) {
                row[c] = win.data[c][t];
            }
        }
    } else {
        // Contiguous NCHW copy (6 * 256 = 1536 bytes)
        std::memcpy(dst, win.data, kNumChannels * kWinLen);
    }

    int ret = rknn_run(ctx_, nullptr);
    if (ret < 0) {
        std::cerr << "[NPU] rknn_run failed (ret=" << ret << ")\n";
        return false;
    }

    if (out_attr_.type == RKNN_TENSOR_INT8) {
        const auto* q_out = static_cast<const int8_t*>(out_mem_->virt_addr);
        for (int c = 0; c < kNumClasses; ++c) {
            logits[c] = (static_cast<float>(q_out[c]) - static_cast<float>(out_attr_.zp)) * out_attr_.scale;
        }
    } else if (out_attr_.type == RKNN_TENSOR_FLOAT32) {
        const auto* f_out = static_cast<const float*>(out_mem_->virt_addr);
        for (int c = 0; c < kNumClasses; ++c) logits[c] = f_out[c];
    } else {
        const auto* u_out = static_cast<const uint8_t*>(out_mem_->virt_addr);
        for (int c = 0; c < kNumClasses; ++c) {
            logits[c] = (static_cast<float>(u_out[c]) - static_cast<float>(out_attr_.zp)) * out_attr_.scale;
        }
    }
#else
    // Lightweight host mock fallback
    float energy = 0.0f;
    for (int i = 0; i < kWinLen; ++i) {
        energy += std::fabs(static_cast<float>(win.data[0][i])) +
                  std::fabs(static_cast<float>(win.data[2][i]));
    }
    energy /= (2.0f * kWinLen);
    logits[0] = (energy < 18.0f) ? 3.0f : 0.2f;
    logits[2] = (energy >= 18.0f) ? 3.0f : 0.2f;
#endif

    // Numerically stable Softmax + 3-window EMA probability smoothing (0.45 * p_t + 0.55 * p_prev)
    float max_l = logits[0];
    for (int c = 1; c < kNumClasses; ++c) max_l = std::max(max_l, logits[c]);
    float exp_sum = 0.0f;
    float probs[kNumClasses]{};
    for (int c = 0; c < kNumClasses; ++c) {
        probs[c] = std::exp(logits[c] - max_l);
        exp_sum += probs[c];
    }

    uint8_t best_c = 0;
    float best_p = -1.0f;
    for (int c = 0; c < kNumClasses; ++c) {
        const float p = probs[c] / std::max(exp_sum, 1e-8f);
        ema_probs_[c] = 0.45f * p + 0.55f * ema_probs_[c];
        out_ev.probs[c] = ema_probs_[c];
        if (ema_probs_[c] > best_p) {
            best_p = ema_probs_[c];
            best_c = static_cast<uint8_t>(c);
        }
    }

    const auto t1 = std::chrono::steady_clock::now();
    out_ev.timestamp_us  = win.timestamp_us;
    out_ev.class_id      = best_c;
    out_ev.confidence    = best_p;
    out_ev.infer_time_ms = std::chrono::duration<float, std::milli>(t1 - t0).count();
    return true;
}

} // namespace neuma