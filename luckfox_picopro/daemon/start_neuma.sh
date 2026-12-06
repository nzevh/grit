#!/bin/sh
# /root/neuma/start_neuma.sh — Runs from 256 MB SPI NAND, writes maps to 16 GB microSD

export LD_LIBRARY_PATH="/root/neuma/lib:${LD_LIBRARY_PATH}"
MAP_OUT_DIR="/root/neuma/maps"
SD_MNT="/mnt/sdcard"

# 1. If /mnt/sdcard is not already mounted, check mmcblk1p1 and mmcblk0p1
if ! grep -q " ${SD_MNT} " /proc/mounts; then
    for SD_DEV in /dev/mmcblk1p1 /dev/mmcblk0p1; do
        if [ -b "${SD_DEV}" ]; then
            mkdir -p "${SD_MNT}"
            EXISTING_MNT=$(awk -v dev="${SD_DEV}" '$1 == dev {print $2; exit}' /proc/mounts)
            if [ -n "${EXISTING_MNT}" ]; then
                mount --bind "${EXISTING_MNT}" "${SD_MNT}" 2>/dev/null || SD_MNT="${EXISTING_MNT}"
            else
                mount -o rw,noatime "${SD_DEV}" "${SD_MNT}" 2>/dev/null || true
            fi
            break
        fi
    done
fi

# 2. Verify writable microSD mount, otherwise fall back to SPI NAND
if grep -q " ${SD_MNT} " /proc/mounts && mkdir -p "${SD_MNT}/neuma_maps" 2>/dev/null; then
    MAP_OUT_DIR="${SD_MNT}/neuma_maps"
    echo "[STORAGE] 16 GB microSD active -> saving .ply/.csv maps to ${MAP_OUT_DIR}"
else
    mkdir -p "${MAP_OUT_DIR}"
    echo "[STORAGE] microSD unavailable -> SPI NAND fallback (${MAP_OUT_DIR})"
fi

exec /root/neuma/neuma_daemon \
    --uart /dev/ttyS3 \
    --model /root/neuma/terrain_cnn_rv1106.rknn \
    --out "${MAP_OUT_DIR}" \
    "$@"