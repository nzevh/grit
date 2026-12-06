#pragma once
#include <cstdint>

namespace robot::ml {
// 6 Channels: [0]=ax_hp, [1]=ay_hp, [2]=az_hp, [3]=mean_speed, [4]=current_ema, [5]=abs_omega_z
// Overwritten automatically by train_baselines_and_cnn.py after Mode 1 training
inline constexpr int    kNumInputChannels = 6;
inline constexpr float  kChannelMean[6]   = {0.0f, 0.0f, 0.0f, 0.35f, 0.35f, 0.25f};
inline constexpr float  kChannelStd[6]    = {0.50f, 0.50f, 0.65f, 0.20f, 0.30f, 0.60f};
inline constexpr float  kInputScale       = 0.045f;
inline constexpr int8_t kInputZeroPoint   = 0;
} // namespace robot::ml