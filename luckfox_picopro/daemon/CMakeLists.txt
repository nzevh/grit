cmake_minimum_required(VERSION 3.16)

# Auto-detect Luckfox RV1106 cross-compiler if LUCKFOX_SDK_PATH is set
if(NOT DEFINED CMAKE_C_COMPILER AND DEFINED ENV{LUCKFOX_SDK_PATH})
    set(TOOLCHAIN_BIN "$ENV{LUCKFOX_SDK_PATH}/tools/linux/toolchain/arm-rockchip830-linux-uclibcgnueabihf/bin")
    if(EXISTS "${TOOLCHAIN_BIN}/arm-rockchip830-linux-uclibcgnueabihf-gcc")
        set(CMAKE_SYSTEM_NAME Linux)
        set(CMAKE_SYSTEM_PROCESSOR arm)
        set(CMAKE_C_COMPILER "${TOOLCHAIN_BIN}/arm-rockchip830-linux-uclibcgnueabihf-gcc")
        set(CMAKE_CXX_COMPILER "${TOOLCHAIN_BIN}/arm-rockchip830-linux-uclibcgnueabihf-g++")
    endif()
endif()

project(neuma_luckfox_daemon LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_compile_options(-O3 -Wall -Wextra -Wno-missing-field-initializers -pthread)

get_filename_component(PICOPRO_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)

find_path(RKNN_INCLUDE_DIR
    NAMES rknn_api.h
    PATHS
        "${PICOPRO_ROOT}/sdks/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/include"
        "${PICOPRO_ROOT}/sdks/rknn_model_zoo/3rdparty/rknpu2/include"
        "${PICOPRO_ROOT}/sdks/luckfox-pico/media/rknpu2/rk_rv1106_linux_armhf_uclibc/include"
    NO_DEFAULT_PATH
)

find_library(RKNN_MRT_LIB
    NAMES rknnmrt
    PATHS
        "${PICOPRO_ROOT}/sdks/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/armhf-uclibc"
        "${PICOPRO_ROOT}/sdks/rknn_model_zoo/3rdparty/rknpu2/Linux/armhf-uclibc"
        "${PICOPRO_ROOT}/sdks/luckfox-pico/media/rknpu2/rk_rv1106_linux_armhf_uclibc/lib"
    NO_DEFAULT_PATH
)

include_directories(${CMAKE_CURRENT_SOURCE_DIR}/include)

add_executable(neuma_daemon
    src/main.cpp
    src/npu_engine.cpp
    src/terrain_mapper.cpp
)

if(RKNN_INCLUDE_DIR AND RKNN_MRT_LIB AND CMAKE_SYSTEM_PROCESSOR MATCHES "arm")
    message(STATUS "[OK] Found RKNN Header : ${RKNN_INCLUDE_DIR}/rknn_api.h")
    message(STATUS "[OK] Found RV1106 NPU  : ${RKNN_MRT_LIB}")
    target_include_directories(neuma_daemon PRIVATE "${RKNN_INCLUDE_DIR}")
    target_compile_definitions(neuma_daemon PRIVATE ENABLE_RKNPU2=1)
    set_target_properties(neuma_daemon PROPERTIES BUILD_RPATH "$ORIGIN/lib:/usr/lib")
    target_link_libraries(neuma_daemon PRIVATE "${RKNN_MRT_LIB}" pthread m)

    file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/lib")
    configure_file("${RKNN_MRT_LIB}" "${CMAKE_BINARY_DIR}/lib/librknnmrt.so" COPYONLY)
else()
    message(WARNING "Building in Host CPU Mock-NPU mode (ENABLE_RKNPU2=0).")
    target_compile_definitions(neuma_daemon PRIVATE ENABLE_RKNPU2=0)
    target_link_libraries(neuma_daemon PRIVATE pthread m)
endif()