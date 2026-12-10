#pragma once
#include <cstdint>
#include <cstring>
#include <span>
#include <cmath>
#include "driver/uart.h"
#include "esp_timer.h"
#include "cobs.hpp"
#include "robot_config.hpp"

namespace robot {

enum class MsgType : uint8_t {
    WINDOW   = 0x01,
    POSE     = 0x02,
    TOF      = 0x03,
    CLASS    = 0x04,
    STATUS   = 0x05,
    SYS_DIAG = 0x06,
    IMU_RAW  = 0x07,
    CMD_CHALLENGE = 0x08, // UDP only
    SENSOR_DETAIL = 0x09  // UDP only, additive diagnostics
};

#pragma pack(push, 1)
struct TofPayload {
    uint64_t timestamp_us;
    uint16_t dist_mm[64];
    uint8_t  status[64];
    uint16_t us100_mm;
    int8_t   us100_temp_c;
};

// Additive sensor diagnostics; existing SYS_DIAG remains unchanged.
struct SensorDetailPayload {
    uint64_t timestamp_us;
    uint8_t enabled_mask; // bits: IMU, magnetometer, US-100, ToF, drive
    uint8_t valid_mask;   // same bits, plus bit5 = US-100 temperature
    uint8_t ina_enabled_mask;
    uint8_t ina_online_mask;
    float ina_signed_a[4];
    float ina_bus_v[4];
    uint32_t age_ms[4];  // IMU, magnetometer, US distance, US temperature; UINT32_MAX = never
};
static_assert(sizeof(SensorDetailPayload) == 60);

struct ClassPayload {
    uint64_t window_timestamp_us;
    uint8_t  class_id;
    float    confidence;
};

struct StatusPayload {
    uint64_t timestamp_us;
    uint32_t uptime_s;
    uint32_t dropped_frames;
    uint8_t  cpu_load;
};

// 196-byte unified 2WD/4WD diagnostics payload
struct SysDiagPayload {
    uint64_t timestamp_us;
    uint8_t  mode_live_mapping;
    uint8_t  run_state;
    uint8_t  active_surface_id;
    uint8_t  num_wheels;          // 2 (2WD + front casters) or 4 (4WD)
    float    batt_volts;
    float    ina_amps[4];         // [0]=FL/L, [1]=FR/R, [2]=RL, [3]=RR
    float    current_ema_amps;
    float    power_watts;
    int32_t  pcnt_total[4];       // [0]=FL/L, [1]=FR/R, [2]=RL, [3]=RR
    float    v_wheel_m_s[4];      // [0]=FL/L, [1]=FR/R, [2]=RL, [3]=RR
    float    v_target_left_m_s;
    float    v_target_right_m_s;
    float    pwm_pct[4];          // [0]=FL/L, [1]=FR/R, [2]=RL, [3]=RR
    float    ax_raw_g, ay_raw_g, az_raw_g;
    float    gx_rad_s, gy_rad_s, gz_rad_s;
    float    imu_temp_c;
    float    accel_rms_g;
    float    mag_x_ut, mag_y_ut, mag_z_ut;
    float    slip_yaw_cue;
    float    slip_cur_cue;
    float    slip_vib_cue;
    float    slip_score;
    uint16_t us100_mm;
    int8_t   us100_temp_c;
    uint8_t  ina_online_mask;     // Bitmask: bit0=FL, bit1=FR, bit2=RL, bit3=RR
    uint32_t imu_fifo_overflows;
    uint32_t i2c_error_count;
    uint32_t uart_tx_frames;
    uint32_t uart_crc_drops;
    uint32_t udp_tx_frames;
    uint32_t udp_drops;
    uint32_t link_rtt_us;
    uint32_t free_sram_bytes;
    uint32_t free_psram_bytes;
};
#pragma pack(pop)

class LuckfoxLink {
public:
    void init() {
        uart_config_t cfg = {};
        cfg.baud_rate           = cfg::kLuckfoxBaudRate;
        cfg.data_bits           = UART_DATA_8_BITS;
        cfg.parity              = UART_PARITY_DISABLE;
        cfg.stop_bits           = UART_STOP_BITS_1;
        cfg.flow_ctrl           = UART_HW_FLOWCTRL_DISABLE;
        cfg.rx_flow_ctrl_thresh = 0;
        cfg.source_clk          = UART_SCLK_DEFAULT;

        uart_driver_install(cfg::kLuckfoxUartPort, 4096, 4096, 0, nullptr, 0);
        uart_param_config(cfg::kLuckfoxUartPort, &cfg);
        uart_set_pin(cfg::kLuckfoxUartPort, cfg::kPinLuckfoxTx, cfg::kPinLuckfoxRx,
                     UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    }

    static uint16_t crc16Ccitt(const uint8_t* data, size_t len) {
        uint16_t crc = 0xFFFF;
        for (size_t i = 0; i < len; ++i) {
            crc ^= static_cast<uint16_t>(data[i]) << 8;
            for (int b = 0; b < 8; ++b) {
                crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            }
        }
        return crc;
    }

    bool sendPacket(MsgType type, const void* payload, size_t payload_len) {
        if (payload_len + 5 > sizeof(tx_raw_buf_)) return false;

        tx_raw_buf_[0] = static_cast<uint8_t>(type);
        uint16_t seq = tx_seq_++;
        std::memcpy(&tx_raw_buf_[1], &seq, 2);
        std::memcpy(&tx_raw_buf_[3], payload, payload_len);

        uint16_t crc = crc16Ccitt(tx_raw_buf_, payload_len + 3);
        std::memcpy(&tx_raw_buf_[3 + payload_len], &crc, 2);

        const size_t total_raw = payload_len + 5;
        
        const std::span<const uint8_t> raw_view = std::span<const uint8_t>(tx_raw_buf_).first(total_raw);
        const std::span<uint8_t> enc_view = std::span<uint8_t>(tx_enc_buf_);
        size_t enc_len = espp::Cobs::encode_packet(raw_view, enc_view); // Automatically deduces full 1640-byte extent

        if (enc_len == 0) return false;
        const uint64_t tx_time = static_cast<uint64_t>(esp_timer_get_time());
        if (uart_write_bytes(cfg::kLuckfoxUartPort, tx_enc_buf_, enc_len) != static_cast<int>(enc_len)) {
            ++dropped_frames_; return false;
        }
        ++tx_frames_;
        if (type == MsgType::WINDOW && payload_len >= sizeof(uint64_t)) {
            uint64_t ts;
            std::memcpy(&ts, payload, sizeof(ts));
            win_tx_table_[win_tx_idx_++ % 8] = {ts, tx_time};
        }
        return true;
    }    

    bool pollClassResult(ClassPayload& out_class, uint32_t& out_true_link_rtt_us) {
        uint8_t byte = 0;
        while (uart_read_bytes(cfg::kLuckfoxUartPort, &byte, 1, 0) == 1) {
            if (byte == 0x00) {
                if (!discard_rx_ && rx_len_ > 5) {
                    uint8_t decoded[64];
                    
                    const std::span<const uint8_t> rx_view  = std::span<const uint8_t>(rx_buf_).first(rx_len_);
                    const std::span<uint8_t> dec_view = std::span<uint8_t>(decoded);
                    size_t dec_len = espp::Cobs::decode_packet(rx_view, dec_view);
                    
                    rx_len_ = 0;
                    if (dec_len == 3 + sizeof(ClassPayload) + 2 &&
                        decoded[0] == static_cast<uint8_t>(MsgType::CLASS)) {
                        uint16_t rx_crc = 0;
                        std::memcpy(&rx_crc, &decoded[dec_len - 2], 2);
                        if (rx_crc == crc16Ccitt(decoded, dec_len - 2)) {
                            const uint64_t rx_now_us = static_cast<uint64_t>(esp_timer_get_time());
                            std::memcpy(&out_class, &decoded[3], sizeof(ClassPayload));
                            if (out_class.class_id >= 5 || !std::isfinite(out_class.confidence) ||
                                out_class.confidence < 0 || out_class.confidence > 1) {
                                ++dropped_frames_; continue;
                            }
                            rx_class_count_++;

                            // Lookup when this WINDOW was actually transmitted on UART1
                            out_true_link_rtt_us = 0; // unknown unless a matching transmitted window exists
                            for (const auto& entry : win_tx_table_) {
                                if (entry.tx_wall_us && entry.window_ts_us == out_class.window_timestamp_us && rx_now_us >= entry.tx_wall_us) {
                                    out_true_link_rtt_us = static_cast<uint32_t>(rx_now_us - entry.tx_wall_us);
                                    break;
                                }
                            }
                            return true;
                        } else {
                            dropped_frames_++;
                        }
                    }
                }
                rx_len_ = 0;
                discard_rx_ = false;
            } else {
                if (discard_rx_) continue;
                if (rx_len_ < sizeof(rx_buf_)) {
                    rx_buf_[rx_len_++] = byte;
                } else {
                    rx_len_ = 0;
                    discard_rx_ = true;
                    dropped_frames_++;
                }
            }
        }
        return false;
    }

    uint32_t txFrames() const noexcept { return tx_frames_; }
    uint32_t rxClassCount() const noexcept { return rx_class_count_; }
    uint32_t droppedFrames() const noexcept { return dropped_frames_; }

private:
    struct WinTxRecord { uint64_t window_ts_us{0}; uint64_t tx_wall_us{0}; };
    WinTxRecord win_tx_table_[8]{};
    uint32_t    win_tx_idx_{0};

    uint16_t tx_seq_{0};
    uint8_t  rx_buf_[128]{};
    size_t   rx_len_{0};
    bool discard_rx_{false};
    uint32_t tx_frames_{0};
    uint32_t rx_class_count_{0};
    uint32_t dropped_frames_{0};

    uint8_t tx_raw_buf_[1600]{};
    uint8_t tx_enc_buf_[1640]{};
};

} // namespace robot