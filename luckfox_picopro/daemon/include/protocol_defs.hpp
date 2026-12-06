#pragma once
#include <cstdint>
#include <cstddef>

namespace neuma {

enum class MsgType : uint8_t {
    WINDOW   = 0x01,
    POSE     = 0x02,
    TOF      = 0x03,
    CLASS    = 0x04,
    STATUS   = 0x05,
    SYS_DIAG = 0x06,
    IMU_RAW  = 0x07 // Mode 1 Wi-Fi UDP only (kept in enum for protocol parity)
};

#pragma pack(push, 1)
struct WindowPayload {
    uint64_t timestamp_us;
    int8_t   data[6][256]; // [0]=ax_hp, [1]=ay_hp, [2]=az_hp, [3]=speed, [4]=current_ema, [5]=abs_omega_z
};

struct PosePayload {
    uint64_t timestamp_us;
    float x, y, z;
    float yaw, pitch, roll;
    float speed;
    float slip_score;
};

struct TofPayload {
    uint64_t timestamp_us;
    uint16_t dist_mm[64];
    uint8_t  status[64];
    uint16_t us100_mm;
    int8_t   us100_temp_c;
};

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

// Unified 2WD / 4WD hardware diagnostics payload (must match esp32s3/main/luckfox_link.hpp)
struct SysDiagPayload {
    uint64_t timestamp_us;
    uint8_t  mode_live_mapping;
    uint8_t  run_state;
    uint8_t  active_surface_id;
    uint8_t  num_wheels;          // 2 (2WD + front casters) or 4 (4WD)
    float    batt_volts;
    float    ina_amps[4];         // [0]=FL/L (0x40), [1]=FR/R (0x41), [2]=RL (0x44), [3]=RR (0x45)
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

// Compile-time wire-format parity guards
static_assert(sizeof(WindowPayload)  == 1544, "WindowPayload wire size mismatch (6x256 + 8B ts)");
static_assert(sizeof(PosePayload)    == 40,   "PosePayload wire size mismatch");
static_assert(sizeof(TofPayload)     == 203,  "TofPayload wire size mismatch");
static_assert(sizeof(ClassPayload)   == 13,   "ClassPayload wire size mismatch");
static_assert(sizeof(StatusPayload)  == 17,   "StatusPayload wire size mismatch");
static_assert(sizeof(SysDiagPayload) == 196,  "SysDiagPayload wire size mismatch");

struct ClassificationEvent {
    uint64_t timestamp_us{0};
    uint8_t  class_id{0};
    float    confidence{0.0f};
    float    probs[5]{0.2f, 0.2f, 0.2f, 0.2f, 0.2f};
    float    vibration_rms_g{0.0f};
    float    infer_time_ms{0.0f};
};

// Modified 5cm x 5cm grid cell for live WebSocket dashboard streaming
struct CellDelta {
    uint16_t gx;
    uint16_t gy;
    float    height_m;
    float    variance_m2;
    float    roughness_g;
    uint8_t  dominant_class;
    uint8_t  confidence_pct;
    uint8_t  flags;
};

} // namespace neuma