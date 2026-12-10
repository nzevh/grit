#pragma once
#include <cstdint>
#include <cstring>
#include <cmath>
#include "esp_wifi.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/md.h"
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

static_assert(sizeof(LaptopCmdPacket) == 13);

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
#ifdef NEUMA_COMMAND_KEY_HEX
        constexpr char hex[] = NEUMA_COMMAND_KEY_HEX;
        auto digit = [](char c) -> uint8_t {
            return c <= '9' ? c - '0' : (c >= 'a' ? c - 'a' + 10 : c - 'A' + 10);
        };
        static_assert(sizeof(hex) == 65);
        for (size_t i = 0; i < 32; ++i) key_[i] = (digit(hex[2*i]) << 4) | digit(hex[2*i+1]);
        esp_fill_random(nonce_, sizeof(nonce_));
        key_ready_ = true;
#endif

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

    // NCH2 | boot nonce | ESP timestamp | actual state | physical latch | HMAC.
    void sendCommandChallenge(uint64_t timestamp, uint8_t state, bool physical_latched) {
        if (!key_ready_) return;
        uint8_t payload[62]{};
        std::memcpy(payload, "NCH2", 4);
        std::memcpy(payload + 4, nonce_, 16);
        std::memcpy(payload + 20, &timestamp, 8);
        payload[28] = state;
        payload[29] = physical_latched ? 1 : 0;
        if (mac(payload, 30, payload + 30))
            sendTelemetryFrame(MsgType::CMD_CHALLENGE, 0, payload, sizeof(payload));
    }

    bool pollLaptopCommand(LaptopCmdPacket& out_cmd) {
        if (sock_ < 0 || !key_ready_) return false;
        sockaddr_in src_addr{};
        socklen_t addr_len = sizeof(src_addr);
        // NMC2 | nonce16 | timestamp8 | sequence8 | legacy payload13 | HMAC32.
        uint8_t raw[128]{};
        const int len = recvfrom(sock_, raw, sizeof(raw), MSG_DONTWAIT,
            reinterpret_cast<sockaddr*>(&src_addr), &addr_len);
        if (len != 81 || std::memcmp(raw, "NMC2", 4) != 0 ||
            std::memcmp(raw + 4, nonce_, 16) != 0) return false;
        uint8_t tag[32]{};
        if (!mac(raw, 49, tag)) return false;
        uint8_t mismatch = 0;
        for (size_t i = 0; i < 32; ++i) mismatch |= tag[i] ^ raw[49+i];
        if (mismatch) return false;
        uint64_t timestamp = 0, seq = 0;
        std::memcpy(&timestamp, raw + 20, 8);
        std::memcpy(&seq, raw + 28, 8);
        const uint64_t now = static_cast<uint64_t>(esp_timer_get_time());
        if (timestamp > now || now - timestamp > cfg::kCmdWatchdogTimeoutUs || seq <= last_command_seq_) return false;
        std::memcpy(&out_cmd, raw + 36, sizeof(out_cmd));
        if (out_cmd.magic != 0xA5 || out_cmd.logging_state > 2 || out_cmd.surface_id > 5 ||
            (out_cmd.mode_cmd != 0 && out_cmd.mode_cmd != 1 && out_cmd.mode_cmd != 0xFF) ||
            (out_cmd.clear_estop != 0 && out_cmd.clear_estop != 0xA1) ||
            (out_cmd.clear_estop == 0xA1 && (out_cmd.logging_state != 2 ||
                out_cmd.target_v_left != 0 || out_cmd.target_v_right != 0)) ||
            !std::isfinite(out_cmd.target_v_left) || !std::isfinite(out_cmd.target_v_right) ||
            std::fabs(out_cmd.target_v_left) > cfg::kMaxWheelSpeedMps ||
            std::fabs(out_cmd.target_v_right) > cfg::kMaxWheelSpeedMps) return false;
        last_command_seq_ = seq;
        dest_addr_.sin_addr.s_addr = src_addr.sin_addr.s_addr;
        return true;
    }

    uint32_t txFrames() const noexcept { return tx_frames_; }
    uint32_t udpDrops() const noexcept { return udp_drops_; }

private:
    bool mac(const uint8_t* input, size_t len, uint8_t* out) const {
        const auto* md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
        return md && mbedtls_md_hmac(md, key_, sizeof(key_), input, len, out) == 0;
    }
    uint8_t key_[32]{}, nonce_[16]{};
    bool key_ready_{false};
    uint64_t last_command_seq_{0};
    int         sock_{-1};
    sockaddr_in dest_addr_{};
    uint16_t    tx_seq_{0};
    uint8_t     tx_buf_[1600]{};
    uint32_t    tx_frames_{0};
    uint32_t    udp_drops_{0};
};

} // namespace robot