#pragma once

#include <cstdint>
#include <algorithm>
#include "driver/gpio.h"
#include "driver/uart.h"
#include "driver/spi_master.h"
#include "driver/i2c_types.h"

namespace robot::cfg {

// ----------------- Hardware Presence & Bench-Test Flags -----------------
// Configured for your currently arrived parts (ESP32-S3, Luckfox, ICM-42688-P, 1x INA226, VL53L8CX, US-100, TB6612FNG)
inline constexpr bool kBenchTestNoMotors  = true;  // Set false once chassis & motors are connected
inline constexpr bool kEnableImu          = true;  // ICM-42688-P on dedicated I2C_NUM_0
inline constexpr bool kEnableTofSpi       = true;  // VL53L8CX on dedicated SPI3_HOST
inline constexpr bool kEnableIna226       = true;  // 1x INA226 (0x40) on I2C_NUM_1
inline constexpr bool kEnableSecondIna226 = false; // Set true when 2nd INA226 (0x41) arrives
inline constexpr bool kEnableMagnetometer = false; // Set true when MMC5983MA (0x30) arrives
inline constexpr bool kEnableUs100Uart    = true;  // US-100 on UART_NUM_2

// ----------------- 1. Dedicated High-Speed IMU I2C Bus (I2C_NUM_0) -----------------
// ICM-42688-P Pad Wiring:
//   VCC -> 3V3 (never 5V) | GND -> GND | SDA -> GPIO 8 | SCL -> GPIO 9
//   ADD -> GND (0x68)     | INT -> GPIO 4 | CL & DA -> Leave unconnected
inline constexpr i2c_port_num_t kImuI2cPort  = I2C_NUM_0;
inline constexpr gpio_num_t     kPinImuSda   = GPIO_NUM_8;
inline constexpr gpio_num_t     kPinImuScl   = GPIO_NUM_9;
inline constexpr gpio_num_t     kPinImuInt1  = GPIO_NUM_4;
inline constexpr uint8_t        kImuI2cAddr  = 0x68;    // ADD tied to GND (use 0x69 if tied to 3V3)
inline constexpr uint32_t       kImuI2cHz    = 1000000; // 1 MHz Fast-Mode Plus dedicated to IMU

// ----------------- 2. Secondary Housekeeping I2C Bus (I2C_NUM_1) -----------------
// Dedicated to INA226 (0x40, 0x41) and MMC5983MA Magnetometer (0x30) at 400 kHz
inline constexpr i2c_port_num_t kSensorsI2cPort = I2C_NUM_1;
inline constexpr gpio_num_t     kPinSensorsSda  = GPIO_NUM_11;
inline constexpr gpio_num_t     kPinSensorsScl  = GPIO_NUM_12;
inline constexpr uint32_t       kSensorsI2cHz   = 400000; // 400 kHz Fast-Mode spec for MMC5983MA & INA226

// Dual INA226 Addresses & Shunt
inline constexpr uint8_t  kIna226LeftAddr        = 0x40;
inline constexpr uint8_t  kIna226RightAddr       = 0x41;
inline constexpr float    kIna226ShuntOhms       = 0.100f;
inline constexpr float    kIna226MaxAmp          = (0.08192f / kIna226ShuntOhms); // ~0.819 A for R100 shunt
inline constexpr float    kBatteryLowCutoffVolts = 6.40f;
inline constexpr float    kBatteryRecoverVolts   = 6.80f;

// ----------------- 3. Dedicated VL53L8CX 8x8 ToF SPI Bus (SPI3_HOST) -----------------
inline constexpr spi_host_device_t kTofSpiHost = SPI3_HOST;
inline constexpr gpio_num_t kPinTofCs   = GPIO_NUM_39;
inline constexpr gpio_num_t kPinTofSclk = GPIO_NUM_40;
inline constexpr gpio_num_t kPinTofMosi = GPIO_NUM_47;
inline constexpr gpio_num_t kPinTofMiso = GPIO_NUM_48;
inline constexpr uint32_t   kTofSpiHz   = 3000000; // 3 MHz SPI clock

// ----------------- 4. US-100 Ultrasonic Sensor (UART_NUM_2) -----------------
inline constexpr uart_port_t kUs100UartPort = UART_NUM_2;
inline constexpr gpio_num_t  kPinUs100Tx    = GPIO_NUM_18;
inline constexpr gpio_num_t  kPinUs100Rx    = GPIO_NUM_21;
inline constexpr int         kUs100BaudRate = 9600;

// ----------------- 5. Quadrature Encoders (PCNT Units 0 & 1) -----------------
inline constexpr gpio_num_t kPinEncLeftA   = GPIO_NUM_1;
inline constexpr gpio_num_t kPinEncLeftB   = GPIO_NUM_2;
inline constexpr gpio_num_t kPinEncRightA  = GPIO_NUM_41;
inline constexpr gpio_num_t kPinEncRightB  = GPIO_NUM_42;
inline constexpr int32_t    kLeftEncSign   = +1;
inline constexpr int32_t    kRightEncSign  = -1;

// ----------------- 6. TB6612FNG Dual Motor Driver -----------------
// PWMA moved to GPIO 10 so GPIO 4 is dedicated to ICM-42688-P INT1
inline constexpr gpio_num_t kPinPwmA        = GPIO_NUM_10;
inline constexpr gpio_num_t kPinAin1        = GPIO_NUM_5;
inline constexpr gpio_num_t kPinAin2        = GPIO_NUM_6;
inline constexpr gpio_num_t kPinPwmB        = GPIO_NUM_7;
inline constexpr gpio_num_t kPinBin1        = GPIO_NUM_15;
inline constexpr gpio_num_t kPinBin2        = GPIO_NUM_16;
inline constexpr gpio_num_t kPinStby        = GPIO_NUM_17;
inline constexpr float      kLeftMotorSign  = +1.0f;
inline constexpr float      kRightMotorSign = +1.0f;

// ----------------- 7. Luckfox Pico Pro Link (UART_NUM_1) -----------------
inline constexpr uart_port_t kLuckfoxUartPort = UART_NUM_1;
inline constexpr gpio_num_t  kPinLuckfoxTx    = GPIO_NUM_43;
inline constexpr gpio_num_t  kPinLuckfoxRx    = GPIO_NUM_44;
inline constexpr int         kLuckfoxBaudRate = 921600;

// ----------------- 8. Hardware Buttons & Status LED -----------------
inline constexpr gpio_num_t kPinModeSwitch           = GPIO_NUM_3;
inline constexpr bool       kModePinIsLatchingSwitch = false;
inline constexpr gpio_num_t kPinEstopButton          = GPIO_NUM_0;
inline constexpr gpio_num_t kPinStatusLed            = GPIO_NUM_38;

// ----------------- Physical Robot Calibration Constants -----------------
inline constexpr float    kWheelDiameterM       = 0.0650f;
inline constexpr float    kTrackWidthM          = 0.1720f;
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