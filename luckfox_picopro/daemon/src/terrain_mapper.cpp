#include "terrain_mapper.hpp"
#include <fstream>
#include <iomanip>
#include <algorithm>
#include <iostream>
#include <cstdio>

namespace neuma {

static constexpr uint8_t kSurfaceColors[6][3] = {
    {226, 232, 240}, // 0: TILE
    {100, 116, 139}, // 1: ASPHALT
    {245, 158,  11}, // 2: GRAVEL / SAND
    { 16, 185, 129}, // 3: GRASS
    {167, 139, 250}, // 4: LIFTED
    {140, 150, 145}  // 5: UNKNOWN (ToF-only)
};

static inline float lerpAngleRad(float a0, float a1, float alpha) noexcept {
    const float diff = std::atan2(std::sin(a1 - a0), std::cos(a1 - a0));
    return a0 + alpha * diff;
}

TerrainMapper::TerrainMapper(const MapperConfig& cfg)
    : cfg_(cfg),
      raw_grid_(kGridDim * kGridDim),
      corrected_grid_(kGridDim * kGridDim) {
    constexpr float kFovRad = 45.0f * (3.14159265358979323846f / 180.0f);
    constexpr float kStep   = kFovRad / 8.0f;
    const float tilt_rad    = cfg_.tof_tilt_down_deg * (3.14159265358979323846f / 180.0f);
    const float ct = std::cos(tilt_rad);
    const float st = std::sin(tilt_rad);

    for (int row = 0; row < 8; ++row) {
        float v_ang = (3.5f - row) * kStep;
        for (int col = 0; col < 8; ++col) {
            float h_ang = (3.5f - col) * kStep;
            float ux = 1.0f, uy = std::tan(h_ang), uz = std::tan(v_ang);
            float norm = std::sqrt(ux * ux + uy * uy + uz * uz);
            ux /= norm; uy /= norm; uz /= norm;

            int idx = row * 8 + col;
            ray_unit_sensor_[idx][0] =  ct * ux + st * uz;
            ray_unit_sensor_[idx][1] =  uy;
            ray_unit_sensor_[idx][2] = -st * ux + ct * uz;
        }
    }
}

void TerrainMapper::pushDirtyCell(int gx, int gy, const GridCell& c) {
    CellDelta delta{
        .gx             = static_cast<uint16_t>(gx),
        .gy             = static_cast<uint16_t>(gy),
        .height_m       = c.height_m,
        .variance_m2    = c.variance_m2,
        .roughness_g    = c.roughness_g,
        .dominant_class = c.dominant_class,
        .confidence_pct = c.confidence_pct,
        .flags          = c.flags
    };
    for (auto& pending : dirty_cells_) {
        if (pending.gx == gx && pending.gy == gy) {
            pending = delta;
            return;
        }
    }
    if (dirty_cells_.size() >= 512) {
        dirty_cells_.pop_front();
        ++dirty_drops_;
    }
    dirty_cells_.push_back(delta);
}

std::vector<CellDelta> TerrainMapper::popDirtyCells(size_t max_count) {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CellDelta> out;
    size_t n = std::min(max_count, dirty_cells_.size());
    out.reserve(n);
    for (size_t i = 0; i < n; ++i) {
        out.push_back(dirty_cells_.front());
        dirty_cells_.pop_front();
    }
    return out;
}

void TerrainMapper::ingestPose(const PosePayload& pose) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!std::isfinite(pose.x) || !std::isfinite(pose.y) || !std::isfinite(pose.z) ||
        !std::isfinite(pose.yaw) || !std::isfinite(pose.pitch) || !std::isfinite(pose.roll) ||
        !std::isfinite(pose.speed) || !std::isfinite(pose.slip_score)) return;
    if (!pose_ring_.empty() && pose.timestamp_us <= pose_ring_.back().timestamp_us) return;
    PosePayload p = pose;
    p.z += z_drift_offset_m_;

    pose_ring_.push_back(p);
    if (pose_ring_.size() > 500) {
        pose_ring_.pop_front();
    }
    all_poses_.push_back(p);

    // Geometry is updated per pose, classification evidence once per window.
    ClassificationEvent no_class{};
    fuseWheelLayer(p, no_class, raw_grid_, true);
}

void TerrainMapper::ingestClassification(const ClassificationEvent& ev) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (ev.class_id >= 5 || !std::isfinite(ev.confidence) || ev.confidence < 0 || ev.confidence > 1 ||
        !std::isfinite(ev.vibration_rms_g) ||
        (has_class_ && ev.timestamp_us <= latest_class_.timestamp_us)) return;
    for (float prob : ev.probs) if (!std::isfinite(prob) || prob < 0 || prob > 1) return;
    latest_class_ = ev;
    has_class_ = true;
    all_classes_.push_back(ev);
    PosePayload pose{};
    if (interpolatePose(ev.timestamp_us, pose)) fuseWheelLayer(pose, ev, raw_grid_, true);
}

void TerrainMapper::ingestTofAndUltrasonic(const TofPayload& tof) {
    std::lock_guard<std::mutex> lock(mutex_);
    all_tofs_.push_back(tof);

    PosePayload interp_pose{};
    if (!interpolatePose(tof.timestamp_us, interp_pose)) {
        return;
    }
    fuseTofIntoGrid(tof, interp_pose, raw_grid_, true);
}

bool TerrainMapper::interpolatePose(uint64_t timestamp_us, PosePayload& out_pose) const {
    if (pose_ring_.empty()) return false;
    if (timestamp_us <= pose_ring_.front().timestamp_us) {
        if (pose_ring_.front().timestamp_us - timestamp_us > 50000) return false;
        out_pose = pose_ring_.front();
        return true;
    }
    if (timestamp_us >= pose_ring_.back().timestamp_us) {
        if (timestamp_us - pose_ring_.back().timestamp_us > 50000) return false;
        out_pose = pose_ring_.back();
        return true;
    }

    // The pose history is timestamp-ordered; binary search also scales to
    // the longer history used when rebuilding a corrected map.
    const auto upper = std::lower_bound(pose_ring_.begin(), pose_ring_.end(), timestamp_us,
        [](const PosePayload& p, uint64_t t) { return p.timestamp_us < t; });
    if (upper == pose_ring_.end()) return false;
    if (upper->timestamp_us == timestamp_us) {
        out_pose = *upper;
        return true;
    }
    const auto& p1 = *upper;
    const auto& p0 = *(upper - 1);
    // Reject missing pose intervals rather than inventing a trajectory.
    const auto gap_us = p1.timestamp_us - p0.timestamp_us;
    if (!gap_us || gap_us > 100000) return false;
    const float alpha = static_cast<float>(static_cast<double>(timestamp_us - p0.timestamp_us) / gap_us);
    out_pose.timestamp_us = timestamp_us;
    out_pose.x          = p0.x          + alpha * (p1.x - p0.x);
    out_pose.y          = p0.y          + alpha * (p1.y - p0.y);
    out_pose.z          = p0.z          + alpha * (p1.z - p0.z);
    out_pose.yaw        = lerpAngleRad(p0.yaw, p1.yaw, alpha);
    out_pose.pitch      = p0.pitch      + alpha * (p1.pitch - p0.pitch);
    out_pose.roll       = p0.roll       + alpha * (p1.roll - p0.roll);
    out_pose.speed      = p0.speed      + alpha * (p1.speed - p0.speed);
    out_pose.slip_score = p0.slip_score + alpha * (p1.slip_score - p0.slip_score);
    return true;
}

void TerrainMapper::fuseTofIntoGrid(const TofPayload& tof, const PosePayload& pose,
                                    std::vector<GridCell>& grid, bool record_dirty) {
    const float cy = std::cos(pose.yaw),   sy = std::sin(pose.yaw);
    const float cp = std::cos(pose.pitch), sp = std::sin(pose.pitch);
    const float cr = std::cos(pose.roll),  sr = std::sin(pose.roll);

    const float R[3][3] = {
        {cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr},
        {sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr},
        {   -sp,                cp * sr,                cp * cr}
    };

    const float slip_factor = 1.0f + 4.0f * pose.slip_score;

    for (int i = 0; i < 64; ++i) {
        const uint8_t st = tof.status[i];
        if (st != 5 && st != 9) continue;

        const float d_m = static_cast<float>(tof.dist_mm[i]) * 0.001f;
        if (d_m < 0.05f || d_m > cfg_.tof_max_range_m) continue;

        const float bx = cfg_.tof_mount_x_m + d_m * ray_unit_sensor_[i][0];
        const float by = cfg_.tof_mount_y_m + d_m * ray_unit_sensor_[i][1];
        const float bz = cfg_.tof_mount_z_m + d_m * ray_unit_sensor_[i][2];

        if (bz > 0.35f) continue; // Overhang exclusion

        const float wx = pose.x + (R[0][0] * bx + R[0][1] * by + R[0][2] * bz);
        const float wy = pose.y + (R[1][0] * bx + R[1][1] * by + R[1][2] * bz);
        const float wz = pose.z + (R[2][0] * bx + R[2][1] * by + R[2][2] * bz);

        int gx = 0, gy = 0;
        if (!worldToGrid(wx, wy, gx, gy)) continue;

        GridCell& cell = grid[gy * kGridDim + gx];
        const float r = cfg_.flat_floor_var_m2 * (1.0f + 0.5f * d_m * d_m) * slip_factor * (st == 9 ? 2.0f : 1.0f);

        if (std::isnan(cell.height_m)) {
            cell.height_m    = wz;
            cell.variance_m2 = r;
            if (record_dirty) mapped_cell_count_++;
        } else {
            const float K = cell.variance_m2 / (cell.variance_m2 + r);
            cell.height_m    = cell.height_m + K * (wz - cell.height_m);
            cell.variance_m2 = (1.0f - K) * cell.variance_m2;
        }
        cell.flags |= kFlagVisitedTof;
        if (pose.slip_score > 0.45f) cell.flags |= kFlagLowConf;
        if (record_dirty) pushDirtyCell(gx, gy, cell);
    }

    // US-100 Ultrasonic Backup for Glass / Matte-Black Obstacles (< 45 cm)
    if (tof.us100_mm >= 25 && tof.us100_mm <= 450) {
        const float d_us = static_cast<float>(tof.us100_mm) * 0.001f + cfg_.tof_mount_x_m;
        for (int a = -2; a <= 2; ++a) {
            float ang = pose.yaw + a * 0.06f;
            float ox = pose.x + d_us * std::cos(ang);
            float oy = pose.y + d_us * std::sin(ang);
            int gx = 0, gy = 0;
            if (worldToGrid(ox, oy, gx, gy)) {
                GridCell& c = grid[gy * kGridDim + gx];
                if (std::isnan(c.height_m)) {
                    c.height_m = pose.z + cfg_.step_thresh_m * 1.5f;
                    if (record_dirty) mapped_cell_count_++;
                }
                c.flags |= (kFlagUs100Hit | kFlagObstacle);
                if (record_dirty) pushDirtyCell(gx, gy, c);
            }
        }
    }
}

void TerrainMapper::fuseWheelLayer(const PosePayload& pose, const ClassificationEvent& cls,
                                   std::vector<GridCell>& grid, bool record_dirty) {
    const float half_b = 0.5f * cfg_.track_width_m;
    const float dx_lat = -std::sin(pose.yaw) * half_b;
    const float dy_lat =  std::cos(pose.yaw) * half_b;

    const float wheels[2][2] = {
        {pose.x + dx_lat, pose.y + dy_lat},
        {pose.x - dx_lat, pose.y - dy_lat}
    };

    for (int w = 0; w < 2; ++w) {
        int gx = 0, gy = 0;
        if (!worldToGrid(wheels[w][0], wheels[w][1], gx, gy)) continue;

        GridCell& cell = grid[gy * kGridDim + gx];
        if (!(cell.flags & kFlagVisitedWheel) && record_dirty) {
            wheel_crossed_count_++;
        }
        cell.flags |= kFlagVisitedWheel;

        if ((cell.flags & kFlagVisitedTof) && !std::isnan(cell.height_m) && cell.variance_m2 < 0.005f) {
            float z_err = cell.height_m - pose.z;
            if (record_dirty && cls.confidence == 0) z_drift_offset_m_ += 0.02f * z_err;
        } else if (std::isnan(cell.height_m)) {
            cell.height_m    = pose.z;
            cell.variance_m2 = 0.0025f;
            if (record_dirty) mapped_cell_count_++;
        }

        if (cls.confidence > 0 && cell.roughness_g == 0.0f) {
            cell.roughness_g = cls.vibration_rms_g;
        } else if (cls.confidence > 0) {
            cell.roughness_g = 0.3f * cls.vibration_rms_g + 0.7f * cell.roughness_g;
        }

        if (cls.confidence >= cfg_.min_class_conf) {
            uint8_t best_c = 0;
            float max_lo = -1e9f;
            for (int c = 0; c < 5; ++c) {
                float p = std::clamp(cls.probs[c], 0.02f, 0.98f);
                float delta_lo = std::log(p / (1.0f - p)) - std::log(0.20f / 0.80f);
                cell.log_odds[c] = std::clamp(cell.log_odds[c] + delta_lo, -10.0f, 10.0f);
                if (cell.log_odds[c] > max_lo) {
                    max_lo = cell.log_odds[c];
                    best_c = static_cast<uint8_t>(c);
                }
            }
            cell.dominant_class = best_c;
            float prob = 1.0f / (1.0f + std::exp(-max_lo));
            cell.confidence_pct = static_cast<uint8_t>(std::clamp(prob * 100.0f, 0.0f, 100.0f));
        }
        if (record_dirty) pushDirtyCell(gx, gy, cell);
    }
}

void TerrainMapper::detectStepsAndObstacles(std::vector<GridCell>& grid) const {
    constexpr int dx[8] = {-1, 0, 1, -1, 1, -1, 0, 1};
    constexpr int dy[8] = {-1, -1, -1, 0, 0, 1, 1, 1};

    for (int y = 1; y < kGridDim - 1; ++y) {
        for (int x = 1; x < kGridDim - 1; ++x) {
            GridCell& c = grid[y * kGridDim + x];
            if (std::isnan(c.height_m)) continue;
            if (!(c.flags & kFlagUs100Hit)) c.flags &= ~kFlagObstacle;

            for (int k = 0; k < 8; ++k) {
                const GridCell& nb = grid[(y + dy[k]) * kGridDim + (x + dx[k])];
                if (!std::isnan(nb.height_m) &&
                    std::fabs(c.height_m - nb.height_m) > cfg_.step_thresh_m) {
                    c.flags |= kFlagObstacle;
                    break;
                }
            }
        }
    }
}

void TerrainMapper::applyReturnToStartCorrection(float target_end_x, float target_end_y, float target_end_z) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (all_poses_.size() < 2) return;

    const PosePayload& last = all_poses_.back();
    const float err_x = last.x - target_end_x;
    const float err_y = last.y - target_end_y;
    const float err_z = last.z - target_end_z;

    std::cout << "[MAP] Return-to-Start Loop Drift Error: dx=" << err_x
              << "m, dy=" << err_y << "m, dz=" << err_z
              << "m (3D norm=" << std::sqrt(err_x * err_x + err_y * err_y + err_z * err_z) << "m)\n";

    const auto saved_pose_ring = pose_ring_;
    const float saved_z_drift = z_drift_offset_m_;
    corrected_grid_.assign(kGridDim * kGridDim, GridCell{});

    const uint64_t t_start = all_poses_.front().timestamp_us;
    const double t_span = static_cast<double>(last.timestamp_us - t_start);
    if (t_span <= 0.0) return;
    pose_ring_.clear();

    for (const auto& raw_p : all_poses_) {
        float frac = static_cast<float>((raw_p.timestamp_us - t_start) / t_span);
        PosePayload cp = raw_p;
        cp.x -= frac * err_x;
        cp.y -= frac * err_y;
        cp.z -= frac * err_z;
        pose_ring_.push_back(cp);

        fuseWheelLayer(cp, ClassificationEvent{}, corrected_grid_, false);
    }

    for (const auto& ev : all_classes_) {
        PosePayload interp{};
        if (interpolatePose(ev.timestamp_us, interp)) fuseWheelLayer(interp, ev, corrected_grid_, false);
    }

    for (const auto& tof : all_tofs_) {
        PosePayload interp{};
        if (interpolatePose(tof.timestamp_us, interp)) {
            fuseTofIntoGrid(tof, interp, corrected_grid_, false);
        }
    }
    detectStepsAndObstacles(corrected_grid_);
    pose_ring_ = saved_pose_ring;
    z_drift_offset_m_ = saved_z_drift;
}

bool TerrainMapper::exportPlyAndCsv(const std::string& base_path, bool use_corrected) {
    std::vector<GridCell> snapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!use_corrected) detectStepsAndObstacles(raw_grid_);
        snapshot = use_corrected ? corrected_grid_ : raw_grid_;
    }

    // Never truncate the last successful snapshot while building a new one.
    const std::string csv_tmp = base_path + ".csv.tmp";
    const std::string ply_tmp = base_path + ".ply.tmp";
    struct TmpCleanup {
        const std::string& csv; const std::string& ply;
        ~TmpCleanup() { std::remove(csv.c_str()); std::remove(ply.c_str()); }
    } cleanup{csv_tmp, ply_tmp};
    std::ofstream csv(csv_tmp);
    if (!csv.is_open()) return false;
    csv << "grid_x,grid_y,world_x_m,world_y_m,height_m,variance_m2,roughness_g,class_id,confidence_pct,visited,low_conf,obstacle,us100_hit\n";

    struct Vertex { float x, y, z; uint8_t r, g, b; };
    std::vector<Vertex> vertices;
    std::vector<int32_t> vertex_idx_map(kGridDim * kGridDim, -1);

    for (int gy = 0; gy < kGridDim; ++gy) {
        for (int gx = 0; gx < kGridDim; ++gx) {
            const GridCell& c = snapshot[gy * kGridDim + gx];
            if (std::isnan(c.height_m)) continue;

            const float wx = (gx - kOriginIdx + 0.5f) * kCellSizeM;
            const float wy = (gy - kOriginIdx + 0.5f) * kCellSizeM;
            const bool is_obs   = (c.flags & kFlagObstacle) != 0;
            const bool is_low   = (c.flags & kFlagLowConf) != 0;
            const bool is_us    = (c.flags & kFlagUs100Hit) != 0;
            const bool is_wheel = (c.flags & kFlagVisitedWheel) != 0;

            csv << gx << "," << gy << ","
                << std::fixed << std::setprecision(4)
                << wx << "," << wy << "," << c.height_m << ","
                << c.variance_m2 << "," << c.roughness_g << ","
                << static_cast<int>(c.dominant_class) << ","
                << static_cast<int>(c.confidence_pct) << ","
                << (is_wheel ? 2 : 1) << ","
                << (is_low ? 1 : 0) << ","
                << (is_obs ? 1 : 0) << ","
                << (is_us ? 1 : 0) << "\n";

            uint8_t cls = (c.dominant_class < 6) ? c.dominant_class : 5;
            uint8_t r = kSurfaceColors[cls][0];
            uint8_t g = kSurfaceColors[cls][1];
            uint8_t b = kSurfaceColors[cls][2];
            if (is_obs) { r = 244; g = 63; b = 94; }

            vertex_idx_map[gy * kGridDim + gx] = static_cast<int32_t>(vertices.size());
            vertices.push_back({wx, wy, c.height_m, r, g, b});
        }
    }
    csv.close();
    if (!csv) {
        std::cerr << "[EXPORT] CSV write failed: " << base_path << ".csv\n";
        return false;
    }

    struct Tri { int32_t i0, i1, i2; };
    std::vector<Tri> faces;
    for (int gy = 0; gy < kGridDim - 1; ++gy) {
        for (int gx = 0; gx < kGridDim - 1; ++gx) {
            int32_t v00 = vertex_idx_map[gy * kGridDim + gx];
            int32_t v10 = vertex_idx_map[gy * kGridDim + (gx + 1)];
            int32_t v11 = vertex_idx_map[(gy + 1) * kGridDim + (gx + 1)];
            int32_t v01 = vertex_idx_map[(gy + 1) * kGridDim + gx];
            if (v00 >= 0 && v10 >= 0 && v11 >= 0 && v01 >= 0) {
                faces.push_back({v00, v10, v11});
                faces.push_back({v00, v11, v01});
            }
        }
    }

    std::ofstream ply(ply_tmp);
    if (!ply.is_open()) return false;

    ply << "ply\n"
        << "format ascii 1.0\n"
        << "comment Project NEUMA 5cm x 5cm Proprioceptive + ToF Terrain Map\n"
        << "element vertex " << vertices.size() << "\n"
        << "property float x\n"
        << "property float y\n"
        << "property float z\n"
        << "property uchar red\n"
        << "property uchar green\n"
        << "property uchar blue\n"
        << "element face " << faces.size() << "\n"
        << "property list uchar int vertex_indices\n"
        << "end_header\n";

    for (const auto& v : vertices) {
        ply << std::fixed << std::setprecision(4)
            << v.x << " " << v.y << " " << v.z << " "
            << static_cast<int>(v.r) << " "
            << static_cast<int>(v.g) << " "
            << static_cast<int>(v.b) << "\n";
    }
    for (const auto& f : faces) {
        ply << "3 " << f.i0 << " " << f.i1 << " " << f.i2 << "\n";
    }
    ply.close();
    if (!ply) {
        std::cerr << "[EXPORT] PLY write failed: " << base_path << ".ply\n";
        return false;
    }

    // Each rename is atomic on the same filesystem; the two files are not
    // transactional as a pair.
    if (std::rename(csv_tmp.c_str(), (base_path + ".csv").c_str()) != 0 ||
        std::rename(ply_tmp.c_str(), (base_path + ".ply").c_str()) != 0) {
        std::cerr << "[EXPORT] Could not publish map snapshot\n";
        return false;
    }
    std::cout << "[EXPORT] Wrote " << vertices.size() << " vertices (" << faces.size()
              << " faces) to " << base_path << ".ply and .csv\n";
    return true;
}

} // namespace neuma