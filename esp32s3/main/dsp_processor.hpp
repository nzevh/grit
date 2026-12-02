#pragma once
#include <cstdint>
#include <cstring>
#include <cmath>
#include <algorithm>
#include "esp_dsp.h"
#include "imu_ring_buffer.hpp"
#include "model_calib_constants.hpp"

namespace robot {

#pragma pack(push, 1)
struct WindowPayload {
    uint64_t timestamp_us;
    int8_t   data[5][256]; // [ax_hp, ay_hp, az_hp, speed, current_ema] x 256
};
#pragma pack(pop)

class DspProcessor {
public:
    void init() {
        dsps_biquad_gen_hpf_f32(coeffs_, 5.0f / 2000.0f, 0.70710678f);
        std::memset(w_x_, 0, sizeof(w_x_));
        std::memset(w_y_, 0, sizeof(w_y_));
        std::memset(w_z_, 0, sizeof(w_z_));
        std::memset(window_f32_, 0, sizeof(window_f32_));
        hop_count_ = 0;
    }

    bool processHop(const ImuSample hop[128], float mean_speed_m_s, float current_ema_a,
                    WindowPayload& out_window, float& out_accel_rms) {
        for (int c = 0; c < 3; ++c) {
            std::memmove(&window_f32_[c][0], &window_f32_[c][128], 128 * sizeof(float));
        }

        for (int i = 0; i < 128; ++i) {
            raw_x_[i] = hop[i].ax_g;
            raw_y_[i] = hop[i].ay_g;
            raw_z_[i] = hop[i].az_g;
        }

        dsps_biquad_f32(raw_x_, &window_f32_[0][128], 128, coeffs_, w_x_);
        dsps_biquad_f32(raw_y_, &window_f32_[1][128], 128, coeffs_, w_y_);
        dsps_biquad_f32(raw_z_, &window_f32_[2][128], 128, coeffs_, w_z_);

        hop_count_++;
        if (hop_count_ < 2) return false;

        out_window.timestamp_us = hop[127].timestamp_us;

        float sum_sq = 0.0f;
        for (int i = 0; i < 256; ++i) {
            const float vals[5] = {
                window_f32_[0][i],
                window_f32_[1][i],
                window_f32_[2][i],
                mean_speed_m_s,
                current_ema_a
            };
            sum_sq += vals[0] * vals[0] + vals[1] * vals[1] + vals[2] * vals[2];

            for (int c = 0; c < 5; ++c) {
                float z = (vals[c] - ml::kChannelMean[c]) / ml::kChannelStd[c];
                int32_t q = static_cast<int32_t>(std::lround(z / ml::kInputScale)) + ml::kInputZeroPoint;
                out_window.data[c][i] = static_cast<int8_t>(std::clamp(q, -128L, 127L));
            }
        }
        out_accel_rms = std::sqrt(sum_sq / 256.0f);
        return true;
    }

private:
    float coeffs_[5]{};
    float w_x_[2]{}, w_y_[2]{}, w_z_[2]{};
    float raw_x_[128]{}, raw_y_[128]{}, raw_z_[128]{};
    float window_f32_[3][256]{};
    uint32_t hop_count_{0};
};

} // namespace robot