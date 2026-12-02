#pragma once
#include <cstdint>
#include <cmath>
#include <deque>
#include <vector>
#include <string>
#include <mutex>
#include "protocol_defs.hpp"

namespace neuma {

inline constexpr uint8_t kFlagVisitedTof   = (1 << 0);
inline constexpr uint8_t kFlagVisitedWheel = (1 << 1);
inline constexpr uint8_t kFlagObstacle     = (1 << 2);
inline constexpr uint8_t kFlagLowConf      = (1 << 3);
inline constexpr uint8_t kFlagUs100Hit     = (1 << 4);

struct GridCell {
    float   height_m{NAN};
    float   variance_m2{1.0f};
    float   roughness_g{0.0f};
    float   log_odds[5]{0, 0, 0, 0, 0};
    uint8_t dominant_class{5}; // 0..4 = Surface Class, 5 = UNKNOWN (ToF-only)
    uint8_t confidence_pct{0};
    uint8_t flags{0};
};

struct MapperConfig {
    float tof_mount_x_m     = 0.085f;
    float tof_mount_y_m     = 0.000f;
    float tof_mount_z_m     = 0.140f;
    float tof_tilt_down_deg = 35.0f;
    float tof_max_range_m   = 2.20f;
    float flat_floor_var_m2 = 0.0004f; // r0 = (2 cm)^2 from flat-floor test
    float track_width_m     = 0.1720f;
    float step_thresh_m     = 0.025f;
    float min_class_conf    = 0.55f;
};

class TerrainMapper {
public:
    static constexpr int   kGridDim   = 400;   // 400 x 400 cells at 5 cm = 20m x 20m (10m radius)
    static constexpr float kCellSizeM = 0.05f; // 5 cm x 5 cm
    static constexpr int   kOriginIdx = kGridDim / 2;

    explicit TerrainMapper(const MapperConfig& cfg = MapperConfig{});

    void ingestPose(const PosePayload& pose);
    void ingestClassification(const ClassificationEvent& ev);
    void ingestTofAndUltrasonic(const TofPayload& tof);

    void applyReturnToStartCorrection(float target_end_x = 0.0f,
                                      float target_end_y = 0.0f,
                                      float target_end_z = 0.0f);

    bool exportPlyAndCsv(const std::string& base_path, bool use_corrected = false);

    // Drains up to `max_count` modified 5cm cells for live WebSocket dashboard streaming
    std::vector<CellDelta> popDirtyCells(size_t max_count = 64);

    uint32_t mappedCellCount() const noexcept { return mapped_cell_count_; }
    uint32_t wheelCrossedCount() const noexcept { return wheel_crossed_count_; }
    float    zDriftOffsetM() const noexcept { return z_drift_offset_m_; }

private:
    bool interpolatePose(uint64_t timestamp_us, PosePayload& out_pose) const;
    void fuseTofIntoGrid(const TofPayload& tof, const PosePayload& pose,
                         std::vector<GridCell>& grid, bool record_dirty);
    void fuseWheelLayer(const PosePayload& pose, const ClassificationEvent& cls,
                        std::vector<GridCell>& grid, bool record_dirty);
    void detectStepsAndObstacles(std::vector<GridCell>& grid) const;
    void pushDirtyCell(int gx, int gy, const GridCell& c);

    static bool worldToGrid(float wx, float wy, int& gx, int& gy) noexcept {
        gx = static_cast<int>(std::floor(wx / kCellSizeM)) + kOriginIdx;
        gy = static_cast<int>(std::floor(wy / kCellSizeM)) + kOriginIdx;
        return (gx >= 0 && gx < kGridDim && gy >= 0 && gy < kGridDim);
    }

    MapperConfig cfg_;
    float ray_unit_sensor_[64][3]{};
    float z_drift_offset_m_{0.0f};
    uint32_t mapped_cell_count_{0};
    uint32_t wheel_crossed_count_{0};

    mutable std::mutex mutex_;
    std::deque<PosePayload> pose_ring_;
    std::deque<CellDelta>   dirty_cells_;
    ClassificationEvent     latest_class_{};
    bool has_class_{false};

    std::vector<PosePayload>         all_poses_;
    std::vector<TofPayload>          all_tofs_;
    std::vector<ClassificationEvent> all_classes_;

    std::vector<GridCell> raw_grid_;
    std::vector<GridCell> corrected_grid_;
};

} // namespace neuma