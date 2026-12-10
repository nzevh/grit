#include "us100_uart.hpp"

namespace robot {

esp_err_t Us100Uart::init(uart_port_t port, gpio_num_t tx_pin, gpio_num_t rx_pin, int baud_rate) {
    port_ = port;

    uart_config_t uart_cfg = {};
    uart_cfg.baud_rate           = baud_rate;
    uart_cfg.data_bits           = UART_DATA_8_BITS;
    uart_cfg.parity              = UART_PARITY_DISABLE;
    uart_cfg.stop_bits           = UART_STOP_BITS_1;
    uart_cfg.flow_ctrl           = UART_HW_FLOWCTRL_DISABLE;
    uart_cfg.rx_flow_ctrl_thresh = 0;
    uart_cfg.source_clk          = UART_SCLK_DEFAULT;

    initialized_ = false;
    esp_err_t err = uart_driver_install(port_, 256, 0, 0, nullptr, 0);
    if (err != ESP_OK) return err;
    err = uart_param_config(port_, &uart_cfg);
    if (err == ESP_OK) err = uart_set_pin(port_, tx_pin, rx_pin, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    if (err != ESP_OK) {
        uart_driver_delete(port_);
        return err;
    }
    if (err == ESP_OK) {
        initialized_ = true;
    }
    return err;
}

esp_err_t Us100Uart::readDistanceMm(uint16_t& out_mm, uint32_t timeout_ms) {
    if (!initialized_) return ESP_ERR_INVALID_STATE;
    if (uart_flush_input(port_) != ESP_OK) return ESP_FAIL;

    const uint8_t cmd = 0x55; // Trigger temperature-compensated distance
    if (uart_write_bytes(port_, &cmd, 1) != 1) return ESP_FAIL;

    uint8_t rx[2] = {0, 0};
    int len = uart_read_bytes(port_, rx, 2, pdMS_TO_TICKS(timeout_ms));
    if (len != 2) {
        return ESP_ERR_TIMEOUT;
    }
    out_mm = static_cast<uint16_t>((rx[0] << 8) | rx[1]);
    return ESP_OK;
}

esp_err_t Us100Uart::readTemperatureC(int8_t& out_temp_c, uint32_t timeout_ms) {
    if (!initialized_) return ESP_ERR_INVALID_STATE;
    if (uart_flush_input(port_) != ESP_OK) return ESP_FAIL;

    const uint8_t cmd = 0x50; // Trigger temperature readout
    if (uart_write_bytes(port_, &cmd, 1) != 1) return ESP_FAIL;

    uint8_t raw = 0;
    int len = uart_read_bytes(port_, &raw, 1, pdMS_TO_TICKS(timeout_ms));
    if (len != 1) {
        return ESP_ERR_TIMEOUT;
    }
    out_temp_c = static_cast<int8_t>(static_cast<int16_t>(raw) - 45);
    return ESP_OK;
}

} // namespace robot