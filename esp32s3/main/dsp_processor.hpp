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
    int8_t   data[6][256]; // [0]=ax_hp, [1]=ay_hp, [2]=az_hp, [3]=speed, [4]=current_ema, [5]=abs_omega_z
};
#pragma pack(pop)

static_assert(sizeof(WindowPayload) == 1544, "WindowPayload must be 1544 bytes (6x256 + 8B ts)");

class DspProcessor {
public:
    void init() {
        // f_cutoff = 5 Hz / 2000 Hz = 0.0025, Q = 1/sqrt(2) Butterworth
        dsps_biquad_gen_hpf_f32(coeffs_, 5.0f / 2000.0f, 0.70710678f);
        std::memset(w_x_, 0, sizeof(w_x_));
        std::memset(w_y_, 0, sizeof(w_y_));
        std::memset(w_z_, 0, sizeof(w_z_));
        std::memset(window_f32_, 0, sizeof(window_f32_));
        hop_count_ = 0;
    }

    // Processes 128 new IMU samples and emits a 6-channel 256-sample window (50% overlap @ 15.625 Hz)
    bool processHop(const ImuSample hop[128],
                    float mean_speed_m_s,
                    float current_ema_a,
                    float mean_abs_gz_rad_s,
                    WindowPayload& out_window,
                    float& out_accel_rms) {
        // Shift upper 128 samples down to lower 128 slots
        for (int c = 0; c < 3; ++c) {
            std::memmove(&window_f32_[c][0], &window_f32_[c][128], 128 * sizeof(float));
        }

        float raw_x[128], raw_y[128], raw_z[128];
        for (int i = 0; i < 128; ++i) {
            raw_x[i] = hop[i].ax_g;
            raw_y[i] = hop[i].ay_g;
            raw_z[i] = hop[i].az_g;
        }

        // SIMD-accelerated biquad filtering via esp-dsp
        dsps_biquad_f32(raw_x, &window_f32_[0][128], 128, coeffs_, w_x_);
        dsps_biquad_f32(raw_y, &window_f32_[1][128], 128, coeffs_, w_y_);
        dsps_biquad_f32(raw_z, &window_f32_[2][128], 128, coeffs_, w_z_);

        if (hop_count_ < 2) ++hop_count_;
        if (hop_count_ < 2) return false; // Wait until full 256-sample window is filled

        out_window.timestamp_us = hop[127].timestamp_us;

        // Pre-quantize the 3 scalar context channels once per window (faster than 256x inside loop)
        const int8_t q_speed = quantizeChannel(std::fabs(mean_speed_m_s), 3);
        const int8_t q_cur   = quantizeChannel(current_ema_a, 4);
        const int8_t q_steer = quantizeChannel(std::fabs(mean_abs_gz_rad_s), 5);

        float sum_sq = 0.0f;
        for (int i = 0; i < 256; ++i) {
            const float ax = window_f32_[0][i];
            const float ay = window_f32_[1][i];
            const float az = window_f32_[2][i];
            sum_sq += ax * ax + ay * ay + az * az;

            out_window.data[0][i] = quantizeChannel(ax, 0);
            out_window.data[1][i] = quantizeChannel(ay, 1);
            out_window.data[2][i] = quantizeChannel(az, 2);
            out_window.data[3][i] = q_speed;
            out_window.data[4][i] = q_cur;
            out_window.data[5][i] = q_steer;
        }
        out_accel_rms = std::sqrt(sum_sq / 256.0f);
        return true;
    }

private:
    static inline int8_t quantizeChannel(float val, int ch) noexcept {
        const float z = (val - ml::kChannelMean[ch]) / ml::kChannelStd[ch];
        const float scaled = z / ml::kInputScale;
        if (std::isnan(scaled)) return static_cast<int8_t>(ml::kInputZeroPoint);
        // Clamp before converting to integer: lround on overflow is unsafe.
        const float bounded = std::clamp(scaled, -128.0f - ml::kInputZeroPoint,
                                                127.0f - ml::kInputZeroPoint);
        return static_cast<int8_t>(std::lround(bounded) + ml::kInputZeroPoint);
    }

    float    coeffs_[5]{};
    float    w_x_[2]{}, w_y_[2]{}, w_z_[2]{};
    float    window_f32_[3][256]{};
    uint32_t hop_count_{0};
};

} // namespace robot