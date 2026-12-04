#pragma once
#include "robot_config.hpp"

namespace robot::pins {

inline constexpr auto imu_sda           = cfg::kPinImuSda;
inline constexpr auto imu_scl           = cfg::kPinImuScl;
inline constexpr auto imu_int1          = cfg::kPinImuInt1;
inline constexpr auto sensors_sda       = cfg::kPinSensorsSda;
inline constexpr auto sensors_scl       = cfg::kPinSensorsScl;
inline constexpr auto tof_cs            = cfg::kPinTofCs;
inline constexpr auto tof_sclk          = cfg::kPinTofSclk;
inline constexpr auto tof_mosi          = cfg::kPinTofMosi;
inline constexpr auto tof_miso          = cfg::kPinTofMiso;
inline constexpr auto link_tx           = cfg::kPinLuckfoxTx;
inline constexpr auto link_rx           = cfg::kPinLuckfoxRx;
inline constexpr auto motor_left_pwm    = cfg::kPinPwmA;
inline constexpr auto motor_left_in1    = cfg::kPinAin1;
inline constexpr auto motor_left_in2    = cfg::kPinAin2;
inline constexpr auto motor_right_pwm   = cfg::kPinPwmB;
inline constexpr auto motor_right_in1   = cfg::kPinBin1;
inline constexpr auto motor_right_in2   = cfg::kPinBin2;
inline constexpr auto motor_standby     = cfg::kPinStby;
inline constexpr auto encoder_left_a    = cfg::kPinEncLeftA;
inline constexpr auto encoder_left_b    = cfg::kPinEncLeftB;
inline constexpr auto encoder_right_a   = cfg::kPinEncRightA;
inline constexpr auto encoder_right_b   = cfg::kPinEncRightB;
inline constexpr auto ultrasonic_tx     = cfg::kPinUs100Tx;
inline constexpr auto ultrasonic_rx     = cfg::kPinUs100Rx;
inline constexpr auto mode_switch_pin   = cfg::kPinModeSwitch;
inline constexpr auto estop_button_pin  = cfg::kPinEstopButton;
inline constexpr auto status_led_pin   = cfg::kPinStatusLed;

} // namespace robot::pins