#!/bin/sh
# /root/neuma/start_neuma.sh - Option A: 256MB SPI NAND OS/Daemon + microSD Map Storage

export LD_LIBRARY_PATH=/root/neuma/lib:$LD_LIBRARY_PATH
MAP_OUT_DIR="/root/neuma/maps"

if [ -b /dev/mmcblk0p1 ]; then
    mkdir -p /mnt/sdcard
    mount -o rw,noatime /dev/mmcblk0p1 /mnt/sdcard 2>/dev/null
    if grep -qs '/mnt/sdcard' /proc/mounts; then
        mkdir -p /mnt/sdcard/neuma_maps
        MAP_OUT_DIR="/mnt/sdcard/neuma_maps"
        echo "[STORAGE] microSD mounted at /mnt/sdcard -> writing .ply/.csv maps to ${MAP_OUT_DIR}"
    fi
elif [ -b /dev/mmcblk0 ]; then
    mkdir -p /mnt/sdcard
    mount -o rw,noatime /dev/mmcblk0 /mnt/sdcard 2>/dev/null
    if grep -qs '/mnt/sdcard' /proc/mounts; then
        mkdir -p /mnt/sdcard/neuma_maps
        MAP_OUT_DIR="/mnt/sdcard/neuma_maps"
        echo "[STORAGE] microSD mounted at /mnt/sdcard -> writing .ply/.csv maps to ${MAP_OUT_DIR}"
    fi
else
    mkdir -p "${MAP_OUT_DIR}"
    echo "[STORAGE] No microSD detected -> using SPI NAND fallback (${MAP_OUT_DIR})"
fi

exec /root/neuma/neuma_daemon \
    --uart /dev/ttyS3 \
    --model /root/neuma/terrain_cnn_rv1106.rknn \
    --out "${MAP_OUT_DIR}" "$@"