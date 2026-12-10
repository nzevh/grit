#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <span>
#include <optional>
#include <cmath>

namespace neuma {
inline constexpr int dimension = 400;
inline constexpr int chunk = 20;
inline constexpr int corners = (chunk + 1) * (chunk + 1);

// Only observed samples contribute; unknown cells never become zero samples.
inline std::optional<std::array<float, corners>> corner_heights(
    std::span<const float> height, std::span<const uint8_t> valid,
    int chunk_x, int chunk_y) {
    if (height.size() != dimension * dimension || valid.size() != height.size() ||
        chunk_x < 0 || chunk_y < 0 || chunk_x >= dimension / chunk ||
        chunk_y >= dimension / chunk)
        return std::nullopt;
    std::array<float, corners> result{};
    for (int y = 0; y <= chunk; ++y) {
        for (int x = 0; x <= chunk; ++x) {
            const int gx = chunk_x * chunk + x;
            const int gy = chunk_y * chunk + y;
            double sum = 0;
            int n = 0;
            for (int cy = std::max(0, gy - 1); cy < std::min(dimension, gy + 1); ++cy)
                for (int cx = std::max(0, gx - 1); cx < std::min(dimension, gx + 1); ++cx) {
                    const auto i = cy * dimension + cx;
                    if (valid[i] && std::isfinite(height[i])) { sum += height[i]; ++n; }
                }
            result[y * (chunk + 1) + x] = n ? static_cast<float>(sum / n) : 0.f;
        }
    }
    return result;
}
}
