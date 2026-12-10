#pragma once
#include <cstdint>
#include <cstring>
#include <cmath>
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"
#include "lwip/sockets.h"
#include "robot_config.hpp"
#include "luckfox_link.hpp"

namespace robot {

#pragma pack(push, 1)
struct LaptopCmdPacket {
    uint8_t magic;          // 0xA5
    uint8_t logging_state;  // 0 = STOPPED, 1 = RUNNING, 2 = PAUSED
    uint8_t surface_id;     // 0=Tile, 1=Asphalt, 2=Gravel, 3=Grass, 4=Lifted, 5=Unknown
    float   target_v_left;  // m/s
    float   target_v_right; // m/s
    uint8_t mode_cmd;       // 0 = Mode 1 (UDP), 1 = Mode 2 (Luckfox), 0xFF = no change
    uint8_t clear_estop;    // 0xA1 = arm while paused at zero speed; 0x5A is obsolete
};
#pragma pack(pop)

class WifiUdpTelemetry {
public:
    void initSoftAp() {
        ESP_ERROR_CHECK(esp_netif_init());
        ESP_ERROR_CHECK(esp_event_loop_create_default());
        esp_netif_create_default_wifi_ap();

        wifi_init_config_t wifi_init_cfg = WIFI_INIT_CONFIG_DEFAULT();
        ESP_ERROR_CHECK(esp_wifi_init(&wifi_init_cfg));

        wifi_config_t ap_cfg = {};
        std::strncpy(reinterpret_cast<char*>(ap_cfg.ap.ssid), cfg::kWifiSsid, sizeof(ap_cfg.ap.ssid));
        ap_cfg.ap.ssid_len       = static_cast<uint8_t>(std::strlen(cfg::kWifiSsid));
        std::strncpy(reinterpret_cast<char*>(ap_cfg.ap.password), cfg::kWifiPassword, sizeof(ap_cfg.ap.password));
        ap_cfg.ap.channel        = 1;
        ap_cfg.ap.max_connection = 3;
        ap_cfg.ap.authmode       = WIFI_AUTH_WPA2_PSK;

        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_AP));
        ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_cfg));
        ESP_ERROR_CHECK(esp_wifi_start());
        esp_wifi_set_ps(WIFI_PS_NONE);

        sock_ = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
        if (sock_ >= 0) {
            int flags = fcntl(sock_, F_GETFL, 0);
            fcntl(sock_, F_SETFL, flags | O_NONBLOCK);

            sockaddr_in bind_addr = {};
            bind_addr.sin_family      = AF_INET;
            bind_addr.sin_port        = htons(cfg::kLaptopUdpPort);
            bind_addr.sin_addr.s_addr = htonl(INADDR_ANY);
            if (bind(sock_, reinterpret_cast<sockaddr*>(&bind_addr), sizeof(bind_addr)) != 0) {
                close(sock_); sock_ = -1;
                return;
            }

            dest_addr_.sin_family      = AF_INET;
            dest_addr_.sin_port        = htons(cfg::kLaptopUdpPort);
            dest_addr_.sin_addr.s_addr = inet_addr(cfg::kLaptopUdpIp);
        }
    }

    bool sendTelemetryFrame(MsgType type, uint8_t surface_id, const void* payload, size_t len) {
        if (sock_ < 0 || len > sizeof(tx_buf_) - 7) { ++udp_drops_; return false; }

        tx_buf_[0] = 0x5A;
        tx_buf_[1] = static_cast<uint8_t>(type);
        tx_buf_[2] = surface_id;
        uint16_t seq = tx_seq_++;
        std::memcpy(&tx_buf_[3], &seq, 2);
        std::memcpy(&tx_buf_[5], payload, len);

        uint16_t crc = LuckfoxLink::crc16Ccitt(tx_buf_, len + 5);
        std::memcpy(&tx_buf_[5 + len], &crc, 2);

        int sent = sendto(sock_, tx_buf_, len + 7, MSG_DONTWAIT,
                          reinterpret_cast<const sockaddr*>(&dest_addr_), sizeof(dest_addr_));
        if (sent != static_cast<int>(len + 7)) {
            udp_drops_++;
            return false;
        }
        tx_frames_++;
        return true;
    }

    bool pollLaptopCommand(LaptopCmdPacket& out_cmd) {
        if (sock_ < 0) return false;
        sockaddr_in src_addr = {};
        socklen_t addr_len = sizeof(src_addr);
        uint8_t raw[32]{};
        int len = recvfrom(sock_, raw, sizeof(raw), MSG_DONTWAIT,
                           reinterpret_cast<sockaddr*>(&src_addr), &addr_len);
        // Accept both legacy 11-byte packets and extended 13-byte packets
        if ((len == 11 || len == sizeof(LaptopCmdPacket)) && raw[0] == 0xA5) {

            out_cmd.magic         = 0xA5;
            out_cmd.logging_state = raw[1];
            out_cmd.surface_id    = raw[2];
            std::memcpy(&out_cmd.target_v_left,  &raw[3], 4);
            std::memcpy(&out_cmd.target_v_right, &raw[7], 4);
            out_cmd.mode_cmd      = (len >= 12) ? raw[11] : 0xFF;
            out_cmd.clear_estop   = (len >= 13) ? raw[12] : 0x00;
            if (out_cmd.logging_state > 2 || out_cmd.surface_id > 5 ||
                (out_cmd.mode_cmd != 0 && out_cmd.mode_cmd != 1 && out_cmd.mode_cmd != 0xFF) ||
                (out_cmd.clear_estop != 0 && out_cmd.clear_estop != 0xA1) ||
                (out_cmd.clear_estop == 0xA1 && (out_cmd.logging_state != 2 ||
                    out_cmd.target_v_left != 0.0f || out_cmd.target_v_right != 0.0f)) ||
                !std::isfinite(out_cmd.target_v_left) || !std::isfinite(out_cmd.target_v_right) ||
                std::fabs(out_cmd.target_v_left) > cfg::kMaxWheelSpeedMps ||
                std::fabs(out_cmd.target_v_right) > cfg::kMaxWheelSpeedMps) return false;
            dest_addr_.sin_addr.s_addr = src_addr.sin_addr.s_addr;
            return true;
        }
        return false;
    }

    uint32_t txFrames() const noexcept { return tx_frames_; }
    uint32_t udpDrops() const noexcept { return udp_drops_; }

private:
    int         sock_{-1};
    sockaddr_in dest_addr_{};
    uint16_t    tx_seq_{0};
    uint8_t     tx_buf_[1600]{};
    uint32_t    tx_frames_{0};
    uint32_t    udp_drops_{0};
};

} // namespace robot