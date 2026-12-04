#pragma once

#include <cstdint>
#include <cstddef>
#include <algorithm>
#include "driver/gpio.h"
#include "driver/uart.h"
#include "driver/spi_master.h"
#include "driver/i2c_types.h"

namespace robot::cfg {

// ----------------- Drive Architecture Selection -----------------
enum class DriveLayout : uint8_t {
    TWO_WD  = 2, // 1x ZK-BM1 (2 rear drive motors + 2 front casters), 2 encoders, up to 2x INA226
    FOUR_WD = 4  // 2x ZK-BM1 (4 drive motors), 4 encoders, up to 4x INA226
};

// Switch between 2WD and 4WD here:
inline constexpr DriveLayout kDriveLayout    = DriveLayout::TWO_WD;
inline constexpr size_t      kNumDriveWheels = static_cast<size_t>(kDriveLayout);

// In 4WD mode:
//   false = 8 independent LEDC PWM channels (independent PID on all 4 wheels; GPIO 38 used for RL_IN2)
//   true  = 4 shared LEDC PWM channels (wire ZK-BM1 #2 IN1..4 in parallel with ZK-BM1 #1; frees GPIO 17, 38, 45, 46)
inline constexpr bool kFourWdPairedPwm = false;

// ----------------- Hardware Presence & Bench-Test Flags -----------------
inline constexpr bool kBenchTestNoMotors  = true;  // Set false once chassis, ZK-BM1 & battery are connected
inline constexpr bool kEnableImu          = true;  // ICM-42688-P on dedicated I2C_NUM_0 (1 MHz)
inline constexpr bool kEnableTofSpi       = true;  // VL53L8CX on dedicated SPI3_HOST (3 MHz)
inline constexpr bool kEnableUs100Uart    = true;  // US-100 on UART_NUM_2 (9600 baud)
inline constexpr bool kEnableMagnetometer = false; // Optional MMC5983MA (0x30) on I2C_NUM_1

// Per-wheel INA226 enable flags [0=FL/Left, 1=FR/Right, 2=RL, 3=RR]
// Allows bench testing with 1x INA226 now, then enabling 2x (2WD) or 4x (4WD) as modules arrive.
inline constexpr bool kEnableInaWheel[4] = {
    true,                                   // 0: FL / 2WD Left  (0x40)
    false,                                  // 1: FR / 2WD Right (0x41) -> set true when 2nd INA226 arrives
    (kDriveLayout == DriveLayout::FOUR_WD), // 2: RL (0x44)
    (kDriveLayout == DriveLayout::FOUR_WD)  // 3: RR (0x45)
};

// ----------------- 1. Dedicated High-Speed IMU I2C Bus (I2C_NUM_0) -----------------
inline constexpr i2c_port_num_t kImuI2cPort  = I2C_NUM_0;
inline constexpr gpio_num_t     kPinImuSda   = GPIO_NUM_8;
inline constexpr gpio_num_t     kPinImuScl   = GPIO_NUM_9;
inline constexpr gpio_num_t     kPinImuInt1  = GPIO_NUM_4;
inline constexpr uint8_t        kImuI2cAddr  = 0x68;    // ADD -> GND
inline constexpr uint32_t       kImuI2cHz    = 1000000; // 1 MHz Fast-Mode Plus

// ----------------- 2. Housekeeping I2C Bus (I2C_NUM_1 @ 400 kHz) -----------------
inline constexpr i2c_port_num_t kSensorsI2cPort = I2C_NUM_1;
inline constexpr gpio_num_t     kPinSensorsSda  = GPIO_NUM_11;
inline constexpr gpio_num_t     kPinSensorsScl  = GPIO_NUM_12;
inline constexpr uint32_t       kSensorsI2cHz   = 400000;

// 4x R002 (0.002 ohm) INA226 Current & Bus Voltage Monitors
// Addresses: A1/A0 = GND/GND (0x40), GND/VS (0x41), VS/GND (0x44), VS/VS (0x45)
inline constexpr uint8_t kIna226Addrs[4]  = {0x40, 0x41, 0x44, 0x45};
inline constexpr float   kIna226ShuntOhms = 0.002f; // R002 shunt
inline constexpr float   kIna226MaxAmp    = 10.0f;  // 0.305 mA/LSB with R002;

// Battery Pack Configuration (Set cell count: 2 for 2S, 3 for 3S, 4 for 4S LiHV)
inline constexpr uint8_t kBatteryCellCount      = 4; // 4S LiHV (15.4V nominal, 17.4V max)
inline constexpr float   kBatteryLowCutoffVolts = 3.25f * kBatteryCellCount; // 13.00V (4S) — safe under-load cutoff for 3.85V LiHV
inline constexpr float   kBatteryRecoverVolts   = 3.45f * kBatteryCellCount; // 13.80V (4S) — hysteresis recovery threshold

// ----------------- 3. Dedicated VL53L8CX 8x8 ToF SPI Bus (SPI3_HOST) -----------------
inline constexpr spi_host_device_t kTofSpiHost = SPI3_HOST;
inline constexpr gpio_num_t kPinTofCs   = GPIO_NUM_39;
inline constexpr gpio_num_t kPinTofSclk = GPIO_NUM_40;
inline constexpr gpio_num_t kPinTofMosi = GPIO_NUM_47;
inline constexpr gpio_num_t kPinTofMiso = GPIO_NUM_48;
inline constexpr uint32_t   kTofSpiHz   = 3000000;

// ----------------- 4. US-100 Ultrasonic Sensor (UART_NUM_2) -----------------
inline constexpr uart_port_t kUs100UartPort = UART_NUM_2;
inline constexpr gpio_num_t  kPinUs100Tx    = GPIO_NUM_18;
inline constexpr gpio_num_t  kPinUs100Rx    = GPIO_NUM_21;
inline constexpr int         kUs100BaudRate = 9600;

// ----------------- 5. Quadrature Encoders (PCNT Units 0..3) -----------------
// Wheel order: [0]=FL (or 2WD Left), [1]=FR (or 2WD Right), [2]=RL, [3]=RR
inline constexpr gpio_num_t kPinEncA[4]    = {GPIO_NUM_1,  GPIO_NUM_41, GPIO_NUM_13, GPIO_NUM_7};
inline constexpr gpio_num_t kPinEncB[4]    = {GPIO_NUM_2,  GPIO_NUM_42, GPIO_NUM_14, GPIO_NUM_10};
inline constexpr int32_t    kEncSign[4]    = {+1, -1, +1, -1}; // Flip per wheel during wheels-lifted test

// ----------------- 6. ZK-BM1 Dual 7A MOSFET Motor Drivers (10 kHz LEDC PWM) -----------------
// ZK-BM1 #1: Wheel 0 (IN1=5, IN2=6),   Wheel 1 (IN3=15, IN4=16)
// ZK-BM1 #2: Wheel 2 (IN1=17, IN2=38), Wheel 3 (IN3=45, IN4=46) [used when 4WD && !kFourWdPairedPwm]
inline constexpr gpio_num_t kPinMotorInFwd[4] = {GPIO_NUM_5,  GPIO_NUM_15, GPIO_NUM_17, GPIO_NUM_45};
inline constexpr gpio_num_t kPinMotorInRev[4] = {GPIO_NUM_6,  GPIO_NUM_16, GPIO_NUM_38, GPIO_NUM_46};
inline constexpr float      kMotorSign[4]     = {+1.0f, +1.0f, +1.0f, +1.0f};
inline constexpr uint32_t   kMotorPwmFreqHz   = 10000; // ZK-BM1 optocoupler maximum rating = 10 kHz

// ----------------- 7. Luckfox Pico Pro Link (UART_NUM_1) -----------------
inline constexpr uart_port_t kLuckfoxUartPort = UART_NUM_1;
inline constexpr gpio_num_t  kPinLuckfoxTx    = GPIO_NUM_43;
inline constexpr gpio_num_t  kPinLuckfoxRx    = GPIO_NUM_44;
inline constexpr int         kLuckfoxBaudRate = 921600;

// ----------------- 8. Hardware Buttons & Status LED -----------------
inline constexpr gpio_num_t kPinModeSwitch           = GPIO_NUM_3;
inline constexpr bool       kModePinIsLatchingSwitch = false;
inline constexpr gpio_num_t kPinEstopButton          = GPIO_NUM_0;
// GPIO 38 serves as Status LED in 2WD or Paired-PWM 4WD; disabled automatically in 8-channel Independent 4WD
inline constexpr gpio_num_t kPinStatusLed =
    (kDriveLayout == DriveLayout::FOUR_WD && !kFourWdPairedPwm) ? GPIO_NUM_NC : GPIO_NUM_38;

// ----------------- Physical Robot Calibration Constants -----------------
inline constexpr float    kWheelDiameterM       = 0.0650f;
inline constexpr float    kTrackWidthM          = 0.1720f; // Effective turning track width (calibrate via 10 turns)
inline constexpr float    kEncoderCountsPerRev  = 1320.0f;
inline constexpr float    kMaxWheelSpeedMps     = 0.80f;
inline constexpr uint64_t kCmdWatchdogTimeoutUs = 300000ULL;
inline constexpr float    kCurrentEmaAlpha      = 0.15f;

// Wi-Fi Credentials & UDP Telemetry Target
inline constexpr const char* kWifiSsid      = "NEUMA_ROVER_AP";
inline constexpr const char* kWifiPassword  = "neuma12345";
inline constexpr const char* kLaptopUdpIp   = "192.168.4.2";
inline constexpr uint16_t    kLaptopUdpPort = 9999;

} // namespace robot::cfg