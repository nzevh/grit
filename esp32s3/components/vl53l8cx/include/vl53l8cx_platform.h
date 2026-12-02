#ifndef _VL53L8CX_PLATFORM_H_
#define _VL53L8CX_PLATFORM_H_

#include <stdint.h>
#include <string.h>
#include "driver/spi_master.h"
#include "driver/gpio.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Configure 1 target per zone to minimize SPI payload size and maximize frame rate.
 */
#ifndef VL53L8CX_NB_TARGET_PER_ZONE
#define VL53L8CX_NB_TARGET_PER_ZONE   1U
#endif

/**
 * Platform handle structure used by ST's VL53L8CX ULD API.
 */
typedef struct {
    uint16_t            address;
    spi_device_handle_t spi_handle;
    gpio_num_t          lpn_pin;
    gpio_num_t          int_pin;
    gpio_num_t          spi_i2c_n_pin;
    gpio_num_t          ncs_pin;
} VL53L8CX_Platform;

/**
 * Helper to initialize the ESP-IDF SPI bus, GPIO pins, and attach the VL53L8CX.
 */
esp_err_t VL53L8CX_Platform_Init_SPI(
    VL53L8CX_Platform *p_platform,
    spi_host_device_t host,
    gpio_num_t mosi_pin,
    gpio_num_t miso_pin,
    gpio_num_t sclk_pin,
    gpio_num_t ncs_pin,
    gpio_num_t lpn_pin,
    gpio_num_t int_pin,
    gpio_num_t spi_i2c_n_pin,
    int clock_speed_hz
);

/* Mandatory ULD Platform Functions */
uint8_t VL53L8CX_RdByte(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t *p_value);
uint8_t VL53L8CX_WrByte(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t value);
uint8_t VL53L8CX_RdMulti(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t *p_values, uint32_t size);
uint8_t VL53L8CX_WrMulti(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t *p_values, uint32_t size);
uint8_t VL53L8CX_Reset_Sensor(VL53L8CX_Platform *p_platform);
void    VL53L8CX_SwapBuffer(uint8_t *buffer, uint16_t size);
uint8_t VL53L8CX_WaitMs(VL53L8CX_Platform *p_platform, uint32_t TimeMs);

#ifdef __cplusplus
}
#endif

#endif /* _VL53L8CX_PLATFORM_H_ */