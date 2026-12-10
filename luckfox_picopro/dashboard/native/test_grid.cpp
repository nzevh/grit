#include "neuma_grid.hpp"
#include <cassert>
#include <cmath>
#include <vector>
#include <iostream>
int main() {
    std::vector<float> heights(neuma::dimension * neuma::dimension, 99.f);
    std::vector<uint8_t> valid(heights.size());
    auto set = [&](int x, int y, float h) {
        heights[y * neuma::dimension + x] = h;
        valid[y * neuma::dimension + x] = 1;
    };
    set(19, 19, 1); set(20, 19, 2); set(19, 20, 3); set(20, 20, 4);
    auto a = neuma::corner_heights(heights, valid, 0, 0);
    auto b = neuma::corner_heights(heights, valid, 1, 1);
    assert(a && b && a->back() == 2.5f && b->front() == 2.5f);
    assert(a->front() == 0.f);
    assert(!neuma::corner_heights(heights, valid, -1, 0));
    std::cout << "C++ chunk corner tests passed\n";
}
