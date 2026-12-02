cmake_minimum_required(VERSION 3.22)

# Enforce C++20 across all components in ESP-IDF v6.1
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(neuma_esp32s3)