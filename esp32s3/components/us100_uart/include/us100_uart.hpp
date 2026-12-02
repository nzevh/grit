#pragma once
#include <cstdint>
#include "esp_err.h"
#include "driver/uart.h"
#include "driver/gpio.h"

namespace robot {

class Us100Uart {
public:
    esp_err_t init(uart_port_t port, gpio_num_t tx_pin, gpio_num_t rx_pin, int baud_rate = 9600);
    esp_err_t readDistanceMm(uint16_t& out_mm, uint32_t timeout_ms = 50);
    esp_err_t readTemperatureC(int8_t& out_temp_c, uint32_t timeout_ms = 25);

private:
    uart_port_t port_{UART_NUM_2};
    bool initialized_{false};
};

} // namespace robot