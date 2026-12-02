#include <cstdio>
#include <cstring>
#include <cmath>
#include <algorithm>
#include <atomic>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "driver/i2c_master.h"
#include "driver/spi_master.h"

extern "C" {
#include "vl53l8cx_platform.h"
#include "vl53l8cx_api.h"
}

#include "robot_config.hpp"
#include "imu_ring_buffer.hpp"
#include "storage_manager.hpp"
#include "icm42688_spi.hpp"
#include "us100_uart.hpp"
#include "ina226.hpp"
#include "mmc5983ma.hpp"
#include "tb6612_motor.hpp"
#include "dsp_processor.hpp"
#include "pose_estimator.hpp"
#include "luckfox_link.hpp"
#include "wifi_udp_telemetry.hpp"

using namespace robot;

static const char* TAG = "NEUMA_MAIN";

enum class RunState : uint8_t { STOPPED = 0, RUNNING = 1, PAUSED = 2 };

static inline constexpr const char* kSurfaceNames[6] = {
    "0:TILE", "1:ASPHALT", "2:GRAVEL/SAND", "3:GRASS", "4:LIFTED", "5:UNKNOWN"
};

// Static Core 1 / Core 0 Shared Objects
static ImuRingBuffer<2048> g_imu_ring;
static Icm42688Spi         g_imu;
static Us100Uart           g_us100;
static Ina226              g_ina_left;
static Ina226              g_ina_right;
static Mmc5983ma           g_mag;
static Tb6612AndEncoders   g_motors;
static DspProcessor        g_dsp;
static PoseEstimator       g_pose_est;
static LuckfoxLink         g_link;
static WifiUdpTelemetry    g_udp;
static CalibrationData     g_calib{};

static i2c_master_bus_handle_t g_i2c_bus        = nullptr;
static SemaphoreHandle_t       g_i2c_mutex      = nullptr;
static QueueHandle_t           g_window_queue   = nullptr;
static QueueHandle_t           g_imu_raw_queue  = nullptr;
static QueueHandle_t           g_pose_queue     = nullptr;
static QueueHandle_t           g_tof_queue      = nullptr;

// Static buffers for dsp_task & comms_and_telemetry_task (prevents stack overflows)
static ImuSample          s_dsp_hop[128];
static WindowPayload      s_dsp_win_pkt;
static ImuRawBatchPayload s_dsp_raw_batch;
static WindowPayload      s_comms_win;
static ImuRawBatchPayload s_comms_raw;
static PosePayload        s_comms_pose;
static TofPayload         s_comms_tof;
static SysDiagPayload     s_comms_diag;

// Atomic Cross-Core State & Sensor Timestamps
static std::atomic<bool>     g_mode_live_mapping{false};
static std::atomic<uint8_t>  g_run_state{static_cast<uint8_t>(RunState::RUNNING)};
static std::atomic<bool>     g_hw_estop_latched{false};
static std::atomic<bool>     g_low_batt_latched{false};
static std::atomic<uint8_t>  g_surface_id{0};
static std::atomic<uint64_t> g_last_cmd_rx_us{0};
static std::atomic<bool>     g_has_received_laptop_cmd{false};

static std::atomic<float>    g_latest_v_left{0.0f};
static std::atomic<float>    g_latest_v_right{0.0f};
static std::atomic<float>    g_latest_speed_m_s{0.0f};
static std::atomic<float>    g_latest_ina_left_a{0.0f};
static std::atomic<float>    g_latest_ina_right_a{0.0f};
static std::atomic<float>    g_latest_current_ema_a{0.0f};
static std::atomic<float>    g_latest_battery_v{0.0f};
static std::atomic<float>    g_latest_accel_rms{0.0f};
static std::atomic<float>    g_latest_imu_temp_c{25.0f};
static std::atomic<float>    g_latest_mag_x{0.0f};
static std::atomic<float>    g_latest_mag_y{0.0f};
static std::atomic<float>    g_latest_mag_z{0.0f};
static std::atomic<float>    g_latest_slip_yaw{0.0f};
static std::atomic<float>    g_latest_slip_cur{0.0f};
static std::atomic<float>    g_latest_slip_vib{0.0f};
static std::atomic<float>    g_latest_slip_score{0.0f};
static std::atomic<uint16_t> g_latest_us100_mm{0};
static std::atomic<int8_t>   g_latest_us100_temp_c{25};
static std::atomic<uint64_t> g_latest_us100_ts_us{0};
static std::atomic<uint32_t> g_latest_rtt_us{0};
static std::atomic<uint32_t> g_i2c_error_count{0};

// Anti-aliased IMU accumulator for 100 Hz Pose Estimator (averages all 20 samples per 10 ms step)
static portMUX_TYPE g_imu_accum_mux = portMUX_INITIALIZER_UNLOCKED;
static float    g_accum_ax = 0.0f, g_accum_ay = 0.0f, g_accum_az = 0.0f;
static float    g_accum_gx = 0.0f, g_accum_gy = 0.0f, g_accum_gz = 0.0f;
static uint32_t g_accum_count = 0;
static float    g_last_avg_ax = 0.0f, g_last_avg_ay = 0.0f, g_last_avg_az = 1.0f;
static float    g_last_avg_gx = 0.0f, g_last_avg_gy = 0.0f, g_last_avg_gz = 0.0f;

// Boot sensor status flags
static bool g_boot_imu_ok   = false;
static bool g_boot_ina_l_ok = false;
static bool g_boot_ina_r_ok = false;
static bool g_boot_mag_ok   = false;
static bool g_boot_tof_ok   = false;
static bool g_boot_us100_ok = false;

static int64_t g_mode_btn_last_edge_us  = 0;
static int     g_mode_btn_last_level    = 1;
static int64_t g_estop_btn_last_edge_us = 0;
static int     g_estop_btn_last_level   = 1;
static uint32_t g_led_tick = 0;

static void button_and_led_timer_cb(void* arg) {
    const int64_t now_us = esp_timer_get_time();
    g_led_tick++;

    // 1. GPIO 3: Mode Switch (supports either latching toggle switch or momentary button)
    int mode_pin = gpio_get_level(cfg::kPinModeSwitch);
    if (cfg::kModePinIsLatchingSwitch) {
        g_mode_live_mapping.store(mode_pin == 0, std::memory_order_relaxed);
    } else if (mode_pin != g_mode_btn_last_level && (now_us - g_mode_btn_last_edge_us) > 50000) {
        g_mode_btn_last_level   = mode_pin;
        g_mode_btn_last_edge_us = now_us;
        if (mode_pin == 0) {
            bool next_mode = !g_mode_live_mapping.load(std::memory_order_relaxed);
            g_mode_live_mapping.store(next_mode, std::memory_order_relaxed);
        }
    }

    // 2. GPIO 0: Hardware E-Stop Latch Button (cannot be cleared by normal laptop heartbeats)
    int estop_pin = gpio_get_level(cfg::kPinEstopButton);
    if (estop_pin != g_estop_btn_last_level && (now_us - g_estop_btn_last_edge_us) > 50000) {
        g_estop_btn_last_level   = estop_pin;
        g_estop_btn_last_edge_us = now_us;
        if (estop_pin == 0) {
            bool latched = !g_hw_estop_latched.load(std::memory_order_relaxed);
            g_hw_estop_latched.store(latched, std::memory_order_relaxed);
            g_run_state.store(latched ? static_cast<uint8_t>(RunState::STOPPED)
                                      : static_cast<uint8_t>(RunState::RUNNING),
                              std::memory_order_relaxed);
        }
    }

    // 3. Status LED indicator: Solid ON in Mode 2, 2 Hz blink in Mode 1, fast 10 Hz flash on E-Stop
    bool live_mode = g_mode_live_mapping.load(std::memory_order_relaxed);
    bool estop     = g_hw_estop_latched.load(std::memory_order_relaxed) || g_low_batt_latched.load(std::memory_order_relaxed);
    int led_state  = estop ? ((g_led_tick / 10) & 1) : (live_mode ? 1 : ((g_led_tick / 50) & 1));
    gpio_set_level(cfg::kPinStatusLed, led_state);
}

// -------------------- CORE 1: 2 kHz IMU FIFO Task (Priority 24) --------------------
static void imu_task(void* arg) {
    while (true) {
        if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(20)) > 0) {
            g_imu.drainFifoToRingBuffer(g_imu_ring);
        }
    }
}

// -------------------- CORE 1: 15.6 Hz DSP & Raw 2 kHz Batch Task (Priority 18) --------------------
static void dsp_task(void* arg) {
    ESP_LOGI(TAG, "Calibrating stationary gyro bias for 3 seconds (keep robot still)...");
    double sum_gx = 0.0, sum_gy = 0.0, sum_gz = 0.0;
    uint32_t cal_samples = 0;
    uint64_t start_us = static_cast<uint64_t>(esp_timer_get_time());
    while (static_cast<uint64_t>(esp_timer_get_time()) - start_us < 3000000ULL) {
        ImuSample s{};
        while (g_imu_ring.pop(s)) {
            sum_gx += s.gx_rad_s;
            sum_gy += s.gy_rad_s;
            sum_gz += s.gz_rad_s;
            cal_samples++;
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    if (cal_samples > 100) {
        g_calib.gyro_bias_rad_s[0] = static_cast<float>(sum_gx / cal_samples);
        g_calib.gyro_bias_rad_s[1] = static_cast<float>(sum_gy / cal_samples);
        g_calib.gyro_bias_rad_s[2] = static_cast<float>(sum_gz / cal_samples);
        StorageManager::saveCalibration(g_calib);
        ESP_LOGI(TAG, "Gyro bias calibrated (%lu samples): [%.5f, %.5f, %.5f] rad/s",
                 static_cast<unsigned long>(cal_samples),
                 g_calib.gyro_bias_rad_s[0], g_calib.gyro_bias_rad_s[1], g_calib.gyro_bias_rad_s[2]);
    }

    g_dsp.init();
    size_t hop_idx = 0;
    size_t raw_idx = 0;
    constexpr float kInvAccelScale = 32768.0f / 16.0f;
    constexpr float kInvGyroScale  = (32768.0f / 2000.0f) * (180.0f / 3.14159265358979323846f);

    while (true) {
        ImuSample s{};
        while (g_imu_ring.pop(s)) {
            const float gx_corr = s.gx_rad_s - g_calib.gyro_bias_rad_s[0];
            const float gy_corr = s.gy_rad_s - g_calib.gyro_bias_rad_s[1];
            const float gz_corr = s.gz_rad_s - g_calib.gyro_bias_rad_s[2];
            g_latest_imu_temp_c.store(s.temp_c, std::memory_order_relaxed);

            // 1. Accumulate all 2 kHz samples for anti-aliased 100 Hz pose integration
            portENTER_CRITICAL(&g_imu_accum_mux);
            g_accum_ax += s.ax_g;
            g_accum_ay += s.ay_g;
            g_accum_az += s.az_g;
            g_accum_gx += gx_corr;
            g_accum_gy += gy_corr;
            g_accum_gz += gz_corr;
            g_accum_count++;
            portEXIT_CRITICAL(&g_imu_accum_mux);

            // 2. Pack raw 2 kHz int16 batch (32 samples = 16 ms) for Mode 1 Phase 2 dataset logging
            if (raw_idx == 0) {
                s_dsp_raw_batch.first_timestamp_us = s.timestamp_us;
                s_dsp_raw_batch.sample_dt_us       = 500;
            }
            s_dsp_raw_batch.samples[raw_idx++] = ImuRawSampleInt16{
                .ax = static_cast<int16_t>(std::clamp(std::lround(s.ax_g * kInvAccelScale), -32767L, 32767L)),
                .ay = static_cast<int16_t>(std::clamp(std::lround(s.ay_g * kInvAccelScale), -32767L, 32767L)),
                .az = static_cast<int16_t>(std::clamp(std::lround(s.az_g * kInvAccelScale), -32767L, 32767L)),
                .gx = static_cast<int16_t>(std::clamp(std::lround(gx_corr * kInvGyroScale), -32767L, 32767L)),
                .gy = static_cast<int16_t>(std::clamp(std::lround(gy_corr * kInvGyroScale), -32767L, 32767L)),
                .gz = static_cast<int16_t>(std::clamp(std::lround(gz_corr * kInvGyroScale), -32767L, 32767L))
            };
            if (raw_idx == 32) {
                s_dsp_raw_batch.count         = 32;
                s_dsp_raw_batch.surface_id    = g_surface_id.load(std::memory_order_relaxed);
                s_dsp_raw_batch.v_left_m_s    = g_latest_v_left.load(std::memory_order_relaxed);
                s_dsp_raw_batch.v_right_m_s   = g_latest_v_right.load(std::memory_order_relaxed);
                s_dsp_raw_batch.current_ema_a = g_latest_current_ema_a.load(std::memory_order_relaxed);
                s_dsp_raw_batch.batt_volts    = g_latest_battery_v.load(std::memory_order_relaxed);
                raw_idx = 0;

                if (!g_mode_live_mapping.load(std::memory_order_relaxed)) {
                    if (uxQueueSpacesAvailable(g_imu_raw_queue) == 0) {
                        ImuRawBatchPayload drop_raw;
                        xQueueReceive(g_imu_raw_queue, &drop_raw, 0);
                    }
                    xQueueSend(g_imu_raw_queue, &s_dsp_raw_batch, 0);
                }
            }

            // 3. Process 128-sample hop through ESP-DSP 5 Hz Butterworth HPF
            s_dsp_hop[hop_idx++] = s;
            if (hop_idx == 128) {
                hop_idx = 0;
                float rms = 0.0f;
                if (g_dsp.processHop(s_dsp_hop,
                                     g_latest_speed_m_s.load(std::memory_order_relaxed),
                                     g_latest_current_ema_a.load(std::memory_order_relaxed),
                                     s_dsp_win_pkt, rms)) {
                    g_latest_accel_rms.store(rms, std::memory_order_relaxed);
                    if (uxQueueSpacesAvailable(g_window_queue) == 0) {
                        WindowPayload drop_win;
                        xQueueReceive(g_window_queue, &drop_win, 0);
                    }
                    xQueueSend(g_window_queue, &s_dsp_win_pkt, 0);
                }
            }
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// -------------------- CORE 1: 200 Hz Control & 100 Hz Pose Task (Priority 20) --------------------
static void control_and_pose_task(void* arg) {
    TickType_t last_wake = xTaskGetTickCount();
    uint64_t prev_ctrl_us = static_cast<uint64_t>(esp_timer_get_time());
    uint64_t prev_pose_us = prev_ctrl_us;
    uint32_t tick_count = 0;

    while (true) {
        vTaskDelayUntil(&last_wake, pdMS_TO_TICKS(5)); // 200 Hz
        const uint64_t now_us = static_cast<uint64_t>(esp_timer_get_time());
        const float dt_ctrl_s = std::clamp((now_us - prev_ctrl_us) * 1e-6f, 0.001f, 0.050f);
        prev_ctrl_us = now_us;
        tick_count++;

        // Command Watchdog Timeout (300 ms) & Run/E-Stop Gate (applies in both Mode 1 & Mode 2)
        const bool estop = g_hw_estop_latched.load(std::memory_order_relaxed) ||
                           g_low_batt_latched.load(std::memory_order_relaxed);
        const bool is_running = (g_run_state.load(std::memory_order_relaxed) == static_cast<uint8_t>(RunState::RUNNING));
        const bool cmd_timed_out = g_has_received_laptop_cmd.load(std::memory_order_relaxed) &&
                                   ((now_us - g_last_cmd_rx_us.load(std::memory_order_relaxed)) > cfg::kCmdWatchdogTimeoutUs);

        if (cmd_timed_out) {
            g_motors.setWheelSpeedTargets(0.0f, 0.0f);
        }

        const bool motors_enabled = (!estop && is_running);
        float v_l = 0.0f, v_r = 0.0f;
        g_motors.updatePid(dt_ctrl_s, motors_enabled, v_l, v_r);
        g_latest_v_left.store(v_l, std::memory_order_relaxed);
        g_latest_v_right.store(v_r, std::memory_order_relaxed);
        g_latest_speed_m_s.store(0.5f * (v_l + v_r), std::memory_order_relaxed);

        // Update Pose at 100 Hz using boxcar-averaged IMU samples over the 10 ms window
        if (tick_count % 2 == 0) {
            const float dt_pose_s = std::clamp((now_us - prev_pose_us) * 1e-6f, 0.002f, 0.050f);
            prev_pose_us = now_us;

            portENTER_CRITICAL(&g_imu_accum_mux);
            if (g_accum_count > 0) {
                const float inv_n = 1.0f / static_cast<float>(g_accum_count);
                g_last_avg_ax = g_accum_ax * inv_n;
                g_last_avg_ay = g_accum_ay * inv_n;
                g_last_avg_az = g_accum_az * inv_n;
                g_last_avg_gx = g_accum_gx * inv_n;
                g_last_avg_gy = g_accum_gy * inv_n;
                g_last_avg_gz = g_accum_gz * inv_n;
                g_accum_ax = g_accum_ay = g_accum_az = 0.0f;
                g_accum_gx = g_accum_gy = g_accum_gz = 0.0f;
                g_accum_count = 0;
            }
            portEXIT_CRITICAL(&g_imu_accum_mux);

            PosePayload pose{};
            SlipCues cues{};
            g_pose_est.update(now_us, dt_pose_s, v_l, v_r,
                              g_last_avg_ax, g_last_avg_ay, g_last_avg_az,
                              g_last_avg_gx, g_last_avg_gy, g_last_avg_gz,
                              g_latest_current_ema_a.load(std::memory_order_relaxed),
                              g_latest_accel_rms.load(std::memory_order_relaxed),
                              pose, cues);

            g_latest_slip_yaw.store(cues.yaw_residual, std::memory_order_relaxed);
            g_latest_slip_cur.store(cues.current_excess, std::memory_order_relaxed);
            g_latest_slip_vib.store(cues.vibration_excess, std::memory_order_relaxed);
            g_latest_slip_score.store(cues.composite_slip, std::memory_order_relaxed);

            if (uxQueueSpacesAvailable(g_pose_queue) == 0) {
                PosePayload dummy;
                xQueueReceive(g_pose_queue, &dummy, 0);
            }
            xQueueSend(g_pose_queue, &pose, 0);
        }
    }
}

// -------------------- CORE 0: Dedicated 25 Hz INA226 & 20 Hz MMC5983MA Task (Priority 8) --------------------
static void i2c_housekeeping_task(void* arg) {
    float current_ema = 0.0f;
    float batt_v_ema  = 7.80f;
    uint32_t low_batt_consec = 0;

    while (true) {
        if (cfg::kEnableI2cSensors && g_i2c_bus != nullptr) {
            if (xSemaphoreTake(g_i2c_mutex, pdMS_TO_TICKS(15)) == pdTRUE) {
                float i_l = 0.0f, v_bus_l = 0.0f, i_r = 0.0f, v_bus_r = 0.0f;
                esp_err_t err_l = g_ina_left.readCurrentAndVoltage(i_l, v_bus_l);
                esp_err_t err_r = cfg::kEnableSecondIna226
                                ? g_ina_right.readCurrentAndVoltage(i_r, v_bus_r)
                                : ESP_OK;

                if (cfg::kEnableMagnetometer) {
                    float mx = 0.0f, my = 0.0f, mz = 0.0f;
                    if (g_mag.readMagUt(mx, my, mz) == ESP_OK) {
                        g_latest_mag_x.store(mx - g_calib.mag_offset_ut[0], std::memory_order_relaxed);
                        g_latest_mag_y.store(my - g_calib.mag_offset_ut[1], std::memory_order_relaxed);
                        g_latest_mag_z.store(mz - g_calib.mag_offset_ut[2], std::memory_order_relaxed);
                    }
                }
                xSemaphoreGive(g_i2c_mutex);

                if (err_l == ESP_OK || err_r == ESP_OK) {
                    float abs_l = (err_l == ESP_OK) ? std::fabs(i_l) : 0.0f;
                    float abs_r = (err_r == ESP_OK) ? std::fabs(i_r) : 0.0f;
                    g_latest_ina_left_a.store(abs_l, std::memory_order_relaxed);
                    g_latest_ina_right_a.store(abs_r, std::memory_order_relaxed);

                    float total_i = abs_l + abs_r;
                    current_ema = cfg::kCurrentEmaAlpha * total_i + (1.0f - cfg::kCurrentEmaAlpha) * current_ema;
                    g_latest_current_ema_a.store(current_ema, std::memory_order_relaxed);

                    float active_v = (err_l == ESP_OK && v_bus_l > 0.5f) ? v_bus_l : v_bus_r;
                    // 1-second time-constant battery EMA with hysteresis
                    batt_v_ema = (active_v > 2.0f) ? (0.08f * active_v + 0.92f * batt_v_ema) : active_v;
                    g_latest_battery_v.store(batt_v_ema, std::memory_order_relaxed);

                    if (!cfg::kBenchTestNoMotors && active_v > 2.0f) {
                        if (batt_v_ema < cfg::kBatteryLowCutoffVolts) {
                            if (++low_batt_consec >= 25) { // 1 full second below 6.40 V
                                g_low_batt_latched.store(true, std::memory_order_relaxed);
                                g_motors.emergencyStop();
                                ESP_LOGE(TAG, "LOW BATTERY CUTOFF (%.2fV < 6.40V for 1s)! Motors halted.", batt_v_ema);
                            }
                        } else if (batt_v_ema > cfg::kBatteryRecoverVolts) {
                            low_batt_consec = 0;
                            g_low_batt_latched.store(false, std::memory_order_relaxed);
                        }
                    }
                } else {
                    g_i2c_error_count.fetch_add(1, std::memory_order_relaxed);
                }
            }
        }
        vTaskDelay(pdMS_TO_TICKS(40)); // 25 Hz
    }
}

// -------------------- CORE 0: Dedicated US-100 Ultrasonic Task (Priority 7) --------------------
static void us100_task(void* arg) {
    uint32_t loop_cnt = 0;
    while (true) {
        if (cfg::kEnableUs100Uart) {
            uint16_t dist_mm = 0;
            if (g_us100.readDistanceMm(dist_mm, 50) == ESP_OK && dist_mm >= 20 && dist_mm <= 4500) {
                g_latest_us100_mm.store(dist_mm, std::memory_order_relaxed);
                g_latest_us100_ts_us.store(static_cast<uint64_t>(esp_timer_get_time()), std::memory_order_relaxed);
            } else {
                // Invalidate stale US-100 distance after 300 ms of unplug/timeout
                uint64_t age_us = static_cast<uint64_t>(esp_timer_get_time()) -
                                  g_latest_us100_ts_us.load(std::memory_order_relaxed);
                if (age_us > 300000ULL) {
                    g_latest_us100_mm.store(0, std::memory_order_relaxed);
                }
            }
            if (loop_cnt % 15 == 0) {
                int8_t temp_c = 25;
                if (g_us100.readTemperatureC(temp_c, 25) == ESP_OK) {
                    g_latest_us100_temp_c.store(temp_c, std::memory_order_relaxed);
                }
            }
        }
        loop_cnt++;
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

// -------------------- CORE 0: 15 Hz VL53L8CX 8x8 ToF Task on SPI3_HOST (Priority 10) --------------------
static void tof_task(void* arg) {
    auto* tof_dev     = new VL53L8CX_Configuration{};
    auto* tof_results = new VL53L8CX_ResultsData{};
    bool tof_ready    = false;

    // Initialize SPI3_HOST bus exclusively for VL53L8CX
    spi_bus_config_t buscfg = {};
    buscfg.mosi_io_num     = cfg::kPinTofMosi;
    buscfg.miso_io_num     = cfg::kPinTofMiso;
    buscfg.sclk_io_num     = cfg::kPinTofSclk;
    buscfg.quadwp_io_num   = -1;
    buscfg.quadhd_io_num   = -1;
    buscfg.max_transfer_sz = 32768 + 8; // Supports 32 KB chunks for fast 84 KB firmware load

    if (spi_bus_initialize(cfg::kTofSpiHost, &buscfg, SPI_DMA_CH_AUTO) == ESP_OK) {
        spi_device_interface_config_t devcfg = {};
        devcfg.clock_speed_hz = cfg::kTofSpiHz; // 3 MHz
        devcfg.mode           = 3;              // VL53L8CX uses SPI Mode 3 (CPOL=1, CPHA=1)
        devcfg.spics_io_num   = cfg::kPinTofCs;
        devcfg.queue_size     = 1;

        if (spi_bus_add_device(cfg::kTofSpiHost, &devcfg, &tof_dev->platform.spi_handle) == ESP_OK) {
            uint8_t is_alive = 0;
            if (vl53l8cx_is_alive(tof_dev, &is_alive) == VL53L8CX_STATUS_OK && is_alive) {
                if (vl53l8cx_init(tof_dev) == VL53L8CX_STATUS_OK) {
                    vl53l8cx_set_resolution(tof_dev, VL53L8CX_RESOLUTION_8X8);
                    vl53l8cx_set_ranging_frequency_hz(tof_dev, 15);
                    vl53l8cx_start_ranging(tof_dev);
                    tof_ready     = true;
                    g_boot_tof_ok = true;
                    ESP_LOGI(TAG, "VL53L8CX 8x8 ToF initialized on SPI3_HOST @ 15 Hz");
                }
            }
        }
    }

    static TofPayload s_tof_pkt{};
    while (true) {
        if (tof_ready) {
            uint8_t ready = 0;
            if (vl53l8cx_check_data_ready(tof_dev, &ready) == VL53L8CX_STATUS_OK && ready) {
                const uint64_t frame_ts_us = static_cast<uint64_t>(esp_timer_get_time());
                if (vl53l8cx_get_ranging_data(tof_dev, tof_results) == VL53L8CX_STATUS_OK) {
                    s_tof_pkt.timestamp_us = frame_ts_us;
                    for (int i = 0; i < 64; ++i) {
                        s_tof_pkt.dist_mm[i] = static_cast<uint16_t>(tof_results->distance_mm[i]);
                        s_tof_pkt.status[i]  = tof_results->target_status[i];
                    }
                    s_tof_pkt.us100_mm     = g_latest_us100_mm.load(std::memory_order_relaxed);
                    s_tof_pkt.us100_temp_c = g_latest_us100_temp_c.load(std::memory_order_relaxed);

                    if (uxQueueSpacesAvailable(g_tof_queue) == 0) {
                        TofPayload dummy;
                        xQueueReceive(g_tof_queue, &dummy, 0);
                    }
                    xQueueSend(g_tof_queue, &s_tof_pkt, 0);
                }
            }
        }
        vTaskDelay(pdMS_TO_TICKS(5)); // 200 Hz poll on dedicated SPI3 bus -> <5 ms frame latency
    }
}

// -------------------- CORE 0: Mode 1 UDP / Mode 2 Luckfox UART Router (Priority 5) --------------------
static void comms_and_telemetry_task(void* arg) {
    ClassPayload    cls{};
    LaptopCmdPacket cmd{};
    uint32_t last_10hz_ms = 0;
    uint32_t last_1hz_ms  = 0;

    while (true) {
        bool live_mode  = g_mode_live_mapping.load(std::memory_order_relaxed);
        uint8_t surf_id = g_surface_id.load(std::memory_order_relaxed);
        uint8_t run_st  = g_run_state.load(std::memory_order_relaxed);
        bool is_running = (run_st == static_cast<uint8_t>(RunState::RUNNING)) &&
                          !g_hw_estop_latched.load(std::memory_order_relaxed);

        // Poll incoming commands from Laptop / Web Dashboard over UDP
        if (g_udp.pollLaptopCommand(cmd)) {
            g_last_cmd_rx_us.store(static_cast<uint64_t>(esp_timer_get_time()), std::memory_order_relaxed);
            g_has_received_laptop_cmd.store(true, std::memory_order_relaxed);

            if (cmd.clear_estop == 0x5A) {
                g_hw_estop_latched.store(false, std::memory_order_relaxed);
            }
            if (!cfg::kModePinIsLatchingSwitch && (cmd.mode_cmd == 0 || cmd.mode_cmd == 1)) {
                live_mode = (cmd.mode_cmd == 1);
                g_mode_live_mapping.store(live_mode, std::memory_order_relaxed);
            }
            if (cmd.surface_id < 6) {
                g_surface_id.store(cmd.surface_id, std::memory_order_relaxed);
                surf_id = cmd.surface_id;
            }
            // Do not allow laptop heartbeat to override a physical hardware E-stop
            if (!g_hw_estop_latched.load(std::memory_order_relaxed) && cmd.logging_state <= 2) {
                g_run_state.store(cmd.logging_state, std::memory_order_relaxed);
                run_st     = cmd.logging_state;
                is_running = (run_st == static_cast<uint8_t>(RunState::RUNNING));
            }
            g_motors.setWheelSpeedTargets(cmd.target_v_left, cmd.target_v_right);
        }

        // Stream raw 2 kHz IMU batches in Mode 1
        while (xQueueReceive(g_imu_raw_queue, &s_comms_raw, 0) == pdTRUE) {
            if (!live_mode && is_running) {
                g_udp.sendTelemetryFrame(MsgType::IMU_RAW, surf_id, &s_comms_raw, sizeof(s_comms_raw));
            }
        }

        while (xQueueReceive(g_window_queue, &s_comms_win, 0) == pdTRUE) {
            if (live_mode) {
                g_link.sendPacket(MsgType::WINDOW, &s_comms_win, sizeof(s_comms_win));
            } else if (is_running) {
                g_udp.sendTelemetryFrame(MsgType::WINDOW, surf_id, &s_comms_win, sizeof(s_comms_win));
            }
        }
        while (xQueueReceive(g_pose_queue, &s_comms_pose, 0) == pdTRUE) {
            if (live_mode) {
                g_link.sendPacket(MsgType::POSE, &s_comms_pose, sizeof(s_comms_pose));
            } else if (is_running) {
                g_udp.sendTelemetryFrame(MsgType::POSE, surf_id, &s_comms_pose, sizeof(s_comms_pose));
            }
        }
        while (xQueueReceive(g_tof_queue, &s_comms_tof, 0) == pdTRUE) {
            if (live_mode) {
                g_link.sendPacket(MsgType::TOF, &s_comms_tof, sizeof(s_comms_tof));
            } else if (is_running) {
                g_udp.sendTelemetryFrame(MsgType::TOF, surf_id, &s_comms_tof, sizeof(s_comms_tof));
            }
        }

        uint32_t true_rtt_us = 0;
        if (live_mode && g_link.pollClassResult(cls, true_rtt_us)) {
            g_latest_rtt_us.store(true_rtt_us, std::memory_order_relaxed);
            ESP_LOGI(TAG, "Luckfox CLASS=%u (conf=%.2f) TrueLinkRTT=%lu us",
                     cls.class_id, cls.confidence, static_cast<unsigned long>(true_rtt_us));
        }

        uint32_t now_ms = static_cast<uint32_t>(esp_timer_get_time() / 1000ULL);

        if (now_ms - last_10hz_ms >= 100) {
            last_10hz_ms = now_ms;
            float batt_v  = g_latest_battery_v.load(std::memory_order_relaxed);
            float cur_ema = g_latest_current_ema_a.load(std::memory_order_relaxed);

            s_comms_diag.timestamp_us       = static_cast<uint64_t>(esp_timer_get_time());
            s_comms_diag.mode_live_mapping  = live_mode ? 1 : 0;
            s_comms_diag.run_state          = g_hw_estop_latched.load() ? 0 : run_st;
            s_comms_diag.active_surface_id  = surf_id;
            s_comms_diag.batt_volts         = batt_v;
            s_comms_diag.ina_left_amps      = g_latest_ina_left_a.load(std::memory_order_relaxed);
            s_comms_diag.ina_right_amps     = g_latest_ina_right_a.load(std::memory_order_relaxed);
            s_comms_diag.current_ema_amps   = cur_ema;
            s_comms_diag.power_watts        = batt_v * cur_ema;
            s_comms_diag.pcnt_left_total    = g_motors.totalLeftCounts();
            s_comms_diag.pcnt_right_total   = g_motors.totalRightCounts();
            s_comms_diag.v_left_m_s         = g_latest_v_left.load(std::memory_order_relaxed);
            s_comms_diag.v_right_m_s        = g_latest_v_right.load(std::memory_order_relaxed);
            s_comms_diag.v_target_m_s       = g_motors.targetLeftSpeed();
            s_comms_diag.pwm_left_pct       = g_motors.pwmLeftPct();
            s_comms_diag.pwm_right_pct      = g_motors.pwmRightPct();
            s_comms_diag.ax_raw_g           = g_last_avg_ax;
            s_comms_diag.ay_raw_g           = g_last_avg_ay;
            s_comms_diag.az_raw_g           = g_last_avg_az;
            s_comms_diag.gx_rad_s           = g_last_avg_gx;
            s_comms_diag.gy_rad_s           = g_last_avg_gy;
            s_comms_diag.gz_rad_s           = g_last_avg_gz;
            s_comms_diag.imu_temp_c         = g_latest_imu_temp_c.load(std::memory_order_relaxed);
            s_comms_diag.accel_rms_g        = g_latest_accel_rms.load(std::memory_order_relaxed);
            s_comms_diag.mag_x_ut           = g_latest_mag_x.load(std::memory_order_relaxed);
            s_comms_diag.mag_y_ut           = g_latest_mag_y.load(std::memory_order_relaxed);
            s_comms_diag.mag_z_ut           = g_latest_mag_z.load(std::memory_order_relaxed);
            s_comms_diag.slip_yaw_cue       = g_latest_slip_yaw.load(std::memory_order_relaxed);
            s_comms_diag.slip_cur_cue       = g_latest_slip_cur.load(std::memory_order_relaxed);
            s_comms_diag.slip_vib_cue       = g_latest_slip_vib.load(std::memory_order_relaxed);
            s_comms_diag.slip_score         = g_latest_slip_score.load(std::memory_order_relaxed);
            s_comms_diag.us100_mm           = g_latest_us100_mm.load(std::memory_order_relaxed);
            s_comms_diag.us100_temp_c       = g_latest_us100_temp_c.load(std::memory_order_relaxed);
            s_comms_diag.imu_fifo_overflows = g_imu.fifoOverflowCount() + g_imu_ring.overflowCount();
            s_comms_diag.i2c_error_count    = g_i2c_error_count.load(std::memory_order_relaxed);
            s_comms_diag.uart_tx_frames     = g_link.txFrames();
            s_comms_diag.uart_crc_drops     = g_link.droppedFrames();
            s_comms_diag.udp_tx_frames      = g_udp.txFrames();
            s_comms_diag.udp_drops          = g_udp.udpDrops();
            s_comms_diag.link_rtt_us        = g_latest_rtt_us.load(std::memory_order_relaxed);
            s_comms_diag.free_sram_bytes    = static_cast<uint32_t>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
            s_comms_diag.free_psram_bytes   = static_cast<uint32_t>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM));

            g_udp.sendTelemetryFrame(MsgType::SYS_DIAG, surf_id, &s_comms_diag, sizeof(s_comms_diag));
            if (live_mode) {
                g_link.sendPacket(MsgType::SYS_DIAG, &s_comms_diag, sizeof(s_comms_diag));
            }
        }

        if (now_ms - last_1hz_ms >= 1000) {
            last_1hz_ms = now_ms;
            if (live_mode) {
                StatusPayload st{
                    .timestamp_us   = static_cast<uint64_t>(esp_timer_get_time()),
                    .uptime_s       = now_ms / 1000U,
                    .dropped_frames = g_link.droppedFrames(),
                    .cpu_load       = 35
                };
                g_link.sendPacket(MsgType::STATUS, &st, sizeof(st));
            }

            ESP_LOGI(TAG, "[%s | %s | %s] US100=%u mm (%dC) | RMS=%.3fg | Batt=%.2fV | PCNT=(%ld,%ld) | IMU_OVF=%lu",
                     live_mode ? "MODE2:LUCKFOX" : "MODE1:UDP",
                     kSurfaceNames[surf_id % 6],
                     is_running ? "RUN" : (g_hw_estop_latched.load() ? "ESTOP" : "STOP"),
                     g_latest_us100_mm.load(), g_latest_us100_temp_c.load(),
                     g_latest_accel_rms.load(), g_latest_battery_v.load(),
                     static_cast<long>(g_motors.totalLeftCounts()),
                     static_cast<long>(g_motors.totalRightCounts()),
                     static_cast<unsigned long>(g_imu.fifoOverflowCount() + g_imu_ring.overflowCount()));
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
}

extern "C" void app_main(void) {
    // Standard NVS erase-on-error initialization pattern
    esp_err_t nvs_ret = nvs_flash_init();
    if (nvs_ret == ESP_ERR_NVS_NO_FREE_PAGES || nvs_ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs_ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs_ret);

    StorageManager::init();
    StorageManager::loadCalibration(g_calib);

    // Configure Mode Switch (GPIO 3), E-Stop Button (GPIO 0), and Status LED (GPIO 38)
    gpio_config_t btn_cfg = {};
    btn_cfg.mode         = GPIO_MODE_INPUT;
    btn_cfg.pin_bit_mask = (1ULL << cfg::kPinModeSwitch) | (1ULL << cfg::kPinEstopButton);
    btn_cfg.pull_up_en   = GPIO_PULLUP_ENABLE;
    btn_cfg.pull_down_en = GPIO_PULLDOWN_DISABLE;
    ESP_ERROR_CHECK(gpio_config(&btn_cfg));

    gpio_config_t led_cfg = {};
    led_cfg.mode         = GPIO_MODE_OUTPUT;
    led_cfg.pin_bit_mask = (1ULL << cfg::kPinStatusLed);
    ESP_ERROR_CHECK(gpio_config(&led_cfg));

    g_i2c_mutex     = xSemaphoreCreateMutex();
    g_window_queue  = xQueueCreate(4, sizeof(WindowPayload));
    g_imu_raw_queue = xQueueCreate(8, sizeof(ImuRawBatchPayload));
    g_pose_queue    = xQueueCreate(8, sizeof(PosePayload));
    g_tof_queue     = xQueueCreate(4, sizeof(TofPayload));

    if (cfg::kEnableI2cSensors) {
        i2c_master_bus_config_t bus_cfg = {};
        bus_cfg.i2c_port          = cfg::kI2cPortNum;
        bus_cfg.sda_io_num        = cfg::kPinI2cSda;
        bus_cfg.scl_io_num        = cfg::kPinI2cScl;
        bus_cfg.clk_source        = I2C_CLK_SRC_DEFAULT;
        bus_cfg.glitch_ignore_cnt = 7;
        bus_cfg.flags.enable_internal_pullup = true;
        ESP_ERROR_CHECK(i2c_new_master_bus(&bus_cfg, &g_i2c_bus));

        // Register INA226 & MMC5983MA at 400 kHz max spec (VL53L8CX registers at kI2cFreqHz)
        g_boot_ina_l_ok = (g_ina_left.init(g_i2c_bus, cfg::kIna226LeftAddr, cfg::kI2cStdFastHz,
                                        cfg::kIna226ShuntOhms, cfg::kIna226MaxAmp) == ESP_OK);
        if (cfg::kEnableSecondIna226) {
            g_boot_ina_r_ok = (g_ina_right.init(g_i2c_bus, cfg::kIna226RightAddr, cfg::kI2cStdFastHz,
                                                cfg::kIna226ShuntOhms, cfg::kIna226MaxAmp) == ESP_OK);
        }
        if (cfg::kEnableMagnetometer) {
            g_boot_mag_ok = (g_mag.init(g_i2c_bus, cfg::kI2cStdFastHz) == ESP_OK);
        }
    }

    if (cfg::kEnableUs100Uart) {
        if (g_us100.init(cfg::kUs100UartPort, cfg::kPinUs100Tx, cfg::kPinUs100Rx, cfg::kUs100BaudRate) == ESP_OK) {
            uint16_t test_mm = 0;
            g_boot_us100_ok = (g_us100.readDistanceMm(test_mm, 60) == ESP_OK);
        }
    }

    // Apply calibrated wheel diameter and track width from SPIFFS blob
    g_motors.init(g_calib.wheel_diameter_m);
    g_pose_est.setTrackWidth(g_calib.track_width_m);
    g_link.init();
    g_udp.initSoftAp();

    TaskHandle_t imu_task_handle = nullptr;
    xTaskCreatePinnedToCore(imu_task, "imu_task", 4096, nullptr, 24, &imu_task_handle, 1);
    if (cfg::kEnableImu) {
        g_boot_imu_ok = (g_imu.init(cfg::kImuSpiHost, cfg::kPinImuMosi, cfg::kPinImuMiso,
                                    cfg::kPinImuSclk, cfg::kPinImuCs, cfg::kPinImuInt1,
                                    imu_task_handle) == ESP_OK);
    }

    // Spawn tasks with safe stack sizes verified against frame sizes
    xTaskCreatePinnedToCore(control_and_pose_task,    "ctrl_pose", 4096,  nullptr, 20, nullptr, 1);
    xTaskCreatePinnedToCore(dsp_task,                 "dsp_task",  8192,  nullptr, 18, nullptr, 1);
    xTaskCreatePinnedToCore(tof_task,                 "tof_task",  10240, nullptr, 10, nullptr, 0);
    xTaskCreatePinnedToCore(i2c_housekeeping_task,    "i2c_hk",    4096,  nullptr,  8, nullptr, 0);
    xTaskCreatePinnedToCore(us100_task,               "us100_tsk", 4096,  nullptr,  7, nullptr, 0);
    xTaskCreatePinnedToCore(comms_and_telemetry_task, "comms_udp", 8192,  nullptr,  5, nullptr, 0);

    esp_timer_create_args_t btn_timer_args = {};
    btn_timer_args.callback = &button_and_led_timer_cb;
    btn_timer_args.name     = "btn_led_200hz";
    esp_timer_handle_t btn_timer = nullptr;
    ESP_ERROR_CHECK(esp_timer_create(&btn_timer_args, &btn_timer));
    ESP_ERROR_CHECK(esp_timer_start_periodic(btn_timer, 5000));

    vTaskDelay(pdMS_TO_TICKS(500));
    ESP_LOGI(TAG, "================ BOOT SENSOR SELF-TEST TABLE ================");
    ESP_LOGI(TAG, "  ICM-42688-P (SPI2 DMA 2kHz) : %s", g_boot_imu_ok   ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  VL53L8CX 8x8 ToF (I2C0)     : %s", g_boot_tof_ok   ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  INA226 Left  (0x40 @ 400kHz): %s", g_boot_ina_l_ok ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  INA226 Right (0x41 @ 400kHz): %s", g_boot_ina_r_ok ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  MMC5983MA Mag(0x30 @ 400kHz): %s", g_boot_mag_ok   ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  US-100 Ultrasonic (UART2)   : %s", g_boot_us100_ok ? "OK" : "FAIL");
    ESP_LOGI(TAG, "=============================================================");
}