#include <atomic>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <cerrno>
#include <poll.h>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <sstream>
#include <mutex>
#include <condition_variable>
#include <queue>
#include <string>
#include <termios.h>
#include <thread>
#include <unistd.h>
#include <pthread.h>
#include <sched.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

#include "protocol_defs.hpp"
#include "cobs_codec.hpp"
#include "npu_engine.hpp"
#include "terrain_mapper.hpp"

using namespace neuma;

static std::atomic<bool> g_running{true};

static void sig_handler(int) {
    g_running.store(false);
}

static inline float safe_num(float v) noexcept {
    return std::isfinite(v) ? v : 0.0f;
}

static void set_realtime_fifo_priority(int priority, const char* thread_name) {
    sched_param sch{};
    sch.sched_priority = priority;
    if (pthread_setschedparam(pthread_self(), SCHED_FIFO, &sch) == 0) {
        std::cout << "[RT] " << thread_name << " pinned to SCHED_FIFO priority " << priority << "\n";
    }
}

static bool dir_exists(const char* path) {
    struct stat sb{};
    return (stat(path, &sb) == 0 && S_ISDIR(sb.st_mode));
}

static void read_luckfox_system_health(float& cpu_load_pct, float& temp_c, float& free_ram_mb) {
    static uint64_t prev_total = 0, prev_idle = 0;
    std::ifstream fstat("/proc/stat");
    std::string cpu_lbl;
    uint64_t user = 0, nice = 0, sys = 0, idle = 0, iowait = 0, irq = 0, softirq = 0;
    if (fstat >> cpu_lbl >> user >> nice >> sys >> idle >> iowait >> irq >> softirq) {
        uint64_t total = user + nice + sys + idle + iowait + irq + softirq;
        uint64_t idle_total = idle + iowait;
        uint64_t diff_total = total - prev_total;
        uint64_t diff_idle  = idle_total - prev_idle;
        if (prev_total && total > prev_total && idle_total >= prev_idle && diff_idle <= diff_total) {
            cpu_load_pct = 100.0f * static_cast<float>(diff_total - diff_idle) / static_cast<float>(diff_total);
        }
        prev_total = total;
        prev_idle  = idle_total;
    }

    std::ifstream ftemp("/sys/class/thermal/thermal_zone0/temp");
    int millideg = 0;
    if (ftemp >> millideg) {
        temp_c = static_cast<float>(millideg) / 1000.0f;
    }

    std::ifstream fmem("/proc/meminfo");
    std::string key, unit;
    uint64_t val_kb = 0;
    std::string line;
    while (std::getline(fmem, line)) {
        std::istringstream fields(line);
        if (fields >> key >> val_kb >> unit && key == "MemAvailable:") {
            free_ram_mb = static_cast<float>(val_kb) / 1024.0f;
            break;
        }
    }
}

static int open_uart_921600(const char* dev_path) {
    int fd = open(dev_path, O_RDWR | O_NOCTTY | O_NONBLOCK);
    if (fd < 0) return -1;

    struct termios tty{};
    if (tcgetattr(fd, &tty) != 0) {
        close(fd);
        return -1;
    }

    cfmakeraw(&tty);
    cfsetispeed(&tty, B921600);
    cfsetospeed(&tty, B921600);

    tty.c_cflag |= (CLOCAL | CREAD | CS8);
    tty.c_cflag &= ~(PARENB | CSTOPB | CRTSCTS);
    tty.c_cc[VMIN]  = 0;
    tty.c_cc[VTIME] = 0;

    tcflush(fd, TCIOFLUSH);
    if (tcsetattr(fd, TCSANOW, &tty) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static void send_class_packet(int uart_fd, uint16_t& tx_seq, const ClassificationEvent& ev) {
    if (uart_fd < 0) return;
    ClassPayload payload{
        .window_timestamp_us = ev.timestamp_us,
        .class_id            = ev.class_id,
        .confidence          = ev.confidence
    };

    uint8_t raw[3 + sizeof(ClassPayload) + 2];
    raw[0] = static_cast<uint8_t>(MsgType::CLASS);
    uint16_t seq = tx_seq++;
    std::memcpy(&raw[1], &seq, 2);
    std::memcpy(&raw[3], &payload, sizeof(payload));
    uint16_t crc = CobsCodec::crc16Ccitt(raw, 3 + sizeof(ClassPayload));
    std::memcpy(&raw[3 + sizeof(ClassPayload)], &crc, 2);

    uint8_t encoded[64];
    size_t enc_len = CobsCodec::encodeWithDelimiter(raw, sizeof(raw), encoded, sizeof(encoded));
    if (enc_len > 0) {
        size_t offset = 0;
        while (offset < enc_len) {
            ssize_t written = write(uart_fd, encoded + offset, enc_len - offset);
            if (written > 0) { offset += static_cast<size_t>(written); continue; }
            if (written < 0 && errno == EINTR) continue;
            if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                pollfd pfd{uart_fd, POLLOUT, 0};
                if (poll(&pfd, 1, 10) > 0 && (pfd.revents & POLLOUT)) continue;
            }
            std::cerr << "[UART] CLASS transmission failed\n";
            // Delimit partial frame if possible; next receiver frame recovers.
            const uint8_t delimiter = 0;
            (void)write(uart_fd, &delimiter, 1);
            break;
        }
    }
}

static void run_self_test(NpuEngine& npu, TerrainMapper& mapper, const std::string& out_dir) {
    std::cout << "[SELF-TEST] Simulating straight 1.6m traversal with a ramp...\n";
    float total_infer_ms = 0.0f;
    int infer_count = 0;

    for (int step = 0; step < 400; ++step) {
        uint64_t ts_us = static_cast<uint64_t>(step) * 10000ULL;
        float t = step * 0.01f;

        PosePayload p{};
        p.timestamp_us = ts_us;
        p.x = 0.4f * t;
        p.y = 0.0f;
        p.z = (p.x > 0.5f && p.x < 1.2f) ? (p.x - 0.5f) * 0.15f : 0.0f;
        p.yaw   = 0.0f;
        p.pitch = (p.x > 0.5f && p.x < 1.2f) ? 0.15f : 0.0f;
        p.roll  = 0.0f;
        p.speed = 0.4f;
        p.slip_score = 0.05f;
        mapper.ingestPose(p);

        if (step % 6 == 0) {
            WindowPayload win{};
            win.timestamp_us = ts_us;
            int8_t amp = (p.x < 0.8f) ? 8 : 45;
            for (int i = 0; i < 256; ++i) {
                win.data[0][i] = (i & 1) ? amp : -amp;
                win.data[1][i] = (i & 2) ? amp : -amp;
                win.data[2][i] = amp;
                win.data[3][i] = 15;
                win.data[4][i] = 10;
                win.data[5][i] = 4;   // |omega_z| steering rate
            }
            ClassificationEvent ev{};
            if (npu.infer(win, ev)) {
                total_infer_ms += ev.infer_time_ms;
                infer_count++;
                try { mapper.ingestClassification(ev); }
                catch (const std::exception& e) { std::cerr << "[MAP] " << e.what() << '\n'; g_running.store(false); break; }
            }

            TofPayload tof{};
            tof.timestamp_us = ts_us;
            for (int z = 0; z < 64; ++z) {
                tof.dist_mm[z] = 245;
                tof.status[z]  = 5;
            }
            tof.us100_mm = (p.x > 1.3f) ? 280 : 1800;
            tof.us100_temp_c = 26;
            mapper.ingestTofAndUltrasonic(tof);
        }
    }

    std::cout << "[SELF-TEST] Mean NPU Inference Latency: "
              << (infer_count > 0 ? total_infer_ms / infer_count : 0.0f) << " ms/window\n";
    mapper.exportPlyAndCsv(mapper.missionPath() + "/neuma_map_raw", false);
    mapper.applyReturnToStartCorrection(1.6f, 0.0f, 0.0f);
    mapper.exportPlyAndCsv(out_dir + "/neuma_map_corrected", true);
}

int main(int argc, char** argv) {
    std::signal(SIGINT, sig_handler);
    std::signal(SIGTERM, sig_handler);

    std::string uart_dev    = "/dev/ttyS3";
    std::string model_path  = "/root/neuma/terrain_cnn_rv1106.rknn";
    std::string out_dir     = dir_exists("/mnt/sdcard/neuma_maps") ? "/mnt/sdcard/neuma_maps" : "/root/neuma/maps";
    std::string laptop_ip   = "172.32.0.100";
    uint16_t    laptop_port = 9998;
    bool        self_test   = false;
    MapperConfig mapper_cfg{};

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--uart" && i + 1 < argc)      uart_dev   = argv[++i];
        if (arg == "--model" && i + 1 < argc)     model_path = argv[++i];
        if (arg == "--out" && i + 1 < argc)       out_dir    = argv[++i];
        if (arg == "--laptop-ip" && i + 1 < argc) laptop_ip  = argv[++i];
        if (arg == "--experimental-loop-closure") mapper_cfg.experimental_loop_closure = true;
        if (arg == "--self-test")                 self_test  = true;
    }

#if !ENABLE_RKNPU2
    if (!self_test) {
        std::cerr << "[FATAL] Host mock is synthetic; use --self-test, not live hardware.\n";
        return 1;
    }
#endif
    const bool saving_to_sdcard = (out_dir.find("/mnt/sdcard") != std::string::npos);
    std::cout << "[STORAGE] Output Dir: " << out_dir
              << (saving_to_sdcard ? " (microSD Card - 5s tile flush enabled)\n"
                                   : " (SPI NAND fallback - limited free space; use microSD for long missions)\n");

    NpuEngine npu;
    if (!npu.init(model_path)) {
        std::cerr << "[FATAL] Failed to initialize NPU engine.\n";
        return 1;
    }

    TerrainMapper mapper(mapper_cfg, out_dir);
    if (self_test) {
        run_self_test(npu, mapper, mapper.missionPath());
        return 0;
    }

    int uart_fd = open_uart_921600(uart_dev.c_str());
    if (uart_fd < 0) {
        std::cerr << "[FATAL] Could not open " << uart_dev << "\n";
        return 1;
    } else {
        std::cout << "[UART] Listening on " << uart_dev << " @ 921600 baud (COBS + CRC16)\n";
    }

    // Non-blocking UDP socket for streaming live telemetry & 5cm voxel deltas over USB RNDIS
    int udp_sock = socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in dest_addr{};
    dest_addr.sin_family = AF_INET;
    dest_addr.sin_port   = htons(laptop_port);
    if (udp_sock < 0 || inet_aton(laptop_ip.c_str(), &dest_addr.sin_addr) == 0) {
        std::cerr << "[FATAL] Invalid UDP socket or laptop IPv4 address\n";
        if (udp_sock >= 0) close(udp_sock);
        close(uart_fd);
        return 1;
    }

    std::mutex win_mutex;
    std::condition_variable win_cv;
    std::queue<WindowPayload> win_queue;

    std::mutex state_mutex;
    ClassificationEvent latest_ev{};
    PosePayload         latest_pose{};
    SysDiagPayload      latest_esp_diag{};
    using Clock = std::chrono::steady_clock;
    Clock::time_point last_pose_rx{}, last_npu_result{};
    auto is_fresh = [](Clock::time_point t) {
        return t != Clock::time_point{} && Clock::now() - t <= std::chrono::milliseconds(500);
    };

    uint16_t tx_seq = 0, last_rx_seq = 0;
    bool have_rx_seq = false;
    uint64_t last_pose_ts = 0;
    std::atomic<uint32_t> uart_missing_estimate{0}, uart_reordered{0};
    std::atomic<uint32_t> window_queue_drops{0}, udp_send_drops{0};
    std::atomic<uint32_t> crc_drops{0}, rx_windows{0}, rx_poses{0}, rx_tofs{0}, rx_diags{0};

    // Thread 2: NPU Inference Worker (SCHED_FIFO Priority 75)
    std::thread npu_thread([&]() {
        set_realtime_fifo_priority(75, "NpuWorkerThread");
        while (g_running.load()) {
            WindowPayload win{};
            {
                std::unique_lock<std::mutex> lk(win_mutex);
                win_cv.wait_for(lk, std::chrono::milliseconds(50), [&] {
                    return !win_queue.empty() || !g_running.load();
                });
                if (!g_running.load() && win_queue.empty()) break;
                if (win_queue.empty()) continue;
                win = win_queue.front();
                win_queue.pop();
            }

            ClassificationEvent ev{};
            if (npu.infer(win, ev)) {
                send_class_packet(uart_fd, tx_seq, ev);
                try { mapper.ingestClassification(ev); }
                catch (const std::exception& e) { std::cerr << "[MAP] " << e.what() << '\n'; g_running.store(false); break; }
                std::lock_guard<std::mutex> lk(state_mutex);
                latest_ev = ev;
                last_npu_result = Clock::now();
            }
        }
    });

    // Thread 3: Live 10 Hz RNDIS Telemetry Broadcaster & Periodic Map Exporter (SCHED_FIFO Priority 60)
    std::thread export_thread([&]() {
        set_realtime_fifo_priority(60, "TelemetryAndMapThread");
        auto last_file_export = std::chrono::steady_clock::now();

        while (g_running.load()) {
            usleep(100000); // 10 Hz
            float lf_cpu = NAN, lf_temp = NAN, lf_ram = NAN;
            read_luckfox_system_health(lf_cpu, lf_temp, lf_ram);

            ClassificationEvent ev_copy{};
            PosePayload         pose_copy{};
            SysDiagPayload      diag_copy{};
            bool pose_fresh = false, npu_fresh = false;
            {
                std::lock_guard<std::mutex> lk(state_mutex);
                ev_copy   = latest_ev;
                pose_copy = latest_pose;
                diag_copy = latest_esp_diag;
                pose_fresh = is_fresh(last_pose_rx);
                npu_fresh = is_fresh(last_npu_result);
            }

            auto deltas = mapper.popDirtyCells(32);

            if (udp_sock >= 0) {
                std::ostringstream ss;
                ss << "{\"type\":\"neuma_dual_telemetry\","
                   << "\"mission_id\":\"" << std::filesystem::path(mapper.missionPath()).filename().string() << "\","
                   << "\"pose_fresh\":" << (pose_fresh ? "true" : "false") << ","
                   << "\"npu_fresh\":" << (npu_fresh ? "true" : "false") << ","
                   << "\"npu_class\":" << static_cast<int>(ev_copy.class_id) << ","
                   << "\"npu_conf\":" << safe_num(ev_copy.confidence) << ","
                   << "\"npu_ms\":" << safe_num(ev_copy.infer_time_ms) << ","
                   << "\"probs\":[" << safe_num(ev_copy.probs[0]) << "," << safe_num(ev_copy.probs[1]) << ","
                   << safe_num(ev_copy.probs[2]) << "," << safe_num(ev_copy.probs[3]) << ","
                   << safe_num(ev_copy.probs[4]) << "],"
                   << "\"lf_cpu\":" << (std::isfinite(lf_cpu) ? std::to_string(lf_cpu) : "null") << ","
                   << "\"lf_temp\":" << (std::isfinite(lf_temp) ? std::to_string(lf_temp) : "null") << ","
                   << "\"lf_ram_mb\":" << (std::isfinite(lf_ram) ? std::to_string(lf_ram) : "null") << ","
                   << "\"rx_win\":" << rx_windows.load() << ","
                   << "\"rx_pose\":" << rx_poses.load() << ","
                   << "\"rx_tof\":" << rx_tofs.load() << ","
                   << "\"rx_diag\":" << rx_diags.load() << ","
                   << "\"crc_drops\":" << crc_drops.load() << ","
                   << "\"mapped_cells\":" << mapper.mappedCellCount() << ","
                   << "\"map_tiles\":" << mapper.tileCount() << ","
                   << "\"wheel_cells\":" << mapper.wheelCrossedCount() << ","
                   << "\"z_drift\":" << safe_num(mapper.zDriftOffsetM()) << ","
                   << "\"x\":" << safe_num(pose_copy.x) << ","
                   << "\"y\":" << safe_num(pose_copy.y) << ","
                   << "\"z\":" << safe_num(pose_copy.z) << ","
                   << "\"yaw\":" << safe_num(pose_copy.yaw) << ","
                   << "\"pitch\":" << safe_num(pose_copy.pitch) << ","
                   << "\"roll\":" << safe_num(pose_copy.roll) << ","
                   << "\"mode2\":" << static_cast<int>(diag_copy.mode_live_mapping) << ","
                   << "\"run_state\":" << static_cast<int>(diag_copy.run_state) << ","
                   << "\"surf_id\":" << static_cast<int>(diag_copy.active_surface_id) << ","
                   << "\"num_wheels\":" << static_cast<int>(diag_copy.num_wheels) << ","
                   << "\"ina_mask\":" << static_cast<int>(diag_copy.ina_online_mask) << ","
                   << "\"batt_v\":" << safe_num(diag_copy.batt_volts) << ","
                   << "\"ina_amps\":[" << safe_num(diag_copy.ina_amps[0]) << ","
                                       << safe_num(diag_copy.ina_amps[1]) << ","
                                       << safe_num(diag_copy.ina_amps[2]) << ","
                                       << safe_num(diag_copy.ina_amps[3]) << "],"
                   << "\"cur_ema\":" << safe_num(diag_copy.current_ema_amps) << ","
                   << "\"power_w\":" << safe_num(diag_copy.power_watts) << ","
                   << "\"pcnt\":[" << diag_copy.pcnt_total[0] << ","
                                   << diag_copy.pcnt_total[1] << ","
                                   << diag_copy.pcnt_total[2] << ","
                                   << diag_copy.pcnt_total[3] << "],"
                   << "\"v_wheels\":[" << safe_num(diag_copy.v_wheel_m_s[0]) << ","
                                       << safe_num(diag_copy.v_wheel_m_s[1]) << ","
                                       << safe_num(diag_copy.v_wheel_m_s[2]) << ","
                                       << safe_num(diag_copy.v_wheel_m_s[3]) << "],"
                   << "\"v_tgt_l\":" << safe_num(diag_copy.v_target_left_m_s) << ","
                   << "\"v_tgt_r\":" << safe_num(diag_copy.v_target_right_m_s) << ","
                   << "\"pwm\":[" << safe_num(diag_copy.pwm_pct[0]) << ","
                                  << safe_num(diag_copy.pwm_pct[1]) << ","
                                  << safe_num(diag_copy.pwm_pct[2]) << ","
                                  << safe_num(diag_copy.pwm_pct[3]) << "],"
                   << "\"rms_g\":" << safe_num(diag_copy.accel_rms_g) << ","
                   << "\"imu_temp\":" << safe_num(diag_copy.imu_temp_c) << ","
                   << "\"cue_yaw\":" << safe_num(diag_copy.slip_yaw_cue) << ","
                   << "\"cue_cur\":" << safe_num(diag_copy.slip_cur_cue) << ","
                   << "\"cue_vib\":" << safe_num(diag_copy.slip_vib_cue) << ","
                   << "\"slip\":" << safe_num(diag_copy.slip_score) << ","
                   << "\"us100_mm\":" << diag_copy.us100_mm << ","
                   << "\"us100_temp\":" << static_cast<int>(diag_copy.us100_temp_c) << ","
                   << "\"rtt_us\":" << diag_copy.link_rtt_us << ","
                   << "\"imu_ovf\":" << diag_copy.imu_fifo_overflows << ","
                   << "\"i2c_err\":" << diag_copy.i2c_error_count << ","
                   << "\"sram_b\":" << diag_copy.free_sram_bytes << ","
                   << "\"psram_b\":" << diag_copy.free_psram_bytes << ","
                   << "\"dirty_drops\":" << mapper.dirtyDrops() << ","
                   << "\"uart_missing_estimate\":" << uart_missing_estimate.load() << ","
                   << "\"uart_reordered\":" << uart_reordered.load() << ","
                   << "\"window_queue_drops\":" << window_queue_drops.load() << ","
                   << "\"udp_send_drops\":" << udp_send_drops.load() << ","
                   << "\"cells\":[";
                for (size_t i = 0; i < deltas.size(); ++i) {
                    if (i > 0) ss << ",";
                    ss << "[" << deltas[i].gx << "," << deltas[i].gy << ","
                       << safe_num(deltas[i].height_m) << ","
                       << static_cast<int>(deltas[i].dominant_class) << ","
                       << safe_num(deltas[i].roughness_g) << ","
                       << safe_num(deltas[i].variance_m2) << ","
                       << static_cast<int>(deltas[i].confidence_pct) << ","
                       << static_cast<int>(deltas[i].flags) << "]";
                }
                ss << "]}";
                std::string json_str = ss.str();
                if (sendto(udp_sock, json_str.data(), json_str.size(), MSG_DONTWAIT,
                       reinterpret_cast<const sockaddr*>(&dest_addr), sizeof(dest_addr)) != static_cast<ssize_t>(json_str.size())) {
                    ++udp_send_drops;
                }
            }

            auto now = std::chrono::steady_clock::now();
            if (std::chrono::duration_cast<std::chrono::seconds>(now - last_file_export).count() >= 5) {
                last_file_export = now;
                std::cout << "[DAEMON] " << static_cast<int>(diag_copy.num_wheels) << "WD"
                          << " | WIN=" << rx_windows.load()
                          << " POSE=" << rx_poses.load()
                          << " TOF=" << rx_tofs.load()
                          << " MAPPED=" << mapper.mappedCellCount()
                          << " CRC_DROPS=" << crc_drops.load() << "\n";
                if (rx_poses.load() > 0 || rx_tofs.load() > 0) {
                    try {
                        mapper.flushMission();
                        if (std::filesystem::space(mapper.missionPath()).available < 32ULL * 1024 * 1024) {
                            std::cerr << "[MAP] Storage nearly full; closing mission\n";
                            g_running.store(false);
                        }
                    } catch (const std::exception& e) {
                        std::cerr << "[MAP] " << e.what() << '\n'; g_running.store(false);
                    }
                }
            }
        }
    });

    // Thread 1: High-Speed UART COBS Receiver (SCHED_FIFO Priority 85)
    set_realtime_fifo_priority(85, "UartLinkThread");

    uint8_t rx_frame[1800];
    size_t  rx_len = 0;
    bool discard_rx = false;
    uint8_t read_chunk[512];

    

    while (g_running.load()) {
        if (uart_fd >= 0) {
            ssize_t n = read(uart_fd, read_chunk, sizeof(read_chunk));
            if (n < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
                std::cerr << "[UART] Read failure; shutting down to preserve map\n";
                g_running.store(false);
                break;
            }
            for (ssize_t i = 0; i < n; ++i) {
                uint8_t b = read_chunk[i];
                if (b == 0x00) {
                    if (!discard_rx && rx_len >= 5) {
                        uint8_t decoded[1700];
                        size_t dec_len = CobsCodec::decode(rx_frame, rx_len, decoded, sizeof(decoded)); 

                        if (dec_len >= 5) {
                            uint16_t rx_crc = 0;
                            std::memcpy(&rx_crc, &decoded[dec_len - 2], 2);
                            if (rx_crc == CobsCodec::crc16Ccitt(decoded, dec_len - 2)) {
                                uint16_t seq = 0;
                                std::memcpy(&seq, decoded + 1, 2);
                                if (have_rx_seq) {
                                    const uint16_t d = static_cast<uint16_t>(seq - last_rx_seq);
                                    if (d == 0 || d >= 0x8000) ++uart_reordered;
                                    else { uart_missing_estimate += d - 1; last_rx_seq = seq; }
                                } else { have_rx_seq = true; last_rx_seq = seq; }
                                auto type = static_cast<MsgType>(decoded[0]);
                                const uint8_t* pl = &decoded[3];
                                const size_t pl_len = dec_len - 5;

                                if (type == MsgType::WINDOW && pl_len == sizeof(WindowPayload)) {
                                    WindowPayload w{};
                                    std::memcpy(&w, pl, sizeof(w));
                                    {
                                        std::lock_guard<std::mutex> lk(win_mutex);
                                        if (win_queue.size() >= 4) { win_queue.pop(); ++window_queue_drops; }
                                        win_queue.push(w);
                                    }
                                    win_cv.notify_one();
                                    rx_windows++;
                                } else if (type == MsgType::POSE && pl_len == sizeof(PosePayload)) {
                                    PosePayload p{};
                                    std::memcpy(&p, pl, sizeof(p));
                                    // A new MCU clock means a new pose frame. Do not fuse it
                                    // into an existing world map.
                                    if (last_pose_ts > p.timestamp_us && last_pose_ts - p.timestamp_us > 1000000) {
                                        std::cerr << "[MAP] ESP32 clock reset; closing mission without mixing coordinate frames\n";
                                        g_running.store(false);
                                        break;
                                    }
                                    if (p.timestamp_us <= last_pose_ts) { rx_len = 0; discard_rx = false; continue; }
                                    last_pose_ts = p.timestamp_us;
                                    try { mapper.ingestPose(p); }
                                    catch (const std::exception& e) { std::cerr << "[MAP] " << e.what() << '\n'; g_running.store(false); break; }
                                    {
                                        std::lock_guard<std::mutex> lk(state_mutex);
                                        if (std::isfinite(p.x) && std::isfinite(p.y) && std::isfinite(p.z) &&
                                            std::isfinite(p.yaw) && std::isfinite(p.pitch) && std::isfinite(p.roll)) {
                                            latest_pose = p;
                                            last_pose_rx = Clock::now();
                                        }
                                    }
                                    rx_poses++;
                                } else if (type == MsgType::TOF && pl_len == sizeof(TofPayload)) {
                                    TofPayload t{};
                                    std::memcpy(&t, pl, sizeof(t));
                                    try { mapper.ingestTofAndUltrasonic(t); }
                                    catch (const std::exception& e) { std::cerr << "[MAP] " << e.what() << '\n'; g_running.store(false); break; }
                                    rx_tofs++;
                                } else if (type == MsgType::SYS_DIAG && pl_len == sizeof(SysDiagPayload)) {
                                    std::lock_guard<std::mutex> lk(state_mutex);
                                    std::memcpy(&latest_esp_diag, pl, sizeof(SysDiagPayload));
                                    rx_diags++;
                                }
                            } else {
                                crc_drops++;
                            }
                        } else {
                            crc_drops++;
                        }
                    }
                    rx_len = 0;
                    discard_rx = false;
                } else {
                    if (discard_rx) continue;
                    if (rx_len < sizeof(rx_frame)) {
                        rx_frame[rx_len++] = b;
                    } else {
                        rx_len = 0;
                        discard_rx = true;
                        crc_drops++;
                    }
                }
            }
        }
        usleep(500);
    }

    npu_thread.join();
    export_thread.join();
    if (uart_fd >= 0) close(uart_fd);
    if (udp_sock >= 0) close(udp_sock);

    // An arbitrary shutdown is not evidence of a closed loop. Preserve raw map.
    bool exported = false;
    try { exported = mapper.exportPlyAndCsv(mapper.missionPath() + "/neuma_map_raw", false); }
    catch (const std::exception& e) { std::cerr << "[EXPORT] " << e.what() << '\n'; }
    sync();
    return exported ? 0 : 1;
}