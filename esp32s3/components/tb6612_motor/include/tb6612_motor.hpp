#pragma once
#include <cstdint>
#include "esp_err.h"
#include "driver/pulse_cnt.h"
#include "driver/ledc.h"
#include "driver/gpio.h"

namespace robot {

class Tb6612AndEncoders {
public:
    esp_err_t init(float wheel_diameter_m = 0.0650f);
    void setWheelDiameter(float wheel_diameter_m);
    void readAndDeltaEncoders(int32_t& delta_left, int32_t& delta_right);
    void setWheelSpeedTargets(float left_m_s, float right_m_s);
    void updatePid(float dt_s, bool motors_enabled, float& out_v_left_m_s, float& out_v_right_m_s);
    void stopAndResetPid();
    void emergencyStop();

    int32_t totalLeftCounts()  const noexcept { return total_counts_left_; }
    int32_t totalRightCounts() const noexcept { return total_counts_right_; }
    float   targetLeftSpeed()  const noexcept { return target_v_left_; }
    float   targetRightSpeed() const noexcept { return target_v_right_; }
    float   pwmLeftPct()       const noexcept { return last_duty_left_ * 100.0f; }
    float   pwmRightPct()      const noexcept { return last_duty_right_ * 100.0f; }

private:
    void setMotorPwm(bool is_left, float duty_norm);

    pcnt_unit_handle_t pcnt_left_{nullptr};
    pcnt_unit_handle_t pcnt_right_{nullptr};
    int     last_count_left_{0};
    int     last_count_right_{0};
    int32_t total_counts_left_{0};
    int32_t total_counts_right_{0};

    float meters_per_count_{0.000154699f};
    float target_v_left_{0.0f};
    float target_v_right_{0.0f};
    float v_left_filt_{0.0f};
    float v_right_filt_{0.0f};
    float integral_left_{0.0f};
    float integral_right_{0.0f};
    float last_duty_left_{0.0f};
    float last_duty_right_{0.0f};
    bool  initialized_{false};
};

} // namespace robot