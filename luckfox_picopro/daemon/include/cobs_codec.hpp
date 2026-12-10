#pragma once
#include <cstdint>
#include <cstddef>

namespace neuma {

class CobsCodec {
public:
    static uint16_t crc16Ccitt(const uint8_t* data, size_t len) noexcept {
        uint16_t crc = 0xFFFF;
        for (size_t i = 0; i < len; ++i) {
            crc ^= static_cast<uint16_t>(data[i]) << 8;
            for (int b = 0; b < 8; ++b) {
                crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            }
        }
        return crc;
    }

    static size_t encodeWithDelimiter(const uint8_t* input, size_t len,
                                      uint8_t* output, size_t out_capacity) noexcept {
        if (out_capacity < len + (len / 254) + 2) return 0;

        size_t read_idx  = 0;
        size_t write_idx = 1;
        size_t code_idx  = 0;
        uint8_t code     = 1;

        while (read_idx < len) {
            if (input[read_idx] == 0x00) {
                output[code_idx] = code;
                code = 1;
                code_idx = write_idx++;
                read_idx++;
            } else {
                output[write_idx++] = input[read_idx++];
                code++;
                if (code == 0xFF) {
                    output[code_idx] = code;
                    code = 1;
                    code_idx = write_idx++;
                }
            }
        }
        output[code_idx]    = code;
        output[write_idx++] = 0x00;
        return write_idx;
    }

    static size_t decode(const uint8_t* input, size_t len,
                         uint8_t* output, size_t out_capacity) noexcept {
        if (len == 0) return 0;

        size_t read_idx  = 0;
        size_t write_idx = 0;

        while (read_idx < len) {
            uint8_t code = input[read_idx];
            if (code == 0 || code > len - read_idx) {
                return 0;
            }
            read_idx++;

            for (uint8_t i = 1; i < code; ++i) {
                if (write_idx >= out_capacity) return 0;
                if (input[read_idx] == 0) return 0;
                output[write_idx++] = input[read_idx++];
            }
            if (code < 0xFF && read_idx < len) {
                if (write_idx >= out_capacity) return 0;
                output[write_idx++] = 0x00;
            }
        }
        return write_idx;
    }
};

} // namespace neuma