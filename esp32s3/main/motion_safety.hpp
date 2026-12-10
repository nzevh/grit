#pragma once
#include <cstdint>
#include <cmath>

namespace robot {

// Owned exclusively by the control task. A valid heartbeat is not an arm request.
class MotionSafety {
public:
    static constexpr uint8_t kArmRequest = 0xA1;
    void physicalStop() noexcept { physical_latched_ = true; disarm(); }
    // First assertion stops immediately. A separate press held for debounce_us
    // and then released stably resets only the physical latch, never arms.
    bool sampleButton(bool pressed, uint64_t now) noexcept {
        constexpr uint64_t debounce_us = 50000;
        if (pressed != button_pressed_) {
            button_pressed_ = pressed;
            edge_us_ = now;
            if (pressed && !physical_latched_) {
                physicalStop();
                reset_ready_ = false;
                reset_press_ = false;
            } else if (pressed && reset_ready_) {
                reset_press_ = true;
            } else if (!pressed && reset_press_ && now - press_start_us_ < debounce_us) {
                reset_press_ = false;
            }
            if (pressed) press_start_us_ = now;
        }
        if (physical_latched_ && !pressed && now - edge_us_ >= debounce_us) {
            if (reset_press_) {
                physical_latched_ = false;
                reset_ready_ = reset_press_ = false;
                disarm();
                return true;
            }
            reset_ready_ = true;
        }
        return false;
    }
    void disarm() noexcept { armed_ = false; state_ = 0; left_ = right_ = 0; }

    void tick(uint64_t now, uint64_t timeout, bool inhibit) noexcept {
        if (inhibit || physical_latched_ || !last_rx_ ||
            now < last_rx_ || now - last_rx_ > timeout) disarm();
    }
    void command(uint64_t received, uint8_t state, float left, float right,
                 uint8_t action, bool inhibit) noexcept {
        if (state > 2 || !std::isfinite(left) || !std::isfinite(right)) { disarm(); return; }
        last_rx_ = received;
        if (physical_latched_ || inhibit || state == 0) { disarm(); return; }
        if (action == kArmRequest && state == 2 && left == 0 && right == 0) {
            armed_ = true;
        }
        if (!armed_) { disarm(); return; }
        state_ = state;
        left_ = state == 1 ? left : 0;
        right_ = state == 1 ? right : 0;
    }
    bool physicalLatched() const noexcept { return physical_latched_; }
    bool enabled() const noexcept { return armed_ && !physical_latched_ && state_ == 1; }
    uint8_t state() const noexcept { return state_; }
    float left() const noexcept { return left_; }
    float right() const noexcept { return right_; }
private:
    bool physical_latched_{false}, armed_{false};
    bool button_pressed_{false}, reset_ready_{false}, reset_press_{false};
    uint64_t edge_us_{0}, press_start_us_{0};
    uint8_t state_{0};
    uint64_t last_rx_{0};
    float left_{0}, right_{0};
};
} // namespace robot
