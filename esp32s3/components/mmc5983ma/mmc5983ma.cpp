#include "mmc5983ma.hpp"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace robot {

esp_err_t Mmc5983ma::init(i2c_master_bus_handle_t bus_handle, uint32_t scl_speed_hz) {
    i2c_device_config_t dev_cfg = {};
    dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev_cfg.device_address  = 0x30; // Fixed I2C address of MMC5983MA
    dev_cfg.scl_speed_hz    = scl_speed_hz;

    esp_err_t err = i2c_master_bus_add_device(bus_handle, &dev_cfg, &dev_);
    if (err != ESP_OK) return err;

    uint8_t reg_prod_id = 0x2F, prod_id = 0;
    err = i2c_master_transmit_receive(dev_, &reg_prod_id, 1, &prod_id, 1, 20);
    if (err != ESP_OK || prod_id != 0x30) return ESP_ERR_NOT_FOUND;

    // Control Reg 0 (0x09): Do SET (0x08) and enable Auto_SR_en (0x20)
    uint8_t cmd_set[2] = {0x09, 0x28};
    err = i2c_master_transmit(dev_, cmd_set, 2, 20);
    if (err != ESP_OK) return err;
    vTaskDelay(pdMS_TO_TICKS(2));

    // Control Reg 1 (0x0A): 100 Hz BW (0x00)
    uint8_t cmd_bw[2] = {0x0A, 0x00};
    err = i2c_master_transmit(dev_, cmd_bw, 2, 20);
    if (err != ESP_OK) return err;

    // Control Reg 2 (0x0B): Continuous mode @ 50 Hz (0x0B)
    uint8_t cmd_cm[2] = {0x0B, 0x0B};
    return i2c_master_transmit(dev_, cmd_cm, 2, 20);
}

esp_err_t Mmc5983ma::readMagUt(float& mx_ut, float& my_ut, float& mz_ut) {
    uint8_t start_reg = 0x00;
    uint8_t rx[7] = {};
    esp_err_t err = i2c_master_transmit_receive(dev_, &start_reg, 1, rx, 7, 20);
    if (err != ESP_OK) return err;

    uint32_t raw_x = (static_cast<uint32_t>(rx[0]) << 10) | (static_cast<uint32_t>(rx[1]) << 2) | ((rx[6] >> 6) & 0x03);
    uint32_t raw_y = (static_cast<uint32_t>(rx[2]) << 10) | (static_cast<uint32_t>(rx[3]) << 2) | ((rx[6] >> 4) & 0x03);
    uint32_t raw_z = (static_cast<uint32_t>(rx[4]) << 10) | (static_cast<uint32_t>(rx[5]) << 2) | ((rx[6] >> 2) & 0x03);

    constexpr float kScaleUt = 1.0f / 163.84f;
    mx_ut = (static_cast<int32_t>(raw_x) - 131072) * kScaleUt;
    my_ut = (static_cast<int32_t>(raw_y) - 131072) * kScaleUt;
    mz_ut = (static_cast<int32_t>(raw_z) - 131072) * kScaleUt;
    return ESP_OK;
}

} // namespace robot