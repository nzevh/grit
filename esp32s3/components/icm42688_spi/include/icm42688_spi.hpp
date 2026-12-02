#pragma once
#include <cstdint>
#include <atomic>
#include "esp_err.h"
#include "driver/spi_master.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "imu_ring_buffer.hpp"

namespace robot {

#pragma pack(push, 1)
// Raw 2 kHz IMU batch for Mode 1 Phase 2 dataset collection (32 samples = 16 ms = 62.5 packets/sec)
struct ImuRawSampleInt16 {
    int16_t ax, ay, az;
    int16_t gx, gy, gz;
};

struct ImuRawBatchPayload {
    uint64_t first_timestamp_us;
    uint16_t sample_dt_us;       // 500 us (2000 Hz)
    uint8_t  count;              // Number of valid samples (up to 32)
    uint8_t  surface_id;
    float    v_left_m_s;
    float    v_right_m_s;
    float    current_ema_a;
    float    batt_volts;
    ImuRawSampleInt16 samples[32];
};
#pragma pack(pop)

class Icm42688Spi {
public:
    esp_err_t init(spi_host_device_t host, gpio_num_t mosi, gpio_num_t miso,
                   gpio_num_t sclk, gpio_num_t cs, gpio_num_t int1_pin,
                   TaskHandle_t notify_task);

    esp_err_t drainFifoToRingBuffer(ImuRingBuffer<2048>& ring_buf);

    static uint64_t lastIrqTimestampUs() noexcept;
    uint32_t fifoOverflowCount() const noexcept { return fifo_overflows_.load(std::memory_order_relaxed); }
    bool isHealthy() const noexcept { return healthy_.load(std::memory_order_relaxed); }

private:
    esp_err_t writeReg(uint8_t reg, uint8_t val);
    esp_err_t readRegs(uint8_t start_reg, uint8_t* out, size_t len);
    void flushFifo();

    spi_device_handle_t spi_{nullptr};
    std::atomic<uint32_t> fifo_overflows_{0};
    std::atomic<bool>     healthy_{false};
};

} // namespace robot