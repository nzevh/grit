#pragma once
#include <cstdio>
#include "esp_spiffs.h"
#include "esp_log.h"

namespace robot {

struct CalibrationData {
    float gyro_bias_rad_s[3]{0.0f, 0.0f, 0.0f};
    float mag_offset_ut[3]{0.0f, 0.0f, 0.0f};
    float wheel_diameter_m{0.0650f};
    float track_width_m{0.1720f};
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
        FILE* f = fopen("/spiffs/calib.bin", "wb");
        if (!f) return false;
        size_t written = fwrite(&data, sizeof(CalibrationData), 1, f);
        fclose(f);
        return written == 1;
    }

    static bool loadCalibration(CalibrationData& data) {
        FILE* f = fopen("/spiffs/calib.bin", "rb");
        if (!f) return false;
        size_t read = fread(&data, sizeof(CalibrationData), 1, f);
        fclose(f);
        return read == 1;
    }
};

} // namespace robot