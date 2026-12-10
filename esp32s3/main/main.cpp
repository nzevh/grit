#include <cstdio>
#include <cstring>
#include <cmath>
#include <algorithm>
#include <atomic>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "driver/spi_master.h"
#include "driver/i2c_master.h"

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
#include "zkbm1_motor.hpp"
#include "dsp_processor.hpp"
#include "pose_estimator.hpp"
#include "luckfox_link.hpp"
#include "wifi_udp_telemetry.hpp"
#include "motion_safety.hpp"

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
static Ina226              g_ina[4]; // [0]=FL/L (0x40), [1]=FR/R (0x41), [2]=RL (0x44), [3]=RR (0x45)
static Mmc5983ma           g_mag;
static ZkBm1Drive          g_drive;
static DspProcessor        g_dsp;
static PoseEstimator       g_pose_est;
static LuckfoxLink         g_link;
static WifiUdpTelemetry    g_udp;
static CalibrationData     g_calib{};

static i2c_master_bus_handle_t g_i2c_sensors_bus = nullptr;
static QueueHandle_t           g_window_queue    = nullptr;
static QueueHandle_t           g_imu_raw_queue   = nullptr;
static QueueHandle_t           g_pose_queue      = nullptr;
static QueueHandle_t           g_tof_queue       = nullptr;

// Static SRAM buffers (prevents stack overflows in dsp_task & comms_and_telemetry_task)
static ImuSample          s_dsp_hop[128];
static WindowPayload      s_dsp_win_pkt;
static ImuRawBatchPayload s_dsp_raw_batch;
static WindowPayload      s_comms_win;
static ImuRawBatchPayload s_comms_raw;
static PosePayload        s_comms_pose;
static TofPayload         s_comms_tof;
static SysDiagPayload     s_comms_diag;

// Cross-core shared drive telemetry protected by spinlock
static portMUX_TYPE   g_drive_telem_mux = portMUX_INITIALIZER_UNLOCKED;
static DriveTelemetry g_latest_drive_telem{};

// Atomic Cross-Core State & Sensor Diagnostics
static std::atomic<bool>     g_mode_live_mapping{false};
static std::atomic<uint8_t>  g_run_state{static_cast<uint8_t>(RunState::STOPPED)};
struct TimedCommand { LaptopCmdPacket packet; uint64_t received_us; };
static QueueHandle_t g_command_queue = nullptr;
// Sticky until the control task consumes it; a later RUN cannot overwrite STOP.
static std::atomic<bool> g_stop_requested{false};
static std::atomic<bool> g_calibration_ready{false};
static std::atomic<uint64_t> g_latest_imu_sample_us{0};
static std::atomic<float> g_target_left{0}, g_target_right{0};
static std::atomic<bool>     g_hw_estop_latched{true};
static std::atomic<bool>     g_low_batt_latched{false};
static std::atomic<uint64_t> g_battery_last_valid_us{0};
static std::atomic<uint8_t>  g_surface_id{0};

static std::atomic<float>    g_latest_v_left{0.0f};
static std::atomic<float>    g_latest_v_right{0.0f};
static std::atomic<float>    g_latest_speed_m_s{0.0f};
static std::atomic<float>    g_latest_ina_amps[4]{};
static std::atomic<float>    g_latest_ina_signed_a[4]{}, g_latest_ina_bus_v[4]{};
static std::atomic<uint64_t> g_latest_mag_ts_us{0}, g_latest_us100_temp_ts_us{0}, g_latest_tof_ts_us{0}, g_latest_ina_poll_us{0};
static std::atomic<bool> g_drive_feedback_valid{false};
static std::atomic<uint8_t>  g_ina_online_mask{0};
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

// Anti-aliased 2 kHz IMU accumulator for 100 Hz Pose Estimator
static portMUX_TYPE g_imu_accum_mux = portMUX_INITIALIZER_UNLOCKED;
static float    g_accum_ax = 0.0f, g_accum_ay = 0.0f, g_accum_az = 0.0f;
static float    g_accum_gx = 0.0f, g_accum_gy = 0.0f, g_accum_gz = 0.0f;
static uint32_t g_accum_count = 0;
static float    g_last_avg_ax = 0.0f, g_last_avg_ay = 0.0f, g_last_avg_az = 1.0f;
static float    g_last_avg_gx = 0.0f, g_last_avg_gy = 0.0f, g_last_avg_gz = 0.0f;

// Boot self-test flags
static bool g_boot_imu_ok   = false;
static std::atomic<bool> g_boot_tof_ok{false};
static bool g_boot_mag_ok   = false;
static bool g_boot_us100_ok = false;

static int64_t  g_mode_btn_last_edge_us  = 0;
static int      g_mode_btn_last_level    = 1;
static uint32_t g_led_tick = 0;

static void button_and_led_timer_cb(void* arg) {
    const int64_t now_us = esp_timer_get_time();
    g_led_tick++;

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

    if constexpr (cfg::kPinStatusLed != GPIO_NUM_NC) {
        bool live_mode = g_mode_live_mapping.load(std::memory_order_relaxed);
        bool estop     = g_hw_estop_latched.load(std::memory_order_relaxed) ||
                         g_low_batt_latched.load(std::memory_order_relaxed);
        int led_state  = estop ? ((g_led_tick / 10) & 1) : (live_mode ? 1 : ((g_led_tick / 50) & 1));
        gpio_set_level(cfg::kPinStatusLed, led_state);
    }
}

// -------------------- CORE 1: 2 kHz IMU FIFO Task (Priority 24) --------------------
static void imu_task(void* arg) {
    while (true) {
        if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(20)) > 0) {
            g_imu.drainFifoToRingBuffer(g_imu_ring);
        }
    }
}

static inline int16_t round_clamp_i16(float v) noexcept {
    if (!std::isfinite(v)) return 0;
    const float c = std::clamp(v, -32767.0f, 32767.0f);
    return static_cast<int16_t>(c >= 0.0f ? (c + 0.5f) : (c - 0.5f));
}

// -------------------- CORE 1: 15.6 Hz DSP & Raw 2 kHz Batch Task (Priority 18) --------------------
static bool validImuSample(const ImuSample& s) {
    return s.timestamp_us != 0 && std::isfinite(s.ax_g) && std::isfinite(s.ay_g) &&
           std::isfinite(s.az_g) && std::isfinite(s.gx_rad_s) &&
           std::isfinite(s.gy_rad_s) && std::isfinite(s.gz_rad_s) && std::isfinite(s.temp_c);
}

static void dsp_task(void* arg) {
    ESP_LOGI(TAG, "Calibrating stationary gyro bias for 3 seconds (keep robot still)...");
    double sum_gx = 0.0, sum_gy = 0.0, sum_gz = 0.0;
    uint32_t cal_samples = 0;
    uint64_t start_us = static_cast<uint64_t>(esp_timer_get_time());
    while (static_cast<uint64_t>(esp_timer_get_time()) - start_us < 3000000ULL) {
        ImuSample s{};
        while (g_imu_ring.pop(s)) {
            if (!validImuSample(s)) continue;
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
    g_calibration_ready.store(cal_samples > 100 || !cfg::kEnableImu);
    size_t hop_idx = 0;
    size_t raw_idx = 0;
    uint64_t prev_sample_ts = 0;
    constexpr float kInvAccelScale = 32768.0f / 16.0f;
    constexpr float kInvGyroScale  = (32768.0f / 2000.0f) * (180.0f / 3.14159265358979323846f);

    while (true) {
        ImuSample s{};
        while (g_imu_ring.pop(s)) {
            if (!validImuSample(s)) {
                raw_idx = hop_idx = 0;
                prev_sample_ts = 0;
                g_dsp.init();
                continue;
            }
            // A discontinuity is not a contiguous 2 kHz training batch.
            if (prev_sample_ts && (s.timestamp_us <= prev_sample_ts || s.timestamp_us - prev_sample_ts > 1000)) {
                raw_idx = hop_idx = 0;
                g_dsp.init();
            }
            prev_sample_ts = s.timestamp_us;
            const float gx_corr = s.gx_rad_s - g_calib.gyro_bias_rad_s[0];
            const float gy_corr = s.gy_rad_s - g_calib.gyro_bias_rad_s[1];
            const float gz_corr = s.gz_rad_s - g_calib.gyro_bias_rad_s[2];
            g_latest_imu_temp_c.store(s.temp_c, std::memory_order_relaxed);

            portENTER_CRITICAL(&g_imu_accum_mux);
            g_accum_ax += s.ax_g;
            g_accum_ay += s.ay_g;
            g_accum_az += s.az_g;
            g_accum_gx += gx_corr;
            g_accum_gy += gy_corr;
            g_accum_gz += gz_corr;
            g_accum_count++;
            portEXIT_CRITICAL(&g_imu_accum_mux);
            g_latest_imu_sample_us.store(s.timestamp_us);

            if (raw_idx == 0) {
                s_dsp_raw_batch.first_timestamp_us = s.timestamp_us;
                s_dsp_raw_batch.sample_dt_us       = 500;
            }
            s_dsp_raw_batch.samples[raw_idx++] = ImuRawSampleInt16{
                .ax = round_clamp_i16(s.ax_g * kInvAccelScale),
                .ay = round_clamp_i16(s.ay_g * kInvAccelScale),
                .az = round_clamp_i16(s.az_g * kInvAccelScale),
                .gx = round_clamp_i16(gx_corr * kInvGyroScale),
                .gy = round_clamp_i16(gy_corr * kInvGyroScale),
                .gz = round_clamp_i16(gz_corr * kInvGyroScale)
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

            s_dsp_hop[hop_idx++] = s;
            if (hop_idx == 128) {
                hop_idx = 0;
                float rms = 0.0f;

                float sum_abs_gz = 0.0f;
                const float gz_bias = g_calib.gyro_bias_rad_s[2];
                for (int i = 0; i < 128; ++i) {
                    sum_abs_gz += std::fabs(s_dsp_hop[i].gz_rad_s - gz_bias);
                }
                const float mean_abs_gz_rad_s = sum_abs_gz * (1.0f / 128.0f);
                const float mean_speed = 0.5f * (
                    g_latest_v_left.load(std::memory_order_relaxed) +
                    g_latest_v_right.load(std::memory_order_relaxed));
                const float current_ema = g_latest_current_ema_a.load(std::memory_order_relaxed);

                if (g_dsp.processHop(s_dsp_hop, mean_speed, current_ema,
                                     mean_abs_gz_rad_s, s_dsp_win_pkt, rms)) {
                    g_latest_accel_rms.store(rms, std::memory_order_relaxed);
                    if (uxQueueSpacesAvailable(g_window_queue) == 0) {
                        static WindowPayload drop_win;
                        xQueueReceive(g_window_queue, &drop_win, 0);
                    }
                    xQueueSend(g_window_queue, &s_dsp_win_pkt, 0);
                }
            }
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// -------------------- CORE 1: 200 Hz ZK-BM1 Control & 100 Hz Pose Task (Priority 20) --------------------
static void control_and_pose_task(void* arg) {
    TickType_t last_wake  = xTaskGetTickCount();
    uint64_t prev_ctrl_us = static_cast<uint64_t>(esp_timer_get_time());
    uint64_t prev_pose_us = prev_ctrl_us;
    uint32_t tick_count   = 0;
    MotionSafety safety;
    safety.sampleButton(gpio_get_level(cfg::kPinEstopButton) == 0, prev_ctrl_us);

    while (true) {
        vTaskDelayUntil(&last_wake, pdMS_TO_TICKS(5)); // 200 Hz
        const uint64_t now_us = static_cast<uint64_t>(esp_timer_get_time());
        const float dt_ctrl_s = std::clamp((now_us - prev_ctrl_us) * 1e-6f, 0.001f, 0.050f);
        prev_ctrl_us = now_us;
        tick_count++;

        const bool pressed = gpio_get_level(cfg::kPinEstopButton) == 0;
        const bool reset = safety.sampleButton(pressed, now_us);
        const bool stop_requested = g_stop_requested.exchange(false);
        if (stop_requested) safety.disarm();
        if (pressed || reset || stop_requested || safety.physicalLatched()) xQueueReset(g_command_queue);
        const uint64_t battery_ts = g_battery_last_valid_us.load();
        const bool battery_unavailable = !cfg::kBenchTestNoMotors &&
            (!battery_ts || g_latest_battery_v.load() < cfg::kBatteryLowCutoffVolts ||
             (now_us >= battery_ts && now_us - battery_ts > 500000));
        const uint64_t imu_ts = g_latest_imu_sample_us.load();
        const bool imu_unavailable = cfg::kEnableImu &&
            (!imu_ts || (now_us >= imu_ts && now_us - imu_ts > cfg::kImuFreshnessTimeoutUs));
        const bool inhibit = pressed || reset || stop_requested || battery_unavailable ||
                             g_low_batt_latched.load() || !g_calibration_ready.load() ||
                             imu_unavailable || !g_drive.healthy();
        safety.tick(now_us, cfg::kCmdWatchdogTimeoutUs, inhibit);
        TimedCommand incoming{};
        if (xQueueReceive(g_command_queue, &incoming, 0) == pdTRUE &&
            static_cast<uint64_t>(esp_timer_get_time()) - incoming.received_us <= cfg::kCmdWatchdogTimeoutUs) {
            const auto& cmd = incoming.packet;
            safety.command(incoming.received_us, cmd.logging_state,
                           cmd.target_v_left, cmd.target_v_right, cmd.clear_estop, inhibit);
        }
        g_hw_estop_latched.store(safety.physicalLatched());
        g_run_state.store(safety.state());
        g_drive.setSideSpeedTargets(safety.left(), safety.right());
        g_target_left.store(safety.left());
        g_target_right.store(safety.right());
        const bool motors_enabled = safety.enabled() && !cfg::kBenchTestNoMotors;
        DriveTelemetry telem{};
        g_drive.updatePid(dt_ctrl_s, motors_enabled, telem);
        g_drive_feedback_valid.store(g_drive.healthy());
        if (!g_drive.healthy()) {
            safety.disarm();
            g_run_state.store(safety.state());
            g_target_left.store(0);
            g_target_right.store(0);
            xQueueReset(g_command_queue);
        }

        portENTER_CRITICAL(&g_drive_telem_mux);
        g_latest_drive_telem = telem;
        portEXIT_CRITICAL(&g_drive_telem_mux);

        g_latest_v_left.store(telem.v_left_mean_m_s, std::memory_order_relaxed);
        g_latest_v_right.store(telem.v_right_mean_m_s, std::memory_order_relaxed);
        g_latest_speed_m_s.store(telem.v_linear_m_s, std::memory_order_relaxed);

        if (tick_count % 2 == 0) {
            const float dt_pose_s = std::clamp((now_us - prev_pose_us) * 1e-6f, 0.002f, 0.050f);
            prev_pose_us = now_us;

            bool fresh_sample = false;
            portENTER_CRITICAL(&g_imu_accum_mux);
            if (g_accum_count > 0) {
                fresh_sample = true;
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

            // Never integrate stale inertial samples or invalid drive feedback.
            if (!g_drive.healthy() || (cfg::kEnableImu &&
                (!fresh_sample || imu_unavailable || !g_calibration_ready.load()))) continue;
            PosePayload pose{};
            SlipCues cues{};
            g_pose_est.update(now_us, dt_pose_s,
                              telem.v_left_mean_m_s, telem.v_right_mean_m_s,
                              g_last_avg_ax, g_last_avg_ay, g_last_avg_az,
                              g_last_avg_gx, g_last_avg_gy, g_last_avg_gz,
                              g_latest_current_ema_a.load(std::memory_order_relaxed),
                              g_latest_accel_rms.load(std::memory_order_relaxed),
                              pose, cues, telem.four_wd_slip_diff_m_s);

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

// -------------------- CORE 0: 25 Hz 2x/4x INA226 & MMC5983MA Task on I2C_NUM_1 --------------------
static void i2c_housekeeping_task(void* arg) {
    float current_ema = 0.0f;
    float batt_v_ema  = 0.0f;
    bool have_battery_sample = false;
    uint32_t low_batt_consec = 0;

    while (true) {
        if (g_i2c_sensors_bus != nullptr) {
            float total_i = 0.0f;
            float best_v  = 0.0f;
            uint8_t ok_reads = 0;
            uint8_t expected_reads = 0;
            uint8_t online_mask = 0;

            for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) {
                if (!cfg::kEnableInaWheel[i] || !g_ina[i].isOnline()) {
                    g_latest_ina_amps[i].store(0.0f, std::memory_order_relaxed);
                    continue;
                }
                expected_reads++;
                float amps = 0.0f, volts = 0.0f;
                if (g_ina[i].readCurrentAndVoltage(amps, volts) == ESP_OK &&
                    std::isfinite(amps) && std::isfinite(volts) && volts >= 0.0f) {
                    online_mask |= static_cast<uint8_t>(1u << i);
                    const float abs_a = std::fabs(amps);
                    g_latest_ina_amps[i].store(abs_a, std::memory_order_relaxed);
                    g_latest_ina_signed_a[i].store(amps);
                    g_latest_ina_bus_v[i].store(volts);
                    total_i += abs_a;
                    if (volts > best_v) best_v = volts;
                    ok_reads++;
                } else {
                    g_latest_ina_amps[i].store(0.0f, std::memory_order_relaxed);
                    g_i2c_error_count.fetch_add(1, std::memory_order_relaxed);
                }
            }
            g_ina_online_mask.store(online_mask, std::memory_order_relaxed);
            g_latest_ina_poll_us.store(static_cast<uint64_t>(esp_timer_get_time()));

            if (ok_reads > 0) {
                current_ema = cfg::kCurrentEmaAlpha * total_i + (1.0f - cfg::kCurrentEmaAlpha) * current_ema;
                g_latest_current_ema_a.store(current_ema, std::memory_order_relaxed);

                batt_v_ema = have_battery_sample && best_v > 2.0f
                    ? 0.08f * best_v + 0.92f * batt_v_ema : best_v;
                have_battery_sample = best_v > 2.0f;
                g_latest_battery_v.store(batt_v_ema);
                if (have_battery_sample) g_battery_last_valid_us.store(static_cast<uint64_t>(esp_timer_get_time()));
                else g_battery_last_valid_us.store(0);

                if (!cfg::kBenchTestNoMotors && best_v > 2.0f) {
                    if (batt_v_ema < cfg::kBatteryLowCutoffVolts) {
                        if (++low_batt_consec == 25) {
                            g_low_batt_latched.store(true, std::memory_order_relaxed);

                            ESP_LOGE(TAG, "LOW BATTERY CUTOFF (%.2fV < %.2fV for 1s)! Motors halted.",
                                     batt_v_ema, cfg::kBatteryLowCutoffVolts);
                        }
                    } else if (batt_v_ema > cfg::kBatteryRecoverVolts) {
                        low_batt_consec = 0;
                        g_low_batt_latched.store(false, std::memory_order_relaxed);
                    }
                }
            } else {
                have_battery_sample = false;
                g_battery_last_valid_us.store(0);
                g_latest_battery_v.store(0);
                g_latest_current_ema_a.store(0);
                current_ema = 0;
                if (expected_reads > 0) g_i2c_error_count.fetch_add(1, std::memory_order_relaxed);
            }

            if (cfg::kEnableMagnetometer && g_boot_mag_ok) {
                float mx = 0.0f, my = 0.0f, mz = 0.0f;
                if (g_mag.readMagUt(mx, my, mz) == ESP_OK && std::isfinite(mx) && std::isfinite(my) && std::isfinite(mz)) {
                    g_latest_mag_x.store(mx - g_calib.mag_offset_ut[0], std::memory_order_relaxed);
                    g_latest_mag_y.store(my - g_calib.mag_offset_ut[1], std::memory_order_relaxed);
                    g_latest_mag_z.store(mz - g_calib.mag_offset_ut[2], std::memory_order_relaxed);
                    g_latest_mag_ts_us.store(static_cast<uint64_t>(esp_timer_get_time()));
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
                    g_latest_us100_temp_ts_us.store(static_cast<uint64_t>(esp_timer_get_time()));
                }
            }
        }
        loop_cnt++;
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

// -------------------- CORE 0: 15 Hz VL53L8CX 8x8 ToF Task on Dedicated SPI3_HOST --------------------
static void tof_task(void* arg) {
    auto* tof_dev     = new VL53L8CX_Configuration{};
    auto* tof_results = new VL53L8CX_ResultsData{};
    bool tof_ready    = false;

    if (cfg::kEnableTofSpi) {
        spi_bus_config_t buscfg = {};
        buscfg.mosi_io_num     = cfg::kPinTofMosi;
        buscfg.miso_io_num     = cfg::kPinTofMiso;
        buscfg.sclk_io_num     = cfg::kPinTofSclk;
        buscfg.quadwp_io_num   = -1;
        buscfg.quadhd_io_num   = -1;
        buscfg.max_transfer_sz = 32768 + 8;

        if (spi_bus_initialize(cfg::kTofSpiHost, &buscfg, SPI_DMA_CH_AUTO) == ESP_OK) {
            spi_device_interface_config_t devcfg = {};
            devcfg.clock_speed_hz = cfg::kTofSpiHz;
            devcfg.mode           = 3;
            devcfg.spics_io_num   = cfg::kPinTofCs;
            devcfg.queue_size     = 1;

            // Match your vl53l8cx_platform.h SPI handle field name (e.g. spi_handle or handle)
            if (spi_bus_add_device(cfg::kTofSpiHost, &devcfg, &tof_dev->platform.spi_handle) == ESP_OK) {
                uint8_t is_alive = 0;
                if (vl53l8cx_is_alive(tof_dev, &is_alive) == VL53L8CX_STATUS_OK && is_alive) {
                    if (vl53l8cx_init(tof_dev) == VL53L8CX_STATUS_OK &&
                        vl53l8cx_set_resolution(tof_dev, VL53L8CX_RESOLUTION_8X8) == VL53L8CX_STATUS_OK &&
                        vl53l8cx_set_ranging_frequency_hz(tof_dev, 15) == VL53L8CX_STATUS_OK &&
                        vl53l8cx_start_ranging(tof_dev) == VL53L8CX_STATUS_OK) {
                        tof_ready     = true;
                        g_boot_tof_ok = true;
                        ESP_LOGI(TAG, "VL53L8CX 8x8 ToF initialized on SPI3_HOST @ 15 Hz");
                    }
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
                    g_latest_tof_ts_us.store(frame_ts_us);
                    for (int i = 0; i < 64; ++i) {
                        s_tof_pkt.dist_mm[i] = static_cast<uint16_t>(std::max<int>(0, tof_results->distance_mm[i]));
                        s_tof_pkt.status[i]  = tof_results->target_status[i];
                    }
                    const uint64_t us_ts = g_latest_us100_ts_us.load();
                    s_tof_pkt.us100_mm = us_ts && frame_ts_us >= us_ts && frame_ts_us - us_ts < 500000 ? g_latest_us100_mm.load() : 0;
                    s_tof_pkt.us100_temp_c = g_latest_us100_temp_c.load(std::memory_order_relaxed);

                    if (uxQueueSpacesAvailable(g_tof_queue) == 0) {
                        TofPayload dummy;
                        xQueueReceive(g_tof_queue, &dummy, 0);
                    }
                    xQueueSend(g_tof_queue, &s_tof_pkt, 0);
                }
            }
        }
        vTaskDelay(pdMS_TO_TICKS(5));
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

        if (g_udp.pollLaptopCommand(cmd)) {
            TimedCommand incoming{cmd, static_cast<uint64_t>(esp_timer_get_time())};
            if (cmd.logging_state == 0) {
                g_stop_requested.store(true);
            } else {
                xQueueOverwrite(g_command_queue, &incoming);
            }
            if (!cfg::kModePinIsLatchingSwitch && (cmd.mode_cmd == 0 || cmd.mode_cmd == 1)) {
                live_mode = (cmd.mode_cmd == 1);
                g_mode_live_mapping.store(live_mode, std::memory_order_relaxed);
            }
            if (cmd.surface_id < 6) {
                g_surface_id.store(cmd.surface_id, std::memory_order_relaxed);
                surf_id = cmd.surface_id;
            }

        }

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
            }
            // Sensor inspection also works while paused or in live mapping mode.
            g_udp.sendTelemetryFrame(MsgType::TOF, surf_id, &s_comms_tof, sizeof(s_comms_tof));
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
            DriveTelemetry d_snap{};
            portENTER_CRITICAL(&g_drive_telem_mux);
            d_snap = g_latest_drive_telem;
            portEXIT_CRITICAL(&g_drive_telem_mux);

            float batt_v  = g_latest_battery_v.load(std::memory_order_relaxed);
            float cur_ema = g_latest_current_ema_a.load(std::memory_order_relaxed);

            s_comms_diag.timestamp_us       = static_cast<uint64_t>(esp_timer_get_time());
            s_comms_diag.mode_live_mapping  = live_mode ? 1 : 0;
            s_comms_diag.run_state          = g_hw_estop_latched.load() ? 0 : run_st;
            s_comms_diag.active_surface_id  = surf_id;
            s_comms_diag.num_wheels         = static_cast<uint8_t>(cfg::kNumDriveWheels);
            s_comms_diag.batt_volts         = batt_v;
            for (size_t i = 0; i < 4; ++i) {
                s_comms_diag.ina_amps[i]    = g_latest_ina_amps[i].load(std::memory_order_relaxed);
                s_comms_diag.pcnt_total[i]  = d_snap.pcnt_total[i];
                s_comms_diag.v_wheel_m_s[i] = d_snap.v_wheel_m_s[i];
                s_comms_diag.pwm_pct[i]     = d_snap.pwm_pct[i];
            }
            s_comms_diag.current_ema_amps   = cur_ema;
            s_comms_diag.power_watts        = batt_v * cur_ema;
            s_comms_diag.v_target_left_m_s  = g_target_left.load();
            s_comms_diag.v_target_right_m_s = g_target_right.load();
            portENTER_CRITICAL(&g_imu_accum_mux);
            s_comms_diag.ax_raw_g           = g_last_avg_ax;
            s_comms_diag.ay_raw_g           = g_last_avg_ay;
            s_comms_diag.az_raw_g           = g_last_avg_az;
            s_comms_diag.gx_rad_s           = g_last_avg_gx;
            s_comms_diag.gy_rad_s           = g_last_avg_gy;
            s_comms_diag.gz_rad_s           = g_last_avg_gz;
            portEXIT_CRITICAL(&g_imu_accum_mux);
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
            s_comms_diag.ina_online_mask    = g_ina_online_mask.load(std::memory_order_relaxed);
            s_comms_diag.imu_fifo_overflows = g_imu.fifoOverflowCount() + g_imu_ring.overflowCount();
            s_comms_diag.i2c_error_count    = g_i2c_error_count.load(std::memory_order_relaxed);
            s_comms_diag.uart_tx_frames     = g_link.txFrames();
            s_comms_diag.uart_crc_drops     = g_link.droppedFrames();
            s_comms_diag.udp_tx_frames      = g_udp.txFrames();
            s_comms_diag.udp_drops          = g_udp.udpDrops();
            s_comms_diag.link_rtt_us        = g_latest_rtt_us.load(std::memory_order_relaxed);
            s_comms_diag.free_sram_bytes    = static_cast<uint32_t>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
            s_comms_diag.free_psram_bytes   = static_cast<uint32_t>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM));

            g_udp.sendCommandChallenge(s_comms_diag.timestamp_us, s_comms_diag.run_state, g_hw_estop_latched.load());
            g_udp.sendTelemetryFrame(MsgType::SYS_DIAG, surf_id, &s_comms_diag, sizeof(s_comms_diag));
            SensorDetailPayload detail{};
            detail.timestamp_us = static_cast<uint64_t>(esp_timer_get_time());
            auto age = [&](uint64_t ts) -> uint32_t {
                if (!ts || ts > detail.timestamp_us) return UINT32_MAX;
                return static_cast<uint32_t>(std::min<uint64_t>((detail.timestamp_us - ts) / 1000, UINT32_MAX));
            };
            detail.enabled_mask = (cfg::kEnableImu ? 1 : 0) |
                (cfg::kEnableMagnetometer ? 2 : 0) | (cfg::kEnableUs100Uart ? 4 : 0) |
                (cfg::kEnableTofSpi ? 8 : 0) | 16;
            detail.age_ms[0] = age(g_latest_imu_sample_us.load());
            detail.age_ms[1] = age(g_latest_mag_ts_us.load());
            detail.age_ms[2] = age(g_latest_us100_ts_us.load());
            detail.age_ms[3] = age(g_latest_us100_temp_ts_us.load());
            detail.valid_mask = (detail.age_ms[0] <= 100 ? 1 : 0) |
                (detail.age_ms[1] <= 500 ? 2 : 0) | (detail.age_ms[2] <= 300 ? 4 : 0) |
                (age(g_latest_tof_ts_us.load()) <= 500 ? 8 : 0) |
                (g_drive_feedback_valid.load() ? 16 : 0) | (detail.age_ms[3] <= 5000 ? 32 : 0);
            detail.ina_online_mask = age(g_latest_ina_poll_us.load()) <= 500 ? g_ina_online_mask.load() : 0;
            for (size_t i = 0; i < 4; ++i) {
                if (i < cfg::kNumDriveWheels && cfg::kEnableInaWheel[i]) detail.ina_enabled_mask |= 1u << i;
                if (detail.ina_online_mask & (1u << i)) {
                    detail.ina_signed_a[i] = g_latest_ina_signed_a[i].load();
                    detail.ina_bus_v[i] = g_latest_ina_bus_v[i].load();
                }
            }
            g_udp.sendTelemetryFrame(MsgType::SENSOR_DETAIL, surf_id, &detail, sizeof(detail));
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
                    .cpu_load       = 255 // unavailable; no runtime CPU measurement
                };
                g_link.sendPacket(MsgType::STATUS, &st, sizeof(st));
            }

            ESP_LOGI(TAG, "[%uWD | %s | %s] US100=%u mm | RMS=%.3fg | I_tot=%.2fA | Batt=%.2fV | IMU_OVF=%lu",
                     static_cast<unsigned>(cfg::kNumDriveWheels),
                     live_mode ? "MODE2:LUCKFOX" : "MODE1:UDP",
                     kSurfaceNames[surf_id % 6],
                     g_latest_us100_mm.load(),
                     g_latest_accel_rms.load(),
                     g_latest_current_ema_a.load(),
                     g_latest_battery_v.load(),
                     static_cast<unsigned long>(g_imu.fifoOverflowCount() + g_imu_ring.overflowCount()));
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
}

extern "C" void app_main(void) {
    esp_err_t nvs_ret = nvs_flash_init();
    if (nvs_ret == ESP_ERR_NVS_NO_FREE_PAGES || nvs_ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs_ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs_ret);

    StorageManager::init();
    StorageManager::loadCalibration(g_calib);

    gpio_config_t btn_cfg = {};
    btn_cfg.mode         = GPIO_MODE_INPUT;
    btn_cfg.pin_bit_mask = (1ULL << cfg::kPinModeSwitch) | (1ULL << cfg::kPinEstopButton);
    btn_cfg.pull_up_en   = GPIO_PULLUP_ENABLE;
    btn_cfg.pull_down_en = GPIO_PULLDOWN_DISABLE;
    ESP_ERROR_CHECK(gpio_config(&btn_cfg));

    if constexpr (cfg::kPinStatusLed != GPIO_NUM_NC) {
        gpio_config_t led_cfg = {};
        led_cfg.mode         = GPIO_MODE_OUTPUT;
        led_cfg.pin_bit_mask = (1ULL << cfg::kPinStatusLed);
        ESP_ERROR_CHECK(gpio_config(&led_cfg));
    }

    g_window_queue  = xQueueCreate(4, sizeof(WindowPayload));
    g_imu_raw_queue = xQueueCreate(8, sizeof(ImuRawBatchPayload));
    g_pose_queue    = xQueueCreate(8, sizeof(PosePayload));
    g_tof_queue     = xQueueCreate(4, sizeof(TofPayload));
    g_command_queue = xQueueCreate(1, sizeof(TimedCommand));
    ESP_ERROR_CHECK((g_window_queue && g_imu_raw_queue && g_pose_queue && g_tof_queue && g_command_queue) ? ESP_OK : ESP_ERR_NO_MEM);

    // Initialize Secondary I2C_NUM_1 Bus (GPIO 11/12 @ 400 kHz) for 2x/4x R002 INA226 & MMC5983MA
    bool any_i2c1_sensor = cfg::kEnableMagnetometer;
    for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) any_i2c1_sensor |= cfg::kEnableInaWheel[i];

    if (any_i2c1_sensor) {
        i2c_master_bus_config_t bus_cfg = {};
        bus_cfg.i2c_port          = cfg::kSensorsI2cPort;
        bus_cfg.sda_io_num        = cfg::kPinSensorsSda;
        bus_cfg.scl_io_num        = cfg::kPinSensorsScl;
        bus_cfg.clk_source        = I2C_CLK_SRC_DEFAULT;
        bus_cfg.glitch_ignore_cnt = 7;
        bus_cfg.flags.enable_internal_pullup = true;
        ESP_ERROR_CHECK(i2c_new_master_bus(&bus_cfg, &g_i2c_sensors_bus));

        uint8_t mask = 0;
        for (size_t i = 0; i < cfg::kNumDriveWheels; ++i) {
            if (cfg::kEnableInaWheel[i]) {
                if (g_ina[i].init(g_i2c_sensors_bus, cfg::kIna226Addrs[i], cfg::kSensorsI2cHz,
                                  cfg::kIna226ShuntOhms, cfg::kIna226MaxAmp) == ESP_OK) {
                    mask |= static_cast<uint8_t>(1U << i);
                }
            }
        }
        g_ina_online_mask.store(mask, std::memory_order_relaxed);

        if (cfg::kEnableMagnetometer) {
            g_boot_mag_ok = (g_mag.init(g_i2c_sensors_bus, cfg::kSensorsI2cHz) == ESP_OK);
        }
    }

    if (cfg::kEnableUs100Uart) {
        if (g_us100.init(cfg::kUs100UartPort, cfg::kPinUs100Tx, cfg::kPinUs100Rx, cfg::kUs100BaudRate) == ESP_OK) {
            uint16_t test_mm = 0;
            g_boot_us100_ok = (g_us100.readDistanceMm(test_mm, 60) == ESP_OK);
        }
    }

    ESP_ERROR_CHECK(g_drive.init(g_calib.wheel_diameter_m));
    g_pose_est.setTrackWidth(g_calib.track_width_m);
    g_link.init();
    g_udp.initSoftAp();

    TaskHandle_t imu_task_handle = nullptr;
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(imu_task, "imu_task", 4096, nullptr, 24, &imu_task_handle, 1) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    if (cfg::kEnableImu) {
        g_boot_imu_ok = (g_imu.initDedicatedI2c(cfg::kImuI2cPort, cfg::kPinImuSda, cfg::kPinImuScl,
                                                cfg::kImuI2cAddr, cfg::kImuI2cHz,
                                                cfg::kPinImuInt1, imu_task_handle) == ESP_OK);
    }

    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(control_and_pose_task,    "ctrl_pose", 4096,  nullptr, 20, nullptr, 1) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(dsp_task,                 "dsp_task",  8192,  nullptr, 18, nullptr, 1) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(tof_task,                 "tof_task",  10240, nullptr, 10, nullptr, 0) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(i2c_housekeeping_task,    "i2c_hk",    4096,  nullptr,  8, nullptr, 0) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(us100_task,               "us100_tsk", 4096,  nullptr,  7, nullptr, 0) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(comms_and_telemetry_task, "comms_udp", 8192,  nullptr,  5, nullptr, 0) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);

    esp_timer_create_args_t btn_timer_args = {};
    btn_timer_args.callback = &button_and_led_timer_cb;
    btn_timer_args.name     = "btn_led_200hz";
    esp_timer_handle_t btn_timer = nullptr;
    ESP_ERROR_CHECK(esp_timer_create(&btn_timer_args, &btn_timer));
    ESP_ERROR_CHECK(esp_timer_start_periodic(btn_timer, 5000));

    vTaskDelay(pdMS_TO_TICKS(500));
    const char* ina_lbl[4] = {"INA226 FL/L (0x40)", "INA226 FR/R (0x41)", "INA226 RL   (0x44)", "INA226 RR   (0x45)"};
    ESP_LOGI(TAG, "================ BOOT SENSOR SELF-TEST (%uWD ZK-BM1) ================",
             static_cast<unsigned>(cfg::kNumDriveWheels));
    ESP_LOGI(TAG, "  ICM-42688-P (I2C0 1MHz 0x68): %s", g_boot_imu_ok   ? "OK" : "FAIL");
    ESP_LOGI(TAG, "  VL53L8CX 8x8 ToF (SPI3 3MHz): %s", g_boot_tof_ok   ? "OK" : "FAIL");
    for (size_t i = 0; i < 4; ++i) {
        const char* st = (i >= cfg::kNumDriveWheels || !cfg::kEnableInaWheel[i])
                         ? "SKIPPED"
                         : (g_ina[i].isOnline() ? "OK" : "FAIL");
        ESP_LOGI(TAG, "  %-28s: %s", ina_lbl[i], st);
    }
    ESP_LOGI(TAG, "  MMC5983MA Mag(I2C1 0x30)    : %s", cfg::kEnableMagnetometer ? (g_boot_mag_ok ? "OK" : "FAIL") : "SKIPPED");
    ESP_LOGI(TAG, "  US-100 Ultrasonic (UART2)   : %s", g_boot_us100_ok ? "OK" : "FAIL");
    ESP_LOGI(TAG, "=====================================================================");
}