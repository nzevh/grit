#pragma once
#include <string>
#include <cstdint>
#include "protocol_defs.hpp"

#if ENABLE_RKNPU2
#include "rknn_api.h"
#endif

namespace neuma {

class NpuEngine {
public:
    NpuEngine() = default;
    ~NpuEngine();

    bool init(const std::string& model_path);
    bool infer(const WindowPayload& window, ClassificationEvent& out_event);

private:
    bool  initialized_{false};
    float ema_probs_[5]{0.2f, 0.2f, 0.2f, 0.2f, 0.2f};

#if ENABLE_RKNPU2
    rknn_context     ctx_{0};
    rknn_tensor_attr in_attr_{};
    rknn_tensor_attr out_attr_{};
    rknn_tensor_mem* in_mem_{nullptr};
    rknn_tensor_mem* out_mem_{nullptr};
#endif
};

} // namespace neuma