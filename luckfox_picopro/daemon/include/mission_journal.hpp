#pragma once
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <stdexcept>

namespace neuma {
// Fixed-size records allow bounded-memory sequential replay and binary search.
template<typename T>
class MissionJournal {
public:
    explicit MissionJournal(const std::filesystem::path& file)
        : stream_(file, std::ios::in | std::ios::out | std::ios::binary | std::ios::trunc) {
        if (!stream_) throw std::runtime_error("cannot create mission journal");
    }
    void append(const T& record) {
        if (read_mode_) {
            stream_.clear();
            stream_.seekp(0, std::ios::end);
            read_mode_ = false;
        }
        stream_.write(reinterpret_cast<const char*>(&record), sizeof(T));
        if (!stream_) throw std::runtime_error("mission journal write failed");
        ++size_;
    }
    T at(uint64_t index) {
        if (index >= size_) throw std::out_of_range("mission journal index");
        T record{};
        stream_.flush();
        stream_.clear();
        stream_.seekg(static_cast<std::streamoff>(index * sizeof(T)));
        stream_.read(reinterpret_cast<char*>(&record), sizeof(T));
        read_mode_ = true;
        if (!stream_) throw std::runtime_error("mission journal read failed");
        return record;
    }
    void flush() {
        stream_.flush();
        if (!stream_) throw std::runtime_error("mission journal flush failed");
    }
    uint64_t size() const noexcept { return size_; }
private:
    std::fstream stream_;
    uint64_t size_{0};
    bool read_mode_{false};
};
}
