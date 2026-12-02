#pragma once

#include <atomic>
#include <cstdint>
#include <cstddef>

namespace robot {

struct ImuSample {
    uint64_t timestamp_us;
    float ax_g, ay_g, az_g;
    float gx_rad_s, gy_rad_s, gz_rad_s;
    float temp_c;
};

template <size_t Capacity>
class ImuRingBuffer {
    static_assert((Capacity & (Capacity - 1)) == 0, "Capacity must be a power of 2");
public:
    bool push(const ImuSample& sample) noexcept {
        const size_t head = head_.load(std::memory_order_relaxed);
        const size_t next = (head + 1) & (Capacity - 1);
        if (next == tail_.load(std::memory_order_acquire)) {
            overflow_count_.fetch_add(1, std::memory_order_relaxed);
            return false;
        }
        buffer_[head] = sample;
        head_.store(next, std::memory_order_release);
        return true;
    }

    bool pop(ImuSample& out) noexcept {
        const size_t tail = tail_.load(std::memory_order_relaxed);
        if (tail == head_.load(std::memory_order_acquire)) {
            return false;
        }
        out = buffer_[tail];
        tail_.store((tail + 1) & (Capacity - 1), std::memory_order_release);
        return true;
    }

    size_t available() const noexcept {
        const size_t head = head_.load(std::memory_order_acquire);
        const size_t tail = tail_.load(std::memory_order_acquire);
        return (head - tail) & (Capacity - 1);
    }

    uint32_t overflowCount() const noexcept {
        return overflow_count_.load(std::memory_order_relaxed);
    }

private:
    ImuSample buffer_[Capacity]{};
    std::atomic<size_t> head_{0};
    std::atomic<size_t> tail_{0};
    std::atomic<uint32_t> overflow_count_{0};
};

} // namespace robot