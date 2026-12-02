#pragma once
#include <cstdint>
#include "esp_err.h"
#include "driver/i2c_master.h"

namespace robot {

class Ina226 {
public:
    esp_err_t init(i2c_master_bus_handle_t bus_handle, uint8_t i2c_addr,
                   uint32_t scl_speed_hz, float shunt_ohms, float max_amps);
    esp_err_t readCurrentAndVoltage(float& current_amps, float& bus_volts);

private:
    esp_err_t writeReg16(uint8_t reg, uint16_t val);
    esp_err_t readReg16(uint8_t reg, uint16_t& val);

    i2c_master_dev_handle_t dev_{nullptr};
    float current_lsb_{0.0001f};
};

} // namespace robot