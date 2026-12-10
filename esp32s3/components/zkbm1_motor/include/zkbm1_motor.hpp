#pragma once
#include <array>
#include <cstdint>
#include <cstddef>
#include "esp_err.h"
#include "driver/pulse_cnt.h"
#include "driver/ledc.h"
#include "driver/gpio.h"
#include "robot_config.hpp"

namespace robot {

// Canonical wheel slot indices across 2WD and 4WD builds
enum WheelIndex : size_t {
    WHEEL_FL = 0, // 2WD Left  | 4WD Front-Left
    WHEEL_FR = 1, // 2WD Right | 4WD Front-Right
    WHEEL_RL = 2, // Unused    | 4WD Rear-Left
    WHEEL_RR = 3  // Unused    | 4WD Rear-Right
};

struct DriveTelemetry {
    float   v_wheel_m_s[4]{0.0f, 0.0f, 0.0f, 0.0f};
    float   v_left_mean_m_s{0.0f};
    float   v_right_mean_m_s{0.0f};
    float   v_linear_m_s{0.0f};
    float   four_wd_slip_diff_m_s{0.0f}; // Front-vs-rear wheel speed discrepancy (0 in 2WD)
    float   pwm_pct[4]{0.0f, 0.0f, 0.0f, 0.0f};
    int32_t pcnt_total[4]{0, 0, 0, 0};
};

class ZkBm1Drive {
public:
    esp_err_t init(float wheel_diameter_m = cfg::kWheelDiameterM);
    void setWheelDiameter(float wheel_diameter_m);

    // Commands left-side and right-side wheel linear velocity targets (m/s)
    // Automatically clamps to +/-kMaxWheelSpeedMps and rejects NaN/Inf.
    void setSideSpeedTargets(float left_m_s, float right_m_s);

    // Optional per-wheel velocity targets for 4WD testing/tuning
    void setWheelSpeedTargets(const std::array<float, 4>& wheel_targets_m_s);

    // Runs 200 Hz PCNT readout, 50 ms velocity LPF, and per-wheel closed-loop PI control
    void updatePid(float dt_s, bool motors_enabled, DriveTelemetry& out_telem);

    void stopAndResetPid();
    void coastStop();    // ZK-BM1 Coast: INx = 0, INy = 0
    void activeBrake();  // ZK-BM1 Electronic Brake: INx = 100%, INy = 100%

    float targetLeftSpeed()  const noexcept { return target_v_[WHEEL_FL]; }
    float targetRightSpeed() const noexcept { return target_v_[WHEEL_FR]; }
    bool healthy() const noexcept { return initialized_ && !fault_latched_; }
    size_t activeWheelCount() const noexcept { return cfg::kNumDriveWheels; }

private:
    static esp_err_t setupQuadraturePcnt(gpio_num_t pin_a, gpio_num_t pin_b, pcnt_unit_handle_t& unit);
    bool readEncoderDeltas(int32_t out_deltas[4]);
    void latchFault();
    void writeZkBm1Channel(size_t hw_motor_idx, float duty_norm);

    pcnt_unit_handle_t pcnt_[4]{nullptr, nullptr, nullptr, nullptr};
    int     last_count_[4]{0, 0, 0, 0};
    int64_t total_counts_[4]{0, 0, 0, 0};

    float meters_per_count_{0.0001449966f}; // pi * 0.0480 / 1040.0
    float target_v_[4]{0.0f, 0.0f, 0.0f, 0.0f};
    float v_filt_[4]{0.0f, 0.0f, 0.0f, 0.0f};
    float integral_[4]{0.0f, 0.0f, 0.0f, 0.0f};
    float last_duty_[4]{0.0f, 0.0f, 0.0f, 0.0f};
    bool  initialized_{false};
    bool fault_latched_{false};
};

} // namespace robot