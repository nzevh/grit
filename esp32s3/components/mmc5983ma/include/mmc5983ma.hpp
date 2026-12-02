#pragma once
#include <cstdint>
#include "esp_err.h"
#include "driver/i2c_master.h"

namespace robot {

class Mmc5983ma {
public:
    esp_err_t init(i2c_master_bus_handle_t bus_handle, uint32_t scl_speed_hz);
    esp_err_t readMagUt(float& mx_ut, float& my_ut, float& mz_ut);

private:
    i2c_master_dev_handle_t dev_{nullptr};
};

} // namespace robot