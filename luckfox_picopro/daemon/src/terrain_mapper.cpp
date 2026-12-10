#include "terrain_mapper.hpp"
#include <fstream>
#include <iomanip>
#include <algorithm>
#include <iostream>
#include <cstdio>
#include <cstdlib>
#include <unistd.h>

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

static std::filesystem::path createMissionDirectory(const std::string& root) {
    std::filesystem::create_directories(root);
    std::string pattern = root + "/neuma_mission_XXXXXX";
    if (!mkdtemp(pattern.data())) throw std::runtime_error("cannot create mission storage");
    std::cout << "[MAP] Disk-backed mission: " << pattern << "\n";
    return pattern;
}

TerrainMapper::TerrainMapper(const MapperConfig& cfg, const std::string& storage_root)
    : cfg_(cfg), mission_dir_(createMissionDirectory(storage_root)),
      raw_grid_(mission_dir_ / "raw"), corrected_grid_(mission_dir_ / "corrected"),
      all_poses_(mission_dir_ / "pose.bin"), all_tofs_(mission_dir_ / "tof.bin"),
      all_classes_(mission_dir_ / "class.bin") {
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
        .gx             = gx,
        .gy             = gy,
        .height_m       = c.height_m,
        .variance_m2    = c.variance_m2,
        .roughness_g    = c.roughness_g,
        .dominant_class = c.dominant_class,
        .confidence_pct = c.confidence_pct,
        .flags          = c.flags
    };
    if (isObstacle(raw_grid_, gx, gy, c)) delta.flags |= kFlagObstacle;
    else delta.flags &= ~kFlagObstacle;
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
    all_poses_.append(p);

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
    all_classes_.append(ev);
    PosePayload pose{};
    if (interpolatePose(ev.timestamp_us, pose)) fuseWheelLayer(pose, ev, raw_grid_, true);
}

void TerrainMapper::ingestTofAndUltrasonic(const TofPayload& tof) {
    std::lock_guard<std::mutex> lock(mutex_);
    all_tofs_.append(tof);

    PosePayload interp_pose{};
    if (!interpolatePose(tof.timestamp_us, interp_pose)) {
        return;
    }
    fuseTofIntoGrid(tof, interp_pose, raw_grid_, true);
    if (cfg_.experimental_loop_closure) {
        if (auto candidate = loop_detector_.observe(interp_pose, tof)) {
            std::cout << "[EXPERIMENTAL] Revisit candidate " << candidate->earlier_us << " -> "
                      << candidate->current_us << " RMS=" << candidate->rms_m << "m, pose separation="
                      << candidate->distance_m << "m; no automatic correction\n";
        }
    }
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
                                    DiskTileGrid<GridCell>& grid, bool record_dirty) {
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

        GridCell& cell = grid.at(gx, gy);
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
                GridCell& c = grid.at(gx, gy);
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
                                   DiskTileGrid<GridCell>& grid, bool record_dirty) {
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

        GridCell& cell = grid.at(gx, gy);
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

bool TerrainMapper::isObstacle(DiskTileGrid<GridCell>& grid, int x, int y, const GridCell& c) const {
    if (c.flags & kFlagUs100Hit) return true;
    for (int dy = -1; dy <= 1; ++dy) for (int dx = -1; dx <= 1; ++dx) {
        if (!dx && !dy) continue;
        GridCell nb;
        if (grid.read(x + dx, y + dy, nb) && std::fabs(c.height_m - nb.height_m) > cfg_.step_thresh_m)
            return true;
    }
    return false;
}

void TerrainMapper::applyReturnToStartCorrection(float target_end_x, float target_end_y, float target_end_z) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (all_poses_.size() < 2 || !std::isfinite(target_end_x) || !std::isfinite(target_end_y) || !std::isfinite(target_end_z)) return;
    const auto first = all_poses_.at(0);
    const auto last = all_poses_.at(all_poses_.size() - 1);
    if (last.timestamp_us <= first.timestamp_us) return;
    const double span = static_cast<double>(last.timestamp_us - first.timestamp_us);
    auto corrected = [&](PosePayload p) {
        const float f = static_cast<float>((p.timestamp_us - first.timestamp_us) / span);
        p.x -= f * (last.x - target_end_x);
        p.y -= f * (last.y - target_end_y);
        p.z -= f * (last.z - target_end_z);
        return p;
    };
    // Binary search on disk; no full trajectory is retained in RAM.
    auto lookup = [&](uint64_t ts, PosePayload& out) {
        if (ts < first.timestamp_us || ts > last.timestamp_us) return false;
        uint64_t lo = 0, hi = all_poses_.size();
        while (lo < hi) {
            uint64_t mid = lo + (hi - lo) / 2;
            if (all_poses_.at(mid).timestamp_us < ts) lo = mid + 1; else hi = mid;
        }
        auto b = corrected(all_poses_.at(lo));
        if (b.timestamp_us == ts) { out = b; return true; }
        if (!lo) return false;
        auto a = corrected(all_poses_.at(lo - 1));
        uint64_t gap = b.timestamp_us - a.timestamp_us;
        if (!gap || gap > 100000) return false;
        float f = static_cast<float>(static_cast<double>(ts - a.timestamp_us) / gap);
        out = a; out.timestamp_us = ts;
        out.x += f*(b.x-a.x); out.y += f*(b.y-a.y); out.z += f*(b.z-a.z);
        out.yaw = lerpAngleRad(a.yaw, b.yaw, f);
        out.pitch += f*(b.pitch-a.pitch); out.roll += f*(b.roll-a.roll);
        out.speed += f*(b.speed-a.speed); out.slip_score += f*(b.slip_score-a.slip_score);
        return true;
    };
    corrected_ready_ = false;
    corrected_grid_.clear();
    for (uint64_t i = 0; i < all_poses_.size(); ++i)
        fuseWheelLayer(corrected(all_poses_.at(i)), ClassificationEvent{}, corrected_grid_, false);
    for (uint64_t i = 0; i < all_classes_.size(); ++i) {
        const auto ev = all_classes_.at(i); PosePayload p{};
        if (lookup(ev.timestamp_us, p)) fuseWheelLayer(p, ev, corrected_grid_, false);
    }
    for (uint64_t i = 0; i < all_tofs_.size(); ++i) {
        const auto tof = all_tofs_.at(i); PosePayload p{};
        if (lookup(tof.timestamp_us, p)) fuseTofIntoGrid(tof, p, corrected_grid_, false);
    }
    corrected_grid_.flush();
    corrected_ready_ = true;
}

bool TerrainMapper::exportPlyAndCsv(const std::string& base_path, bool use_corrected) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (use_corrected && !corrected_ready_) return false;
    auto& grid = use_corrected ? corrected_grid_ : raw_grid_;
    grid.flush();
    all_poses_.flush(); all_tofs_.flush(); all_classes_.flush();
    const std::string csv_tmp = base_path + ".csv.tmp", ply_tmp = base_path + ".ply.tmp";
    struct Cleanup {
        const std::string& a; const std::string& b;
        ~Cleanup() { std::remove(a.c_str()); std::remove(b.c_str()); }
    } cleanup{csv_tmp, ply_tmp};
    uint64_t count = 0;
    grid.visit([&](int, int, const GridCell&) { ++count; });
    std::ofstream csv(csv_tmp), ply(ply_tmp);
    if (!csv || !ply) return false;
    csv << "grid_x,grid_y,world_x_m,world_y_m,height_m,variance_m2,roughness_g,class_id,confidence_pct,visited,low_conf,obstacle,us100_hit\n";
    ply << "ply\nformat ascii 1.0\ncomment NEUMA sparse 5cm mission point cloud\n"
        << "element vertex " << count << "\nproperty float x\nproperty float y\nproperty float z\n"
        << "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n";
    csv << std::fixed << std::setprecision(4);
    ply << std::fixed << std::setprecision(4);
    grid.visit([&](int gx, int gy, const GridCell& c) {
        const float wx = (gx - kOriginIdx + 0.5f) * kCellSizeM;
        const float wy = (gy - kOriginIdx + 0.5f) * kCellSizeM;
        const bool obs = isObstacle(grid, gx, gy, c);
        csv << gx << ',' << gy << ',' << wx << ',' << wy << ',' << c.height_m << ','
            << c.variance_m2 << ',' << c.roughness_g << ',' << int(c.dominant_class) << ','
            << int(c.confidence_pct) << ',' << ((c.flags & kFlagVisitedWheel) ? 2 : 1) << ','
            << bool(c.flags & kFlagLowConf) << ',' << obs << ',' << bool(c.flags & kFlagUs100Hit) << '\n';
        const auto* color = kSurfaceColors[std::min<int>(c.dominant_class, 5)];
        ply << wx << ' ' << wy << ' ' << c.height_m << ' '
            << int(obs ? 244 : color[0]) << ' ' << int(obs ? 63 : color[1]) << ' ' << int(obs ? 94 : color[2]) << '\n';
    });
    csv.close(); ply.close();
    if (!csv || !ply) return false;
    if (std::rename(csv_tmp.c_str(), (base_path + ".csv").c_str()) != 0 ||
        std::rename(ply_tmp.c_str(), (base_path + ".ply").c_str()) != 0) return false;
    std::cout << "[EXPORT] " << count << " points, " << grid.tiles() << " sparse tiles -> " << base_path << "\n";
    return true;
}

} // namespace neuma
