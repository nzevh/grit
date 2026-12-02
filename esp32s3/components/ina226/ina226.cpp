#include "ina226.hpp"
#include <cmath>

namespace robot {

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
    i2c_device_config_t dev_cfg = {};
    dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev_cfg.device_address  = i2c_addr;
    dev_cfg.scl_speed_hz    = scl_speed_hz;

    esp_err_t err = i2c_master_bus_add_device(bus_handle, &dev_cfg, &dev_);
    if (err != ESP_OK) return err;

    // Averaging = 4 samples, Vbus/Vshunt conv time = 1.1 ms, Continuous shunt + bus
    err = writeReg16(0x00, 0x4327);
    if (err != ESP_OK) return err;

    current_lsb_ = max_amps / 32768.0f;
    uint16_t cal = static_cast<uint16_t>(0.00512f / (current_lsb_ * shunt_ohms));
    return writeReg16(0x05, cal);
}

esp_err_t Ina226::readCurrentAndVoltage(float& current_amps, float& bus_volts) {
    uint16_t raw_v = 0, raw_i = 0;
    esp_err_t err = readReg16(0x02, raw_v); // Bus Voltage Register
    if (err != ESP_OK) return err;
    err = readReg16(0x04, raw_i);           // Current Register
    if (err != ESP_OK) return err;

    bus_volts    = static_cast<float>(raw_v) * 0.00125f;
    current_amps = static_cast<float>(static_cast<int16_t>(raw_i)) * current_lsb_;
    return ESP_OK;
}

} // namespace robot