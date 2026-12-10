#include "zkbm1_motor.hpp"
#include <algorithm>
#include <cmath>
#include "esp_log.h"

namespace robot {

static const char* TAG = "ZKBM1_DRIVE";

static constexpr size_t kHwPwmMotorCount =
    (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD && !cfg::kFourWdPairedPwm) ? 4 : 2;

esp_err_t ZkBm1Drive::setupQuadraturePcnt(gpio_num_t pin_a, gpio_num_t pin_b, pcnt_unit_handle_t& unit) {
    pcnt_unit_config_t unit_cfg = {};
    unit_cfg.high_limit = 30000;
    unit_cfg.low_limit  = -30000;
    unit_cfg.flags.accum_count = true;
    ESP_ERROR_CHECK(pcnt_new_unit(&unit_cfg, &unit));

    pcnt_glitch_filter_config_t filter_cfg = {};
    filter_cfg.max_glitch_ns = 1000; // Rejects high-frequency motor commutator spikes
    ESP_ERROR_CHECK(pcnt_unit_set_glitch_filter(unit, &filter_cfg));

    pcnt_chan_config_t chan_a_cfg = {};
    chan_a_cfg.edge_gpio_num  = pin_a;
    chan_a_cfg.level_gpio_num = pin_b;
    pcnt_channel_handle_t chan_a = nullptr;
    ESP_ERROR_CHECK(pcnt_new_channel(unit, &chan_a_cfg, &chan_a));

    pcnt_chan_config_t chan_b_cfg = {};
    chan_b_cfg.edge_gpio_num  = pin_b;
    chan_b_cfg.level_gpio_num = pin_a;
    pcnt_channel_handle_t chan_b = nullptr;
    ESP_ERROR_CHECK(pcnt_new_channel(unit, &chan_b_cfg, &chan_b));

    ESP_ERROR_CHECK(pcnt_channel_set_edge_action(chan_a, PCNT_CHANNEL_EDGE_ACTION_DECREASE, PCNT_CHANNEL_EDGE_ACTION_INCREASE));
    ESP_ERROR_CHECK(pcnt_channel_set_level_action(chan_a, PCNT_CHANNEL_LEVEL_ACTION_KEEP, PCNT_CHANNEL_LEVEL_ACTION_INVERSE));
    ESP_ERROR_CHECK(pcnt_channel_set_edge_action(chan_b, PCNT_CHANNEL_EDGE_ACTION_INCREASE, PCNT_CHANNEL_EDGE_ACTION_DECREASE));
    ESP_ERROR_CHECK(pcnt_channel_set_level_action(chan_b, PCNT_CHANNEL_LEVEL_ACTION_KEEP, PCNT_CHANNEL_LEVEL_ACTION_INVERSE));

    ESP_ERROR_CHECK(pcnt_unit_add_watch_point(unit, unit_cfg.high_limit));
    ESP_ERROR_CHECK(pcnt_unit_add_watch_point(unit, unit_cfg.low_limit));
    ESP_ERROR_CHECK(pcnt_unit_enable(unit));
    ESP_ERROR_CHECK(pcnt_unit_clear_count(unit));
    return pcnt_unit_start(unit);
}

void ZkBm1Drive::setWheelDiameter(float wheel_diameter_m) {
    if (std::isfinite(wheel_diameter_m) && wheel_diameter_m > 0.02f && wheel_diameter_m < 0.25f) {
        meters_per_count_ = (3.14159265358979323846f * wheel_diameter_m) / cfg::kEncoderCountsPerRev;
    }
}

esp_err_t ZkBm1Drive::init(float wheel_diameter_m) {
    setWheelDiameter(wheel_diameter_m);

    // 1. Initialize PCNT units for active drive wheels (2 in 2WD, 4 in 4WD)
    for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) {
        ESP_ERROR_CHECK(setupQuadraturePcnt(cfg::kPinEncA[i], cfg::kPinEncB[i], pcnt_[i]));
    }

    // 2. Configure 10 kHz, 10-bit LEDC timer for ZK-BM1 dual/quad H-bridge control
    ledc_timer_config_t timer_cfg = {};
    timer_cfg.speed_mode      = LEDC_LOW_SPEED_MODE;
    timer_cfg.duty_resolution = LEDC_TIMER_10_BIT;
    timer_cfg.timer_num       = LEDC_TIMER_0;
    timer_cfg.freq_hz         = cfg::kMotorPwmFreqHz; // 10 kHz
    timer_cfg.clk_cfg         = LEDC_AUTO_CLK;
    ESP_ERROR_CHECK(ledc_timer_config(&timer_cfg));

    // 3. Attach 2 LEDC PWM channels per hardware motor output (4 channels in 2WD/Paired-4WD, 8 in Indep-4WD)
    for (size_t m = 0; m < kHwPwmMotorCount; ++m) {
        ledc_channel_config_t ch_fwd = {};
        ch_fwd.gpio_num   = cfg::kPinMotorInFwd[m];
        ch_fwd.speed_mode = LEDC_LOW_SPEED_MODE;
        ch_fwd.channel    = static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + (m * 2));
        ch_fwd.timer_sel  = LEDC_TIMER_0;
        ch_fwd.duty       = 0;
        ch_fwd.hpoint     = 0;
        ESP_ERROR_CHECK(ledc_channel_config(&ch_fwd));

        ledc_channel_config_t ch_rev = ch_fwd;
        ch_rev.gpio_num = cfg::kPinMotorInRev[m];
        ch_rev.channel  = static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + (m * 2) + 1);
        ESP_ERROR_CHECK(ledc_channel_config(&ch_rev));
    }

    initialized_ = true;
    ESP_LOGI(TAG, "ZK-BM1 initialized: %uWD (%u PCNT units, %u LEDC PWM channels @ %lu Hz)",
             static_cast<unsigned>(cfg::kNumDriveWheels),
             static_cast<unsigned>(cfg::kNumDriveWheels),
             static_cast<unsigned>(kHwPwmMotorCount * 2),
             static_cast<unsigned long>(cfg::kMotorPwmFreqHz));
    return ESP_OK;
}

bool ZkBm1Drive::readEncoderDeltas(int32_t out_deltas[4]) {
    for (size_t i = 0; i < 4; ++i) out_deltas[i] = 0;
    if (!initialized_) return false;
    for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) {
        int cur = 0;
        if (pcnt_unit_get_count(pcnt_[i], &cur) != ESP_OK) return false;
        // Accumulated PCNT counts avoid loss caused by manually clearing a
        // moving encoder. Treat the API's 32-bit count as a wrapping counter.
        const uint32_t bits = static_cast<uint32_t>(cur) - static_cast<uint32_t>(last_count_[i]);
        const int64_t signed_delta = bits <= INT32_MAX ? bits : static_cast<int64_t>(bits) - (1LL << 32);
        const int64_t delta = signed_delta * cfg::kEncSign[i];
        last_count_[i] = cur;
        if (delta < INT32_MIN || delta > INT32_MAX) return false;
        total_counts_[i] += delta;
        out_deltas[i] = static_cast<int32_t>(delta);
    }
    return true;
}

void ZkBm1Drive::latchFault() {
    if (!fault_latched_) ESP_LOGE(TAG, "Drive I/O fault; motor output inhibited until reboot");
    fault_latched_ = true;
    for (size_t i = 0; i < 4; ++i) {
        last_duty_[i] = integral_[i] = target_v_[i] = 0;
    }
    // Best-effort low output independently on all configured channels.
    for (size_t ch = 0; ch < kHwPwmMotorCount * 2; ++ch)
        (void)ledc_stop(LEDC_LOW_SPEED_MODE, static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + ch), 0);
}

void ZkBm1Drive::setSideSpeedTargets(float left_m_s, float right_m_s) {
    if (!std::isfinite(left_m_s) || !std::isfinite(right_m_s)) {
        left_m_s  = 0.0f;
        right_m_s = 0.0f;
    }
    const float cl_l = std::clamp(left_m_s,  -cfg::kMaxWheelSpeedMps, cfg::kMaxWheelSpeedMps);
    const float cl_r = std::clamp(right_m_s, -cfg::kMaxWheelSpeedMps, cfg::kMaxWheelSpeedMps);

    target_v_[WHEEL_FL] = cl_l;
    target_v_[WHEEL_FR] = cl_r;
    target_v_[WHEEL_RL] = (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD) ? cl_l : 0.0f;
    target_v_[WHEEL_RR] = (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD) ? cl_r : 0.0f;
}

void ZkBm1Drive::setWheelSpeedTargets(const std::array<float, 4>& wheel_targets_m_s) {
    for (size_t i = 0; i < 4; ++i) {
        float v = (i < cfg::kNumDriveWheels && std::isfinite(wheel_targets_m_s[i]))
                  ? std::clamp(wheel_targets_m_s[i], -cfg::kMaxWheelSpeedMps, cfg::kMaxWheelSpeedMps)
                  : 0.0f;
        target_v_[i] = v;
    }
}

void ZkBm1Drive::writeZkBm1Channel(size_t hw_motor_idx, float duty_norm) {
    if (!initialized_ || hw_motor_idx >= kHwPwmMotorCount) return;

    if (fault_latched_) return;
    if (!std::isfinite(duty_norm)) { latchFault(); return; }
    float signed_duty = cfg::kBenchTestNoMotors ? 0.0f :
        std::clamp(duty_norm * cfg::kMotorSign[hw_motor_idx], -cfg::kMaxMotorDuty, cfg::kMaxMotorDuty);
    const float previous = last_duty_[hw_motor_idx];
    // Coast for one control iteration before reversing the applied PWM.
    if (previous * signed_duty < 0.0f) signed_duty = 0.0f;
    const uint32_t pwm_val = static_cast<uint32_t>(std::fabs(signed_duty) * 1023.0f);
    const auto ch_fwd = static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + (hw_motor_idx * 2));
    const auto ch_rev = static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + (hw_motor_idx * 2) + 1);
    auto set = [](ledc_channel_t channel, uint32_t value) {
        return ledc_set_duty(LEDC_LOW_SPEED_MODE, channel, value) == ESP_OK &&
               ledc_update_duty(LEDC_LOW_SPEED_MODE, channel) == ESP_OK;
    };
    bool ok = false;
    if (pwm_val < 4) {
        const bool fwd_off = set(ch_fwd, 0);
        const bool rev_off = set(ch_rev, 0);
        ok = fwd_off && rev_off;
        signed_duty = 0.0f;
    } else if (signed_duty > 0.0f) {
        ok = set(ch_rev, 0) && set(ch_fwd, pwm_val);
    } else {
        ok = set(ch_fwd, 0) && set(ch_rev, pwm_val);
    }
    if (!ok) { latchFault(); return; }
    last_duty_[hw_motor_idx] = std::copysign(static_cast<float>(pwm_val) / 1023.0f, signed_duty);
    if (signed_duty == 0.0f) last_duty_[hw_motor_idx] = 0.0f;
}

void ZkBm1Drive::updatePid(float dt_s, bool motors_enabled, DriveTelemetry& out_telem) {
    int32_t deltas[4];
    if (!readEncoderDeltas(deltas)) { latchFault(); return; }
    motors_enabled = motors_enabled && healthy();

    if (!std::isfinite(dt_s) || dt_s <= 0.0f) { latchFault(); return; }
    const float safe_dt = std::clamp(dt_s, 0.001f, 0.050f);
    constexpr float kVelAlpha = cfg::kEncoderVelocityAlpha; // ~50 ms LPF at 200 Hz eliminates 0.031 m/s tick quantization
    constexpr float kKp       = cfg::kMotorKp;
    constexpr float kKi       = cfg::kMotorKi;

    // 1. Update filtered linear velocity for every active wheel
    for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) {
        const float raw_v = (deltas[i] * meters_per_count_) / safe_dt;
        v_filt_[i] = kVelAlpha * raw_v + (1.0f - kVelAlpha) * v_filt_[i];
    }

    // 2. Compute side-mean velocities and 4WD front-vs-rear slip disagreement
    if constexpr (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD) {
        out_telem.v_left_mean_m_s  = 0.5f * (v_filt_[WHEEL_FL] + v_filt_[WHEEL_RL]);
        out_telem.v_right_mean_m_s = 0.5f * (v_filt_[WHEEL_FR] + v_filt_[WHEEL_RR]);
        out_telem.four_wd_slip_diff_m_s = 0.5f * (
            std::fabs(v_filt_[WHEEL_FL] - v_filt_[WHEEL_RL]) +
            std::fabs(v_filt_[WHEEL_FR] - v_filt_[WHEEL_RR])
        );
    } else {
        out_telem.v_left_mean_m_s       = v_filt_[WHEEL_FL];
        out_telem.v_right_mean_m_s      = v_filt_[WHEEL_FR];
        out_telem.four_wd_slip_diff_m_s = 0.0f;
    }
    out_telem.v_linear_m_s = 0.5f * (out_telem.v_left_mean_m_s + out_telem.v_right_mean_m_s);

    // 3. Execute closed-loop PI control per hardware PWM channel
    if (!motors_enabled) {
        for (size_t i = 0; i < 4; ++i) integral_[i] = 0.0f;
        for (size_t m = 0; m < kHwPwmMotorCount; ++m) writeZkBm1Channel(m, 0.0f);
    } else {
        for (size_t m = 0; m < kHwPwmMotorCount; ++m) {
            const float target = target_v_[m];
            const float meas   = (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD && cfg::kFourWdPairedPwm)
                                 ? ((m == 0) ? out_telem.v_left_mean_m_s : out_telem.v_right_mean_m_s)
                                 : v_filt_[m];

            if (std::fabs(target) < 0.005f) {
                integral_[m] = 0.0f;
                writeZkBm1Channel(m, 0.0f);
            } else {
                const float err = target - meas;
                const float candidate = std::clamp(integral_[m] + err * safe_dt, -0.5f, 0.5f);
                const float candidate_output = kKp * err + kKi * candidate;
                // Do not integrate farther into saturation.
                if ((candidate_output <= cfg::kMaxMotorDuty || err < 0) &&
                    (candidate_output >= -cfg::kMaxMotorDuty || err > 0)) integral_[m] = candidate;
                writeZkBm1Channel(m, kKp * err + kKi * integral_[m]);
            }
        }
    }

    // 4. Populate telemetry snapshot
    for (size_t i = 0; i < 4; ++i) {
        out_telem.v_wheel_m_s[i] = (i < cfg::kNumDriveWheels) ? v_filt_[i] : 0.0f;
        out_telem.pcnt_total[i]  = (i < cfg::kNumDriveWheels) ? static_cast<int32_t>(std::clamp<int64_t>(total_counts_[i], INT32_MIN, INT32_MAX)) : 0;
        if (i < kHwPwmMotorCount) {
            out_telem.pwm_pct[i] = last_duty_[i] * 100.0f;
        } else if (cfg::kDriveLayout == cfg::DriveLayout::FOUR_WD && cfg::kFourWdPairedPwm) {
            out_telem.pwm_pct[i] = last_duty_[i - 2] * 100.0f; // Mirror side PWM in paired 4WD
        } else {
            out_telem.pwm_pct[i] = 0.0f;
        }
    }
}

void ZkBm1Drive::stopAndResetPid() {
    for (size_t i = 0; i < 4; ++i) {
        target_v_[i] = 0.0f;
        integral_[i] = 0.0f;
    }
    coastStop();
}

void ZkBm1Drive::coastStop() {
    for (size_t m = 0; m < kHwPwmMotorCount; ++m) {
        writeZkBm1Channel(m, 0.0f);
    }
}

void ZkBm1Drive::activeBrake() {
    for (size_t i = 0; i < 4; ++i) {
        target_v_[i]  = 0.0f;
        integral_[i]  = 0.0f;
        last_duty_[i] = 0.0f;
    }
    if (!healthy() || cfg::kBenchTestNoMotors) return;

    // ZK-BM1 Active Electronic Brake: Drive both inputs HIGH (1023)
    for (size_t ch = 0; ch < kHwPwmMotorCount * 2; ++ch) {
        const auto channel = static_cast<ledc_channel_t>(LEDC_CHANNEL_0 + ch);
        if (ledc_set_duty(LEDC_LOW_SPEED_MODE, channel, 1023) != ESP_OK ||
            ledc_update_duty(LEDC_LOW_SPEED_MODE, channel) != ESP_OK) { latchFault(); return; }
    }
}

} // namespace robot