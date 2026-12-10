#include "ina226.hpp"
#include <algorithm>
#include <cmath>
#include "esp_log.h"

namespace robot {

static const char* TAG = "INA226";

esp_err_t Ina226::writeReg16(uint8_t reg_addr, uint16_t val) {
    uint8_t buf[3] = {reg_addr, static_cast<uint8_t>(val >> 8), static_cast<uint8_t>(val & 0xFF)};
    return i2c_master_transmit(dev_, buf, sizeof(buf), 20);
}

esp_err_t Ina226::readReg16(uint8_t reg_addr, uint16_t& val) {
    uint8_t rx[2] = {0, 0};
    esp_err_t err = i2c_master_transmit_receive(dev_, &reg_addr, 1, rx, 2, 20);
    if (err == ESP_OK) {
        val = static_cast<uint16_t>((rx[0] << 8) | rx[1]);
    }
    return err;
}

esp_err_t Ina226::init(i2c_master_bus_handle_t bus_handle, uint8_t i2c_addr,
                       uint32_t scl_speed_hz, float shunt_ohms, float max_amps) {
    initialized_ = false;
    if (!std::isfinite(shunt_ohms) || !std::isfinite(max_amps) || max_amps <= 0 || shunt_ohms <= 0.0001f) return ESP_ERR_INVALID_ARG;

    i2c_device_config_t dev_cfg = {};
    dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev_cfg.device_address  = i2c_addr;
    dev_cfg.scl_speed_hz    = scl_speed_hz;

    esp_err_t err = i2c_master_bus_add_device(bus_handle, &dev_cfg, &dev_);
    if (err != ESP_OK) return err;

    // Verify TI Manufacturer ID register (0xFE == 0x5449 "TI")
    uint16_t mfg_id = 0;
    err = readReg16(0xFE, mfg_id);
    if (err != ESP_OK || mfg_id != 0x5449) {
        ESP_LOGW(TAG, "INA226 not detected at 0x%02X (MFG_ID=0x%04X)", i2c_addr, mfg_id);
        return ESP_ERR_NOT_FOUND;
    }

    // Config Reg (0x00): AVG=4, VBUSCT=1.1ms, VSHCT=1.1ms, Continuous Shunt + Bus (~113 Hz)
    err = writeReg16(0x00, 0x4327);
    if (err != ESP_OK) return err;

    // Bound max_amps so +/-81.92 mV ADC does not clip and 15-bit CAL (<= 32767) never overflows
    const float min_safe_amps = 0.00520f / shunt_ohms; // >= 2.60 A on R002
    const float max_hw_amps   = 0.08192f / shunt_ohms; // 40.96 A ceiling on R002
    const float clamped_amps  = std::clamp(max_amps, min_safe_amps, max_hw_amps);

    current_lsb_ = clamped_amps / 32768.0f;
    uint32_t cal = static_cast<uint32_t>(std::floor(0.00512f / (current_lsb_ * shunt_ohms)));
    cal = std::clamp<uint32_t>(cal, 1, 32767);

    err = writeReg16(0x05, static_cast<uint16_t>(cal));
    if (err == ESP_OK) {
        initialized_ = true;
        ESP_LOGI(TAG, "INA226 @ 0x%02X OK | R=%.4f ohm | Range=%.3f A | LSB=%.3f mA | CAL=%lu",
                 i2c_addr, shunt_ohms, clamped_amps, current_lsb_ * 1000.0f,
                 static_cast<unsigned long>(cal));
    }
    return err;
}

esp_err_t Ina226::readCurrentAndVoltage(float& current_amps, float& bus_volts) {
    if (!initialized_) return ESP_ERR_INVALID_STATE;
    uint16_t raw_v = 0, raw_i = 0;
    esp_err_t err = readReg16(0x02, raw_v);
    if (err != ESP_OK) return err;
    err = readReg16(0x04, raw_i);
    if (err != ESP_OK) return err;

    bus_volts    = static_cast<float>(raw_v) * 0.00125f;
    current_amps = static_cast<float>(static_cast<int16_t>(raw_i)) * current_lsb_;
    return ESP_OK;
}

} // namespace robot