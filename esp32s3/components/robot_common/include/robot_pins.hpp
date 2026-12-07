#pragma once
#include "robot_config.hpp"

namespace robot::pins {

// 1. Dedicated IMU I2C0 Bus (ICM-42688-P @ 1 MHz)
inline constexpr auto imu_sda          = cfg::kPinImuSda;
inline constexpr auto imu_scl          = cfg::kPinImuScl;
inline constexpr auto imu_int1         = cfg::kPinImuInt1;

// 2. Housekeeping I2C1 Bus (R002 INA226 + MMC5983MA @ 400 kHz)
inline constexpr auto sensors_sda      = cfg::kPinSensorsSda;
inline constexpr auto sensors_scl      = cfg::kPinSensorsScl;

// 3. Dedicated ToF SPI3 Bus (VL53L8CX @ 3 MHz)
inline constexpr auto tof_cs           = cfg::kPinTofCs;
inline constexpr auto tof_sclk         = cfg::kPinTofSclk;
inline constexpr auto tof_mosi         = cfg::kPinTofMosi;
inline constexpr auto tof_miso         = cfg::kPinTofMiso;

// 4. Luckfox Pico Pro UART1 Link (921,600 baud)
inline constexpr auto link_tx          = cfg::kPinLuckfoxTx;
inline constexpr auto link_rx          = cfg::kPinLuckfoxRx;

// 5. ZK-BM1 Motor Drivers (Wheel 0 = Left MG310, Wheel 1 = Right MG310)
inline constexpr auto motor_left_fwd   = cfg::kPinMotorInFwd[0];
inline constexpr auto motor_left_rev   = cfg::kPinMotorInRev[0];
inline constexpr auto motor_right_fwd  = cfg::kPinMotorInFwd[1];
inline constexpr auto motor_right_rev  = cfg::kPinMotorInRev[1];
inline constexpr auto motor_rl_fwd     = cfg::kPinMotorInFwd[2];
inline constexpr auto motor_rl_rev     = cfg::kPinMotorInRev[2];
inline constexpr auto motor_rr_fwd     = cfg::kPinMotorInFwd[3];
inline constexpr auto motor_rr_rev     = cfg::kPinMotorInRev[3];

// 6. MG310 Hall Quadrature Encoders (13 PPR -> 260 PPR output -> 1040 X4 ticks/rev)
inline constexpr auto encoder_left_a   = cfg::kPinEncA[0];
inline constexpr auto encoder_left_b   = cfg::kPinEncB[0];
inline constexpr auto encoder_right_a  = cfg::kPinEncA[1];
inline constexpr auto encoder_right_b  = cfg::kPinEncB[1];
inline constexpr auto encoder_rl_a     = cfg::kPinEncA[2];
inline constexpr auto encoder_rl_b     = cfg::kPinEncB[2];
inline constexpr auto encoder_rr_a     = cfg::kPinEncA[3];
inline constexpr auto encoder_rr_b     = cfg::kPinEncB[3];

// 7. US-100 Ultrasonic Sensor (UART2)
inline constexpr auto ultrasonic_tx    = cfg::kPinUs100Tx;
inline constexpr auto ultrasonic_rx    = cfg::kPinUs100Rx;

// 8. Hardware Controls & Status LED
inline constexpr auto mode_switch_pin  = cfg::kPinModeSwitch;
inline constexpr auto estop_button_pin = cfg::kPinEstopButton;
inline constexpr auto status_led_pin   = cfg::kPinStatusLed;

} // namespace robot::pins