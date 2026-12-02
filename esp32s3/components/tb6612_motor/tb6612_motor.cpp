#include "tb6612_motor.hpp"
#include <algorithm>
#include <cmath>
#include "robot_config.hpp"

namespace robot {

static esp_err_t setup_quadrature_pcnt(gpio_num_t pin_a, gpio_num_t pin_b, pcnt_unit_handle_t& unit) {
    pcnt_unit_config_t unit_cfg = {};
    unit_cfg.high_limit = 30000;
    unit_cfg.low_limit  = -30000;
    ESP_ERROR_CHECK(pcnt_new_unit(&unit_cfg, &unit));

    pcnt_glitch_filter_config_t filter_cfg = {};
    filter_cfg.max_glitch_ns = 1000;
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

    ESP_ERROR_CHECK(pcnt_unit_enable(unit));
    ESP_ERROR_CHECK(pcnt_unit_clear_count(unit));
    return pcnt_unit_start(unit);
}

void Tb6612AndEncoders::setWheelDiameter(float wheel_diameter_m) {
    if (wheel_diameter_m > 0.02f && wheel_diameter_m < 0.25f) {
        meters_per_count_ = (3.14159265358979323846f * wheel_diameter_m) / cfg::kEncoderCountsPerRev;
    }
}

esp_err_t Tb6612AndEncoders::init(float wheel_diameter_m) {
    setWheelDiameter(wheel_diameter_m);
    ESP_ERROR_CHECK(setup_quadrature_pcnt(cfg::kPinEncLeftA, cfg::kPinEncLeftB, pcnt_left_));
    ESP_ERROR_CHECK(setup_quadrature_pcnt(cfg::kPinEncRightA, cfg::kPinEncRightB, pcnt_right_));

    gpio_config_t io_cfg = {};
    io_cfg.mode         = GPIO_MODE_OUTPUT;
    io_cfg.pin_bit_mask = (1ULL << cfg::kPinAin1) | (1ULL << cfg::kPinAin2) |
                          (1ULL << cfg::kPinBin1) | (1ULL << cfg::kPinBin2) |
                          (1ULL << cfg::kPinStby);
    ESP_ERROR_CHECK(gpio_config(&io_cfg));
    gpio_set_level(cfg::kPinStby, cfg::kBenchTestNoMotors ? 0 : 1);

    ledc_timer_config_t timer_cfg = {};
    timer_cfg.speed_mode      = LEDC_LOW_SPEED_MODE;
    timer_cfg.duty_resolution = LEDC_TIMER_10_BIT;
    timer_cfg.timer_num       = LEDC_TIMER_0;
    timer_cfg.freq_hz         = 20000;
    timer_cfg.clk_cfg         = LEDC_AUTO_CLK;
    ESP_ERROR_CHECK(ledc_timer_config(&timer_cfg));

    ledc_channel_config_t ch_a = {};
    ch_a.gpio_num   = cfg::kPinPwmA;
    ch_a.speed_mode = LEDC_LOW_SPEED_MODE;
    ch_a.channel    = LEDC_CHANNEL_0;
    ch_a.timer_sel  = LEDC_TIMER_0;
    ch_a.duty       = 0;
    ESP_ERROR_CHECK(ledc_channel_config(&ch_a));

    ledc_channel_config_t ch_b = ch_a;
    ch_b.gpio_num = cfg::kPinPwmB;
    ch_b.channel  = LEDC_CHANNEL_1;
    ESP_ERROR_CHECK(ledc_channel_config(&ch_b));

    initialized_ = true;
    return ESP_OK;
}

void Tb6612AndEncoders::readAndDeltaEncoders(int32_t& delta_left, int32_t& delta_right) {
    if (!initialized_) {
        delta_left = 0;
        delta_right = 0;
        return;
    }
    int cur_l = 0, cur_r = 0;
    pcnt_unit_get_count(pcnt_left_, &cur_l);
    pcnt_unit_get_count(pcnt_right_, &cur_r);

    delta_left  = (cur_l - last_count_left_)  * cfg::kLeftEncSign;
    delta_right = (cur_r - last_count_right_) * cfg::kRightEncSign;
    last_count_left_  = cur_l;
    last_count_right_ = cur_r;

    total_counts_left_  += delta_left;
    total_counts_right_ += delta_right;

    if (std::abs(cur_l) > 20000) { pcnt_unit_clear_count(pcnt_left_);  last_count_left_  = 0; }
    if (std::abs(cur_r) > 20000) { pcnt_unit_clear_count(pcnt_right_); last_count_right_ = 0; }
}

void Tb6612AndEncoders::setWheelSpeedTargets(float left_m_s, float right_m_s) {
    if (!std::isfinite(left_m_s) || !std::isfinite(right_m_s)) {
        target_v_left_  = 0.0f;
        target_v_right_ = 0.0f;
        return;
    }
    target_v_left_  = std::clamp(left_m_s,  -cfg::kMaxWheelSpeedMps, cfg::kMaxWheelSpeedMps);
    target_v_right_ = std::clamp(right_m_s, -cfg::kMaxWheelSpeedMps, cfg::kMaxWheelSpeedMps);
}

void Tb6612AndEncoders::setMotorPwm(bool is_left, float duty_norm) {
    const float signed_duty = std::clamp(
        duty_norm * (is_left ? cfg::kLeftMotorSign : cfg::kRightMotorSign), -1.0f, 1.0f);

    if (is_left) last_duty_left_  = signed_duty;
    else         last_duty_right_ = signed_duty;

    if (cfg::kBenchTestNoMotors) return;

    gpio_num_t in1 = is_left ? cfg::kPinAin1 : cfg::kPinBin1;
    gpio_num_t in2 = is_left ? cfg::kPinAin2 : cfg::kPinBin2;
    ledc_channel_t ch = is_left ? LEDC_CHANNEL_0 : LEDC_CHANNEL_1;

    if (signed_duty >= 0.0f) {
        gpio_set_level(in1, 1);
        gpio_set_level(in2, 0);
    } else {
        gpio_set_level(in1, 0);
        gpio_set_level(in2, 1);
    }
    uint32_t duty = static_cast<uint32_t>(std::fabs(signed_duty) * 1023.0f);
    ledc_set_duty(LEDC_LOW_SPEED_MODE, ch, duty);
    ledc_update_duty(LEDC_LOW_SPEED_MODE, ch);
}

void Tb6612AndEncoders::updatePid(float dt_s, bool motors_enabled, float& out_v_left_m_s, float& out_v_right_m_s) {
    int32_t dl = 0, dr = 0;
    readAndDeltaEncoders(dl, dr);

    const float safe_dt = std::clamp(dt_s, 0.001f, 0.050f);
    const float raw_v_l = (dl * meters_per_count_) / safe_dt;
    const float raw_v_r = (dr * meters_per_count_) / safe_dt;

    // 50 ms time-constant EMA filter (alpha = 0.18 at 200 Hz) removes 0.031 m/s single-tick quantization steps
    constexpr float kVelAlpha = 0.18f;
    v_left_filt_  = kVelAlpha * raw_v_l + (1.0f - kVelAlpha) * v_left_filt_;
    v_right_filt_ = kVelAlpha * raw_v_r + (1.0f - kVelAlpha) * v_right_filt_;

    out_v_left_m_s  = v_left_filt_;
    out_v_right_m_s = v_right_filt_;

    if (!motors_enabled || (std::fabs(target_v_left_) < 0.005f && std::fabs(target_v_right_) < 0.005f)) {
        integral_left_  = 0.0f;
        integral_right_ = 0.0f;
        setMotorPwm(true, 0.0f);
        setMotorPwm(false, 0.0f);
        return;
    }

    if (!cfg::kBenchTestNoMotors) {
        gpio_set_level(cfg::kPinStby, 1);
    }

    constexpr float kKp = 1.8f;
    constexpr float kKi = 4.5f;

    float err_l = target_v_left_  - v_left_filt_;
    float err_r = target_v_right_ - v_right_filt_;
    integral_left_  = std::clamp(integral_left_  + err_l * safe_dt, -0.5f, 0.5f);
    integral_right_ = std::clamp(integral_right_ + err_r * safe_dt, -0.5f, 0.5f);

    setMotorPwm(true,  kKp * err_l + kKi * integral_left_);
    setMotorPwm(false, kKp * err_r + kKi * integral_right_);
}

void Tb6612AndEncoders::stopAndResetPid() {
    target_v_left_  = 0.0f;
    target_v_right_ = 0.0f;
    integral_left_  = 0.0f;
    integral_right_ = 0.0f;
    setMotorPwm(true, 0.0f);
    setMotorPwm(false, 0.0f);
}

void Tb6612AndEncoders::emergencyStop() {
    gpio_set_level(cfg::kPinStby, 0);
    stopAndResetPid();
}

} // namespace robot