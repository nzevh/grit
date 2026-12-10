#include "icm42688_spi.hpp"
#include <cstring>
#include <cmath>
#include "esp_attr.h"
#include "esp_timer.h"
#include "esp_log.h"

namespace robot {

static const char* TAG = "ICM42688_I2C0";

static uint8_t s_raw_fifo_copy[512];
static uint64_t s_isr_timestamp_us = 0;
static portMUX_TYPE s_timestamp_mux = portMUX_INITIALIZER_UNLOCKED;

static void IRAM_ATTR icm_gpio_isr_handler(void* arg) {
    portENTER_CRITICAL_ISR(&s_timestamp_mux);
    s_isr_timestamp_us = static_cast<uint64_t>(esp_timer_get_time());
    portEXIT_CRITICAL_ISR(&s_timestamp_mux);
    TaskHandle_t task_handle = static_cast<TaskHandle_t>(arg);
    BaseType_t high_task_woken = pdFALSE;
    if (task_handle) {
        vTaskNotifyGiveFromISR(task_handle, &high_task_woken);
    }
    portYIELD_FROM_ISR(high_task_woken);
}

uint64_t Icm42688Spi::lastIrqTimestampUs() noexcept {
    portENTER_CRITICAL(&s_timestamp_mux);
    const auto timestamp = s_isr_timestamp_us;
    portEXIT_CRITICAL(&s_timestamp_mux);
    return timestamp;
}

esp_err_t Icm42688Spi::writeReg(uint8_t reg_addr, uint8_t val) {
    uint8_t buf[2] = {reg_addr, val};
    return i2c_master_transmit(dev_handle_, buf, sizeof(buf), 15);
}

esp_err_t Icm42688Spi::readRegs(uint8_t start_reg, uint8_t* out, size_t len) {
    return i2c_master_transmit_receive(dev_handle_, &start_reg, 1, out, len, 20);
}

void Icm42688Spi::flushFifo() {
    writeReg(0x4B, 0x02); // SIGNAL_PATH_RESET: FIFO_FLUSH
}

esp_err_t Icm42688Spi::initDedicatedI2c(i2c_port_num_t port, gpio_num_t sda, gpio_num_t scl,
                                        uint8_t i2c_addr, uint32_t clk_hz,
                                        gpio_num_t int1_pin, TaskHandle_t notify_task) {
    i2c_master_bus_config_t bus_cfg = {};
    bus_cfg.i2c_port          = port;
    bus_cfg.sda_io_num        = sda;
    bus_cfg.scl_io_num        = scl;
    bus_cfg.clk_source        = I2C_CLK_SRC_DEFAULT;
    bus_cfg.glitch_ignore_cnt = 7;
    bus_cfg.flags.enable_internal_pullup = true;

    esp_err_t err = i2c_new_master_bus(&bus_cfg, &bus_handle_);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to create dedicated IMU I2C0 bus: %s", esp_err_to_name(err));
        return err;
    }

    i2c_device_config_t dev_cfg = {};
    dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev_cfg.device_address  = i2c_addr;
    dev_cfg.scl_speed_hz    = clk_hz;

    err = i2c_master_bus_add_device(bus_handle_, &dev_cfg, &dev_handle_);
    if (err != ESP_OK) return err;

    // Soft reset on Bank 0
    if ((err = writeReg(0x76, 0x00)) != ESP_OK) return err;
    if ((err = writeReg(0x11, 0x01)) != ESP_OK) return err;
    vTaskDelay(pdMS_TO_TICKS(10));

    uint8_t who_am_i = 0;
    err = readRegs(0x75, &who_am_i, 1);
    if (err != ESP_OK || who_am_i != 0x47) {
        ESP_LOGE(TAG, "ICM-42688-P not found at I2C 0x%02X (WHO_AM_I=0x%02X, expected 0x47)", i2c_addr, who_am_i);
        healthy_.store(false, std::memory_order_relaxed);
        return ESP_ERR_NOT_FOUND;
    }

    if ((err = writeReg(0x4F, 0x05)) != ESP_OK) return err; // GYRO_CONFIG0: +/-2000 dps, 2 kHz ODR
    if ((err = writeReg(0x50, 0x05)) != ESP_OK) return err; // ACCEL_CONFIG0: +/-16g, 2 kHz ODR
    if ((err = writeReg(0x52, 0x11)) != ESP_OK) return err; // GYRO_ACCEL_CONFIG0: ~500 Hz anti-alias filter

    // FIFO_CONFIG: Stream mode, 16-byte Packet 3 (Accel + Gyro + Temp), Watermark = 64 bytes (4 packets = 2 ms)
    if ((err = writeReg(0x16, 0x40)) != ESP_OK) return err;
    if ((err = writeReg(0x5F, 0x07)) != ESP_OK) return err;
    if ((err = writeReg(0x60, 64)) != ESP_OK) return err;
    if ((err = writeReg(0x61, 0x00)) != ESP_OK) return err;

    // INT1 on GPIO 4: active high, push-pull, pulsed; enable FIFO_THS_INT1
    if ((err = writeReg(0x14, 0x03)) != ESP_OK) return err;
    if ((err = writeReg(0x63, 0x00)) != ESP_OK) return err;
    if ((err = writeReg(0x64, 0x00)) != ESP_OK) return err;
    if ((err = writeReg(0x65, 0x04)) != ESP_OK) return err;

    flushFifo();
    if ((err = writeReg(0x4E, 0x0F)) != ESP_OK) return err; // PWR_MGMT0: Gyro + Accel Low-Noise Mode
    vTaskDelay(pdMS_TO_TICKS(50));

    gpio_config_t io_conf = {};
    io_conf.intr_type    = GPIO_INTR_POSEDGE;
    io_conf.pin_bit_mask = (1ULL << int1_pin);
    io_conf.mode         = GPIO_MODE_INPUT;
    io_conf.pull_down_en = GPIO_PULLDOWN_ENABLE;
    ESP_ERROR_CHECK(gpio_config(&io_conf));
    (void)gpio_install_isr_service(0);
    ESP_ERROR_CHECK(gpio_isr_handler_add(int1_pin, icm_gpio_isr_handler, notify_task));

    healthy_.store(true, std::memory_order_relaxed);
    ESP_LOGI(TAG, "ICM-42688-P (0x%02X) initialized on dedicated I2C0 (SDA=%d, SCL=%d, INT=%d) @ %lu Hz",
             i2c_addr, static_cast<int>(sda), static_cast<int>(scl), static_cast<int>(int1_pin),
             static_cast<unsigned long>(clk_hz));
    return ESP_OK;
}

esp_err_t Icm42688Spi::drainFifoToRingBuffer(ImuRingBuffer<2048>& ring_buf) {
    const uint64_t last_irq = lastIrqTimestampUs();
    const uint64_t irq_timestamp_us = last_irq ? last_irq : static_cast<uint64_t>(esp_timer_get_time());

    uint8_t int_status = 0;
    if (readRegs(0x2D, &int_status, 1) != ESP_OK) return ESP_FAIL;

    if (int_status & 0x02) { // FIFO_FULL_INT
        fifo_overflows_.fetch_add(1, std::memory_order_relaxed);
        flushFifo();
        return ESP_OK;
    }

    uint8_t count_buf[2] = {0, 0};
    if (readRegs(0x2E, count_buf, 2) != ESP_OK) return ESP_FAIL;
    uint16_t fifo_bytes  = static_cast<uint16_t>((count_buf[0] << 8) | count_buf[1]);
    uint16_t num_packets = fifo_bytes / 16;
    if (num_packets == 0) return ESP_OK;
    if (num_packets > 16) num_packets = 16;

    esp_err_t err = readRegs(0x30, s_raw_fifo_copy, num_packets * 16);
    if (err != ESP_OK) return err;

    constexpr float kAccelScale = 16.0f / 32768.0f;
    constexpr float kGyroScale  = (2000.0f / 32768.0f) * (3.14159265358979323846f / 180.0f);

    for (uint16_t i = 0; i < num_packets; ++i) {
        const uint8_t* pkt = &s_raw_fifo_copy[i * 16];
        if ((pkt[0] & 0xE0) != 0x60) {
            fifo_overflows_.fetch_add(1, std::memory_order_relaxed);
            flushFifo();
            return ESP_OK;
        }

        int16_t ax = static_cast<int16_t>((pkt[1] << 8) | pkt[2]);
        int16_t ay = static_cast<int16_t>((pkt[3] << 8) | pkt[4]);
        int16_t az = static_cast<int16_t>((pkt[5] << 8) | pkt[6]);
        int16_t gx = static_cast<int16_t>((pkt[7] << 8) | pkt[8]);
        int16_t gy = static_cast<int16_t>((pkt[9] << 8) | pkt[10]);
        int16_t gz = static_cast<int16_t>((pkt[11] << 8) | pkt[12]);
        int8_t  t_raw = static_cast<int8_t>(pkt[13]);

        if (ax == -32768 || ay == -32768 || az == -32768 || gx == -32768 || gy == -32768 || gz == -32768) continue;

        const uint64_t offset_us = static_cast<uint64_t>((num_packets - 1 - i) * 500);
        if (irq_timestamp_us < offset_us) continue;
        uint64_t sample_ts = irq_timestamp_us - offset_us;

        ImuSample s{
            .timestamp_us = sample_ts,
            .ax_g         = ax * kAccelScale,
            .ay_g         = ay * kAccelScale,
            .az_g         = az * kAccelScale,
            .gx_rad_s     = gx * kGyroScale,
            .gy_rad_s     = gy * kGyroScale,
            .gz_rad_s     = gz * kGyroScale,
            .temp_c       = (static_cast<float>(t_raw) / 2.07f) + 25.0f
        };
        ring_buf.push(s);
    }
    return ESP_OK;
}

} // namespace robot