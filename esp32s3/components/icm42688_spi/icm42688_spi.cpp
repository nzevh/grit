#include "icm42688_spi.hpp"
#include <cstring>
#include <cmath>
#include "esp_attr.h"
#include "esp_timer.h"
#include "esp_log.h"

namespace robot {

static const char* TAG = "ICM42688";

// Static 32-bit aligned DMA buffers in internal SRAM
static WORD_ALIGNED_ATTR DMA_ATTR uint8_t s_spi_tx_buf[1028];
static WORD_ALIGNED_ATTR DMA_ATTR uint8_t s_spi_rx_buf[1028];
static uint8_t s_raw_fifo_copy[1024];

// Captured inside the GPIO ISR so task wake-up delay never skews sample timestamps
static volatile uint64_t s_isr_timestamp_us = 0;

static void IRAM_ATTR icm_gpio_isr_handler(void* arg) {
    s_isr_timestamp_us = static_cast<uint64_t>(esp_timer_get_time());
    auto* task_handle = static_cast<TaskHandle_t>(arg);
    BaseType_t high_task_woken = pdFALSE;
    if (task_handle) {
        vTaskNotifyGiveFromISR(task_handle, &high_task_woken);
    }
    portYIELD_FROM_ISR(high_task_woken);
}

uint64_t Icm42688Spi::lastIrqTimestampUs() noexcept {
    return s_isr_timestamp_us;
}

esp_err_t Icm42688Spi::writeReg(uint8_t reg, uint8_t val) {
    s_spi_tx_buf[0] = reg & 0x7F;
    s_spi_tx_buf[1] = val;
    spi_transaction_t t = {};
    t.length    = 16;
    t.tx_buffer = s_spi_tx_buf;
    t.rx_buffer = s_spi_rx_buf;
    return spi_device_transmit(spi_, &t);
}

esp_err_t Icm42688Spi::readRegs(uint8_t start_reg, uint8_t* out, size_t len) {
    if (len + 1 > sizeof(s_spi_tx_buf)) return ESP_ERR_INVALID_SIZE;
    std::memset(s_spi_tx_buf, 0, len + 1);
    s_spi_tx_buf[0] = start_reg | 0x80;
    spi_transaction_t t = {};
    t.length    = (len + 1) * 8;
    t.tx_buffer = s_spi_tx_buf;
    t.rx_buffer = s_spi_rx_buf;
    esp_err_t err = spi_device_transmit(spi_, &t);
    if (err == ESP_OK) {
        std::memcpy(out, &s_spi_rx_buf[1], len);
    }
    return err;
}

void Icm42688Spi::flushFifo() {
    // SIGNAL_PATH_RESET (0x4B): bit 1 = FIFO_FLUSH
    writeReg(0x4B, 0x02);
}

esp_err_t Icm42688Spi::init(spi_host_device_t host, gpio_num_t mosi, gpio_num_t miso,
                            gpio_num_t sclk, gpio_num_t cs, gpio_num_t int1_pin,
                            TaskHandle_t notify_task) {
    spi_bus_config_t buscfg = {};
    buscfg.mosi_io_num     = mosi;
    buscfg.miso_io_num     = miso;
    buscfg.sclk_io_num     = sclk;
    buscfg.quadwp_io_num   = -1;
    buscfg.quadhd_io_num   = -1;
    buscfg.max_transfer_sz = sizeof(s_spi_tx_buf);

    ESP_ERROR_CHECK(spi_bus_initialize(host, &buscfg, SPI_DMA_CH_AUTO));

    spi_device_interface_config_t devcfg = {};
    devcfg.clock_speed_hz = 12 * 1000 * 1000;
    devcfg.mode           = 3;
    devcfg.spics_io_num   = cs;
    devcfg.queue_size     = 1;
    ESP_ERROR_CHECK(spi_bus_add_device(host, &devcfg, &spi_));

    writeReg(0x76, 0x00); // Bank 0
    writeReg(0x11, 0x01); // Soft reset
    vTaskDelay(pdMS_TO_TICKS(10));

    uint8_t who_am_i = 0;
    readRegs(0x75, &who_am_i, 1);
    if (who_am_i != 0x47) {
        ESP_LOGE(TAG, "WHO_AM_I mismatch: 0x%02X (expected 0x47)", who_am_i);
        healthy_.store(false, std::memory_order_relaxed);
        return ESP_ERR_NOT_FOUND;
    }

    writeReg(0x4F, 0x05); // GYRO_CONFIG0: +/-2000 dps, 2 kHz ODR
    writeReg(0x50, 0x05); // ACCEL_CONFIG0: +/-16g, 2 kHz ODR
    writeReg(0x52, 0x11); // GYRO_ACCEL_CONFIG0: ~500 Hz anti-alias filter

    writeReg(0x16, 0x40); // FIFO_CONFIG: Stream mode
    writeReg(0x5F, 0x07); // FIFO_CONFIG1: Accel + Gyro + Temp enabled (16-byte Packet 3)
    writeReg(0x60, 128);  // FIFO_CONFIG2: Watermark = 128 bytes (8 packets = 4 ms)
    writeReg(0x61, 0x00);

    writeReg(0x14, 0x03); // INT_CONFIG: INT1 active high, push-pull, pulsed
    writeReg(0x63, 0x00);
    writeReg(0x64, 0x00);
    writeReg(0x65, 0x04); // INT_SOURCE0: FIFO_THS_INT1_EN

    flushFifo();
    writeReg(0x4E, 0x0F); // PWR_MGMT0: Gyro + Accel Low-Noise Mode
    vTaskDelay(pdMS_TO_TICKS(50));

    gpio_config_t io_conf = {};
    io_conf.intr_type    = GPIO_INTR_POSEDGE;
    io_conf.pin_bit_mask = (1ULL << int1_pin);
    io_conf.mode         = GPIO_MODE_INPUT;
    io_conf.pull_down_en = GPIO_PULLDOWN_ENABLE;
    ESP_ERROR_CHECK(gpio_config(&io_conf));
    gpio_install_isr_service(0);
    ESP_ERROR_CHECK(gpio_isr_handler_add(int1_pin, icm_gpio_isr_handler, notify_task));

    healthy_.store(true, std::memory_order_relaxed);
    ESP_LOGI(TAG, "ICM-42688-P initialized on SPI2 DMA @ 2 kHz");
    return ESP_OK;
}

esp_err_t Icm42688Spi::drainFifoToRingBuffer(ImuRingBuffer<2048>& ring_buf) {
    const uint64_t irq_timestamp_us = s_isr_timestamp_us
        ? s_isr_timestamp_us
        : static_cast<uint64_t>(esp_timer_get_time());

    uint8_t int_status = 0;
    if (readRegs(0x2D, &int_status, 1) != ESP_OK) return ESP_FAIL;

    // If FIFO_FULL_INT (bit 1) triggered, flush immediately to restore 16-byte packet alignment
    if (int_status & 0x02) {
        fifo_overflows_.fetch_add(1, std::memory_order_relaxed);
        flushFifo();
        return ESP_OK;
    }

    uint8_t count_buf[2] = {0, 0};
    if (readRegs(0x2E, count_buf, 2) != ESP_OK) return ESP_FAIL;
    uint16_t fifo_bytes  = static_cast<uint16_t>((count_buf[0] << 8) | count_buf[1]);
    uint16_t num_packets = fifo_bytes / 16;
    if (num_packets == 0) return ESP_OK;
    if (num_packets > 64) num_packets = 64;

    esp_err_t err = readRegs(0x30, s_raw_fifo_copy, num_packets * 16);
    if (err != ESP_OK) return err;

    constexpr float kAccelScale = 16.0f / 32768.0f;
    constexpr float kGyroScale  = (2000.0f / 32768.0f) * (3.14159265358979323846f / 180.0f);

    for (uint16_t i = 0; i < num_packets; ++i) {
        const uint8_t* pkt = &s_raw_fifo_copy[i * 16];
        // Validate Packet 3 header: bits 6 (ACCEL) and 5 (GYRO) must be 1, bit 7 (HEADER_MSG) must be 0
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

        // Skip invalid sensor data marker (-32768)
        if (ax == -32768 || gx == -32768) continue;

        uint64_t sample_ts = irq_timestamp_us - static_cast<uint64_t>((num_packets - 1 - i) * 500);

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