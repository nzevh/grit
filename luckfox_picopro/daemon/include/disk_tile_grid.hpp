#pragma once
#include <array>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>

namespace neuma {

// A mission owns a unique directory; never resume a map in a new pose frame.
// Fixed-size tiles are atomically replaced and only 32 tiles are resident.
template<typename Cell, int Side = 32, size_t CacheSize = 32>
class DiskTileGrid {
public:
    using Key = std::pair<int, int>;
    using Tile = std::array<Cell, Side * Side>;
    explicit DiskTileGrid(std::filesystem::path dir) : dir_(std::move(dir)) {
        std::filesystem::create_directories(dir_);
    }
    Cell& at(int x, int y) {
        auto [key, idx] = address(x, y);
        return load(key, true)->cells[idx];
    }
    bool read(int x, int y, Cell& out) {
        auto [key, idx] = address(x, y);
        if (!known_.count(key)) return false;
        out = load(key, false)->cells[idx];
        return std::isfinite(out.height_m);
    }
    template<typename Callback>
    void visit(Callback fn) {
        for (const auto& known : known_) {
            const Key key = known.first;
            // Copy one tile; callback may look up neighbouring cells and evict it.
            const Tile cells = load(key, false)->cells;
            for (int i = 0; i < Side * Side; ++i) {
                const auto& cell = cells[i];
                if (std::isfinite(cell.height_m))
                    fn(key.first * Side + i % Side, key.second * Side + i / Side, cell);
            }
        }
    }
    void flush() {
        for (auto& entry : cache_) save(entry.first, *entry.second);
    }
    size_t tiles() const noexcept { return known_.size(); }
    void clear() {
        cache_.clear();
        for (const auto& entry : known_) std::filesystem::remove(file(entry.first));
        known_.clear();
    }
private:
    struct Entry { Tile cells{}; uint64_t use{0}; bool dirty{false}; };
    static int floorDiv(int value) { return value / Side - (value % Side < 0); }
    static std::pair<Key, int> address(int x, int y) {
        Key key{floorDiv(x), floorDiv(y)};
        return {key, (y - key.second * Side) * Side + x - key.first * Side};
    }
    std::filesystem::path file(Key k) const {
        return dir_ / ("tile_" + std::to_string(k.first) + "_" + std::to_string(k.second) + ".ntile");
    }
    void save(Key key, Entry& entry) {
        if (!entry.dirty) return;
        const auto path = file(key);
        const auto tmp = path.string() + ".tmp";
        std::ofstream out(tmp, std::ios::binary);
        out.write("NTL1", 4);
        out.write(reinterpret_cast<const char*>(entry.cells.data()), sizeof(Tile));
        out.close();
        if (!out) throw std::runtime_error("map tile write failed: " + tmp);
        std::filesystem::rename(tmp, path);
        entry.dirty = false;
    }
    Entry* load(Key key, bool write) {
        auto found = cache_.find(key);
        if (found == cache_.end()) {
            if (cache_.size() >= CacheSize) {
                auto old = cache_.begin();
                for (auto it = cache_.begin(); it != cache_.end(); ++it)
                    if (it->second->use < old->second->use) old = it;
                save(old->first, *old->second);
                cache_.erase(old);
            }
            auto entry = std::make_unique<Entry>();
            if (known_.count(key)) {
                std::ifstream in(file(key), std::ios::binary);
                char magic[4]{};
                in.read(magic, 4);
                in.read(reinterpret_cast<char*>(entry->cells.data()), sizeof(Tile));
                if (!in || std::string(magic, 4) != "NTL1")
                    throw std::runtime_error("map tile read failed: " + file(key).string());
            } else {
                known_.emplace(key, true);
                entry->dirty = true;
            }
            found = cache_.emplace(key, std::move(entry)).first;
        }
        found->second->use = ++clock_;
        found->second->dirty |= write;
        return found->second.get();
    }
    std::filesystem::path dir_;
    std::map<Key, bool> known_;
    std::map<Key, std::unique_ptr<Entry>> cache_;
    uint64_t clock_{0};
};
}
