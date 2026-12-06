cmake_minimum_required(VERSION 3.16)

option(ALLOW_HOST_MOCK "Allow building x86-64 Host Mock-NPU binary" OFF)

get_filename_component(WS_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)

# Auto-detect Luckfox RV1106 cross-compiler before project()
if(NOT DEFINED CMAKE_C_COMPILER AND NOT ALLOW_HOST_MOCK)
    set(TOOLCHAIN_CANDIDATES
        "$ENV{LUCKFOX_SDK_PATH}/tools/linux/toolchain/arm-rockchip830-linux-uclibcgnueabihf/bin"
        "${WS_ROOT}/sdks/luckfox-pico/tools/linux/toolchain/arm-rockchip830-linux-uclibcgnueabihf/bin"
        "$ENV{HOME}/project_NEUMA/luckfox_picopro/sdks/luckfox-pico/tools/linux/toolchain/arm-rockchip830-linux-uclibcgnueabihf/bin"
        "$ENV{HOME}/neuma_luckfox_ws/luckfox-pico/tools/linux/toolchain/arm-rockchip830-linux-uclibcgnueabihf/bin"
    )
    foreach(CAND ${TOOLCHAIN_CANDIDATES})
        if(EXISTS "${CAND}/arm-rockchip830-linux-uclibcgnueabihf-g++")
            set(CMAKE_SYSTEM_NAME Linux)
            set(CMAKE_SYSTEM_PROCESSOR arm)
            set(CMAKE_C_COMPILER "${CAND}/arm-rockchip830-linux-uclibcgnueabihf-gcc")
            set(CMAKE_CXX_COMPILER "${CAND}/arm-rockchip830-linux-uclibcgnueabihf-g++")
            break()
        endif()
    endforeach()

    if(NOT DEFINED CMAKE_CXX_COMPILER)
        message(FATAL_ERROR
            "Luckfox ARM cross-compiler not found!\n"
            "Clone luckfox-pico into ${WS_ROOT}/sdks/luckfox-pico or export LUCKFOX_SDK_PATH.\n"
            "(Or pass -DALLOW_HOST_MOCK=ON to intentionally build an x86-64 host mock binary.)")
    endif()
endif()

project(neuma_luckfox_daemon LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_compile_options(-O3 -Wall -Wextra -Wno-missing-field-initializers -pthread)

find_path(RKNN_INCLUDE_DIR
    NAMES rknn_api.h
    PATHS
        "$ENV{RKNN_TOOLKIT2_PATH}/rknpu2/runtime/Linux/librknn_api/include"
        "$ENV{RKNN_MODEL_ZOO_PATH}/3rdparty/rknpu2/include"
        "$ENV{LUCKFOX_SDK_PATH}/media/rknpu2/rk_rv1106_linux_armhf_uclibc/include"
        "${WS_ROOT}/sdks/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/include"
        "${WS_ROOT}/sdks/rknn_model_zoo/3rdparty/rknpu2/include"
        "${WS_ROOT}/sdks/luckfox-pico/media/rknpu2/rk_rv1106_linux_armhf_uclibc/include"
        "$ENV{HOME}/neuma_luckfox_ws/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/include"
    NO_DEFAULT_PATH
)

find_library(RKNN_MRT_LIB
    NAMES rknnmrt
    PATHS
        "$ENV{RKNN_TOOLKIT2_PATH}/rknpu2/runtime/Linux/librknn_api/armhf-uclibc"
        "$ENV{RKNN_MODEL_ZOO_PATH}/3rdparty/rknpu2/Linux/armhf-uclibc"
        "$ENV{LUCKFOX_SDK_PATH}/media/rknpu2/rk_rv1106_linux_armhf_uclibc/lib"
        "${WS_ROOT}/sdks/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/armhf-uclibc"
        "${WS_ROOT}/sdks/rknn_model_zoo/3rdparty/rknpu2/Linux/armhf-uclibc"
        "${WS_ROOT}/sdks/luckfox-pico/media/rknpu2/rk_rv1106_linux_armhf_uclibc/lib"
        "$ENV{HOME}/neuma_luckfox_ws/rknn-toolkit2/rknpu2/runtime/Linux/librknn_api/armhf-uclibc"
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
elseif(ALLOW_HOST_MOCK)
    message(WARNING "Building in Host CPU Mock-NPU mode (ENABLE_RKNPU2=0).")
    target_compile_definitions(neuma_daemon PRIVATE ENABLE_RKNPU2=0)
    target_link_libraries(neuma_daemon PRIVATE pthread m)
else()
    message(FATAL_ERROR
        "Found ARM compiler, but missing rknn_api.h (${RKNN_INCLUDE_DIR}) or librknnmrt.so (${RKNN_MRT_LIB}).\n"
        "Clone rknn-toolkit2 into ${WS_ROOT}/sdks/rknn-toolkit2.")
endif()