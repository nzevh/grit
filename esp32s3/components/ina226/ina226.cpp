#include "ina226.hpp"
#include <algorithm>
#include <cmath>
#include "esp_log.h"

namespace robot {

static const char* TAG = "INA226";

esp_err_t Ina226::writeReg16(uint8_t reg, uint16_t val) {
    uint8_t buf[3] = {reg, static_cast<uint8_t>(val >> 8), static_cast<uint8_t>(val & 0xFF)};
    return i2c_master_transmit(dev_, buf, sizeof(buf), 20);
}

esp_err_t Ina226::readReg16(uint8_t reg, uint16_t& val) {
    uint8_t rx[2] = {0, 0};
    esp_err_t err = i2c_master_transmit_receive(dev_, &reg, 1, rx, 2, 20);
    if (err == ESP_OK) {
        val = static_cast<uint16_t>((rx[0] << 8) | rx[1]);
    }
    return err;
}

esp_err_t Ina226::init(i2c_master_bus_handle_t bus_handle, uint8_t i2c_addr,
                       uint32_t scl_speed_hz, float shunt_ohms, float max_amps) {
    online_ = false;
    if (bus_handle == nullptr || shunt_ohms <= 0.0f) return ESP_ERR_INVALID_ARG;

    i2c_device_config_t dev_cfg = {};
    dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev_cfg.device_address  = i2c_addr;
    dev_cfg.scl_speed_hz    = scl_speed_hz;

    esp_err_t err = i2c_master_bus_add_device(bus_handle, &dev_cfg, &dev_);
    if (err != ESP_OK) return err;

    // Verify TI Manufacturer ID (Reg 0xFE == 0x5449 'TI')
    uint16_t mfg_id = 0;
    err = readReg16(0xFE, mfg_id);
    if (err != ESP_OK || mfg_id != 0x5449) {
        ESP_LOGW(TAG, "INA226 not detected at 0x%02X (mfg=0x%04X)", i2c_addr, mfg_id);
        return ESP_ERR_NOT_FOUND;
    }

    // Config Reg (0x00): 4-sample averaging, 1.1 ms Vbus & Vshunt conversion, continuous shunt+bus
    err = writeReg16(0x00, 0x4327);
    if (err != ESP_OK) return err;

    // Clamp max_amps to hardware shunt voltage limit (81.92 mV / R_shunt) and 15-bit CAL ceiling (32767)
    const float hw_max_amps  = 0.08192f / shunt_ohms;
    const float min_cal_amps = (0.00512f * 32768.0f) / (32767.0f * shunt_ohms);
    const float safe_max_a   = std::clamp(max_amps, min_cal_amps, hw_max_amps);

    const float desired_lsb = safe_max_a / 32768.0f;
    const uint16_t cal = static_cast<uint16_t>(
        std::clamp(std::floor(0.00512f / (desired_lsb * shunt_ohms)), 1.0f, 32767.0f)
    );

    // Recompute exact realized current_lsb from integer CAL so zero truncation error exists
    current_lsb_ = 0.00512f / (static_cast<float>(cal) * shunt_ohms);

    err = writeReg16(0x05, cal);
    if (err == ESP_OK) {
        online_ = true;
        ESP_LOGI(TAG, "INA226 @ 0x%02X ready | Rshunt=%.4f ohm | Max=%.2f A | CAL=%u | LSB=%.3f mA",
                 i2c_addr, shunt_ohms, safe_max_a, cal, current_lsb_ * 1000.0f);
    }
    return err;
}

esp_err_t Ina226::readCurrentAndVoltage(float& current_amps, float& bus_volts) {
    if (!online_) return ESP_ERR_INVALID_STATE;
    uint16_t raw_v = 0, raw_i = 0;
    esp_err_t err = readReg16(0x02, raw_v); // Bus Voltage Register (1.25 mV/LSB)
    if (err != ESP_OK) return err;
    err = readReg16(0x04, raw_i);           // Signed Current Register
    if (err != ESP_OK) return err;

    bus_volts    = static_cast<float>(raw_v) * 0.00125f;
    current_amps = static_cast<float>(static_cast<int16_t>(raw_i)) * current_lsb_;
    return ESP_OK;
}

} // namespace robot