#include <cassert>
#include <cstdint>
#include <cstring>
#include <limits>
#include <vector>
#include "motion_safety.hpp"
#include "cobs_codec.hpp"

int main() {
    robot::MotionSafety s;
    constexpr uint64_t timeout = 300000;
    s.tick(1000, timeout, false);
    assert(!s.enabled() && s.state() == 0);
    s.command(2000, 1, .2f, .2f, 0, false);
    assert(!s.enabled());
    s.command(3000, 2, 0, 0, 0xA1, false);
    assert(s.state() == 2 && !s.enabled());
    s.command(4000, 1, .2f, .2f, 0, false);
    assert(s.enabled());
    s.sampleButton(true, 5000);
    assert(s.physicalLatched() && !s.enabled());
    s.command(6000, 2, 0, 0, 0x5A, false);
    s.command(7000, 2, 0, 0, 0xA1, false);
    assert(s.physicalLatched() && !s.enabled());
    s.sampleButton(false, 10000);
    s.sampleButton(false, 61000);
    assert(s.physicalLatched());
    s.sampleButton(true, 62000);
    s.sampleButton(false, 63000); // bounce doesn't reset
    s.sampleButton(false, 120000);
    assert(s.physicalLatched());
    s.sampleButton(true, 121000);
    s.sampleButton(false, 180000);
    assert(s.physicalLatched());
    assert(s.sampleButton(false, 240000));
    assert(!s.physicalLatched() && !s.enabled());
    s.command(241000, 1, .2f, .2f, 0, false);
    assert(!s.enabled());
    s.command(242000, 2, 0, 0, 0xA1, false);
    s.command(243000, 1, .2f, .2f, 0, false);
    assert(s.enabled());
    s.tick(543001, timeout, false);
    assert(!s.enabled());
    s.command(543002, 1, .2f, .2f, 0, false);
    assert(!s.enabled());
    s.command(544000, 2, 0, 0, 0xA1, false);
    s.command(545000, 1, .2f, .2f, 0, false);
    s.tick(546000, timeout, true);
    assert(!s.enabled());
    s.command(547000, 2, 0, 0, 0xA1, true);
    assert(!s.enabled());

    using neuma::CobsCodec;
    uint8_t out[2000]{}, encoded[2000]{};
    const uint8_t truncated[]{3, 1};
    const uint8_t embedded_zero[]{2, 0};
    assert(CobsCodec::decode(truncated, sizeof truncated, out, sizeof out) == 0);
    assert(CobsCodec::decode(embedded_zero, sizeof embedded_zero, out, sizeof out) == 0);
    for (size_t n : {1, 253, 254, 255, 1549}) {
        std::vector<uint8_t> in(n);
        for (size_t i=0;i<n;++i) in[i]=static_cast<uint8_t>(i % 255 + 1);
        if (n > 2) in[n/2] = 0;
        auto len = CobsCodec::encodeWithDelimiter(in.data(), n, encoded, sizeof encoded);
        assert(len && encoded[len-1] == 0);
        assert(CobsCodec::decode(encoded, len-1, out, sizeof out) == n);
        assert(std::memcmp(in.data(), out, n) == 0);
    }
    const uint8_t check[] = "123456789";
    assert(CobsCodec::crc16Ccitt(check, 9) == 0x29B1);
}
