#pragma once
#include <cstdio>
#include <cstdint>
#include "esp_spiffs.h"
#include "esp_log.h"
#include "robot_config.hpp"
#include <cmath>

namespace robot {

inline constexpr uint32_t kCalibSchemaMagic = 0x4E455502UL; // Bumped for 48mm MG310 4W2D

struct CalibrationData {
    uint32_t magic{kCalibSchemaMagic};
    float    gyro_bias_rad_s[3]{0.0f, 0.0f, 0.0f};
    float    mag_offset_ut[3]{0.0f, 0.0f, 0.0f};
    float    wheel_diameter_m{cfg::kWheelDiameterM}; // 48 mm MG310 tires
    float    track_width_m{cfg::kTrackWidthM};    // 4W2D trolley track width
};

class StorageManager {
public:
    static esp_err_t init() {
        esp_vfs_spiffs_conf_t conf = {};
        conf.base_path              = "/spiffs";
        conf.partition_label        = "storage";
        conf.max_files              = 4;
        conf.format_if_mount_failed = true;
        return esp_vfs_spiffs_register(&conf);
    }

    static bool saveCalibration(const CalibrationData& data) {
        CalibrationData out = data;
        out.magic = kCalibSchemaMagic;
        FILE* f = fopen("/spiffs/calib.bin", "wb");
        if (!f) return false;
        size_t written = fwrite(&out, sizeof(CalibrationData), 1, f);
        fclose(f);
        return written == 1;
    }

    static bool loadCalibration(CalibrationData& data) {
        FILE* f = fopen("/spiffs/calib.bin", "rb");
        if (!f) return false;
        CalibrationData tmp{};
        size_t read = fread(&tmp, sizeof(CalibrationData), 1, f);
        fclose(f);
        if (read != 1 || tmp.magic != kCalibSchemaMagic) {
            return false; // Reject stale 65 mm calibration blob; use fresh 48 mm defaults
        }
        for (float v : tmp.gyro_bias_rad_s) if (!std::isfinite(v)) return false;
        for (float v : tmp.mag_offset_ut) if (!std::isfinite(v)) return false;
        // Source configuration is authoritative after rebuilding/reflashing.
        tmp.wheel_diameter_m = cfg::kWheelDiameterM;
        tmp.track_width_m = cfg::kTrackWidthM;
        data = tmp;
        return true;
    }
};

} // namespace robot