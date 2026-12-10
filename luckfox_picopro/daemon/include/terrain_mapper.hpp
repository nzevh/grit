#pragma once
#include <cstdint>
#include <cmath>
#include <deque>
#include <vector>
#include <string>
#include <mutex>
#include "protocol_defs.hpp"
#include "disk_tile_grid.hpp"
#include "mission_journal.hpp"
#include "experimental_loop_closure.hpp"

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

// Geometry defaults calibrated for 4W2D MG310 trolley with 48 mm tires
// (Verify tof_mount_x/z and track_width_m with a ruler on your assembled chassis)
struct MapperConfig {
    float tof_mount_x_m     = 0.080f;  // Horizontal offset from chassis center to VL53L8CX lens (m)
    float tof_mount_y_m     = 0.000f;
    float tof_mount_z_m     = 0.115f;  // Vertical height from floor to VL53L8CX lens on 48 mm tires (m)
    float tof_tilt_down_deg = 35.0f;
    float tof_max_range_m   = 2.20f;
    float flat_floor_var_m2 = 0.0004f; // r0 = (2 cm)^2 from flat-floor test
    float track_width_m     = 0.1450f; // Match ESP32-S3 cfg::kTrackWidthM (center-to-center of 48 mm tires)
    float step_thresh_m     = 0.025f;
    float min_class_conf    = 0.55f;
    bool experimental_loop_closure = false;
};

class TerrainMapper {
public:
    static constexpr int   kGridDim   = 400;   // 400 x 400 cells at 5 cm = 20m x 20m (10m radius)
    static constexpr float kCellSizeM = 0.05f; // 5 cm x 5 cm
    static constexpr int   kOriginIdx = kGridDim / 2;

    explicit TerrainMapper(const MapperConfig& cfg = MapperConfig{}, const std::string& storage_root = "/tmp");

    void ingestPose(const PosePayload& pose);
    void ingestClassification(const ClassificationEvent& ev);
    void ingestTofAndUltrasonic(const TofPayload& tof);

    void applyReturnToStartCorrection(float target_end_x = 0.0f,
                                      float target_end_y = 0.0f,
                                      float target_end_z = 0.0f);

    void flushMission() { std::lock_guard<std::mutex> lock(mutex_); raw_grid_.flush(); all_poses_.flush(); all_tofs_.flush(); all_classes_.flush(); }
    bool exportPlyAndCsv(const std::string& base_path, bool use_corrected = false);

    // Drains up to `max_count` modified 5cm cells for live WebSocket dashboard streaming
    std::vector<CellDelta> popDirtyCells(size_t max_count = 64);

    uint32_t mappedCellCount() const { std::lock_guard<std::mutex> lock(mutex_); return mapped_cell_count_; }
    uint32_t wheelCrossedCount() const { std::lock_guard<std::mutex> lock(mutex_); return wheel_crossed_count_; }
    uint64_t dirtyDrops() const { std::lock_guard<std::mutex> lock(mutex_); return dirty_drops_; }
    std::string missionPath() const { return mission_dir_.string(); }
    size_t tileCount() const { std::lock_guard<std::mutex> lock(mutex_); return raw_grid_.tiles(); }
    float zDriftOffsetM() const { std::lock_guard<std::mutex> lock(mutex_); return z_drift_offset_m_; }

private:
    bool interpolatePose(uint64_t timestamp_us, PosePayload& out_pose) const;
    void fuseTofIntoGrid(const TofPayload& tof, const PosePayload& pose,
                         DiskTileGrid<GridCell>& grid, bool record_dirty);
    void fuseWheelLayer(const PosePayload& pose, const ClassificationEvent& cls,
                        DiskTileGrid<GridCell>& grid, bool record_dirty);
    bool isObstacle(DiskTileGrid<GridCell>& grid, int x, int y, const GridCell& cell) const;
    void pushDirtyCell(int gx, int gy, const GridCell& c);

    static bool worldToGrid(float wx, float wy, int& gx, int& gy) noexcept {
        // Signed cell coordinates use the legacy +200 origin offset. Keep
        // generous numeric limits to guard malformed poses and int overflow.
        if (!std::isfinite(wx) || !std::isfinite(wy) || std::fabs(wx) > 100000.0f || std::fabs(wy) > 100000.0f)
            return false;
        gx = static_cast<int>(std::floor(wx / kCellSizeM)) + kOriginIdx;
        gy = static_cast<int>(std::floor(wy / kCellSizeM)) + kOriginIdx;
        return true;
    }

    MapperConfig cfg_;
    float ray_unit_sensor_[64][3]{};
    float z_drift_offset_m_{0.0f};
    uint32_t mapped_cell_count_{0};
    uint32_t wheel_crossed_count_{0};

    mutable std::mutex mutex_;
    std::deque<PosePayload> pose_ring_;
    std::deque<CellDelta>   dirty_cells_;
    uint64_t dirty_drops_{0};
    ClassificationEvent     latest_class_{};
    bool has_class_{false};

    std::filesystem::path mission_dir_;
    DiskTileGrid<GridCell> raw_grid_;
    DiskTileGrid<GridCell> corrected_grid_;
    MissionJournal<PosePayload> all_poses_;
    MissionJournal<TofPayload> all_tofs_;
    MissionJournal<ClassificationEvent> all_classes_;
    bool corrected_ready_{false};
    ExperimentalLoopClosure loop_detector_;

};

} // namespace neuma