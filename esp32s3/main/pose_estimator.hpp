#pragma once
#include <cstdint>
#include <cmath>
#include <algorithm>
#include "robot_config.hpp"
#include "experimental_planar_ekf.hpp"

namespace robot {

#pragma pack(push, 1)
struct PosePayload {
    uint64_t timestamp_us;
    float x, y, z;
    float yaw, pitch, roll;
    float speed;
    float slip_score;
};
#pragma pack(pop)

struct SlipCues {
    float yaw_residual{0.0f};
    float current_excess{0.0f};
    float vibration_excess{0.0f};
    float composite_slip{0.0f};
};

class PoseEstimator {
public:
    void setTrackWidth(float track_width_m) {
        if (track_width_m > 0.02f && track_width_m < 1.0f) {
            track_width_m_ = track_width_m;
        }
    }

    void update(uint64_t timestamp_us, float dt_s,
                float v_left, float v_right,
                float ax_g, float ay_g, float az_g,
                float gx_rad_s, float gy_rad_s, float gz_rad_s,
                float current_ema_a, float accel_rms_g,
                PosePayload& out_pose, SlipCues& out_cues,
                float four_wd_slip_diff_m_s = 0.0f) {
        const float safe_dt = std::clamp(dt_s, 0.001f, 0.050f);

        float acc_roll  = std::atan2(ay_g, az_g);
        float acc_pitch = std::atan2(-ax_g, std::sqrt(ay_g * ay_g + az_g * az_g));
        roll_  = 0.98f * (roll_  + gx_rad_s * safe_dt) + 0.02f * acc_roll;
        pitch_ = 0.98f * (pitch_ + gy_rad_s * safe_dt) + 0.02f * acc_pitch;

        float v_linear   = 0.5f * (v_left + v_right);
        float omega_enc  = (v_right - v_left) / track_width_m_;
        float yaw_resid  = std::fabs(gz_rad_s - omega_enc) + 1.5f * four_wd_slip_diff_m_s;
        float cur_base   = (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD) ? 0.32f : 0.16f;
        float cur_excess = std::max(0.0f, current_ema_a - (cur_base + 1.4f * std::fabs(v_linear)));
        float vib_excess = std::max(0.0f, accel_rms_g   - (0.05f + 0.8f * std::fabs(v_linear)));

        float slip = std::clamp(0.5f * yaw_resid + 0.3f * cur_excess + 0.2f * vib_excess, 0.0f, 1.0f);

        out_cues = SlipCues{
            .yaw_residual     = yaw_resid,
            .current_excess   = cur_excess,
            .vibration_excess = vib_excess,
            .composite_slip   = slip
        };

        float alpha_enc   = (slip < 0.25f) ? 0.05f : 0.0f;
        float omega_fused = (1.0f - alpha_enc) * gz_rad_s + alpha_enc * omega_enc;
        const float delta_yaw = omega_fused * safe_dt;
        const float mid_yaw = yaw_ + 0.5f * delta_yaw;
        yaw_ = std::remainder(yaw_ + delta_yaw, 6.283185307179586f);

        const float horizontal_v = v_linear * std::cos(pitch_);
        x_ += horizontal_v * std::cos(mid_yaw) * safe_dt;
        y_ += horizontal_v * std::sin(mid_yaw) * safe_dt;
        if constexpr (cfg::kEnableExperimentalEkf) {
            ekf_.update(safe_dt, horizontal_v, gz_rad_s, omega_enc, slip);
            x_ = ekf_.x(); y_ = ekf_.y(); yaw_ = ekf_.yaw();
        }
        if (std::fabs(v_linear) > 0.01f) {
            z_ += v_linear * std::sin(pitch_) * safe_dt;
        }

        out_pose = PosePayload{
            .timestamp_us = timestamp_us,
            .x = x_, .y = y_, .z = z_,
            .yaw = yaw_, .pitch = pitch_, .roll = roll_,
            .speed = v_linear,
            .slip_score = slip
        };
    }

private:
    ExperimentalPlanarEkf ekf_;
    float track_width_m_{cfg::kTrackWidthM};
    float x_{0.0f}, y_{0.0f}, z_{0.0f};
    float yaw_{0.0f}, pitch_{0.0f}, roll_{0.0f};
};

} // namespace robot