#include "vl53l8cx_platform.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_rom_sys.h"
#include "esp_attr.h"
#include "esp_log.h"

static const char *TAG = "VL53L8CX_SPI";

#define SPI_WRITE_MASK(x)   ((uint16_t)((x) | 0x8000U))
#define SPI_READ_MASK(x)    ((uint16_t)((x) & 0x7FFFU))

/*
 * ESP32-S3 GP-SPI2 hardware max transfer is 32,768 bytes (262,144 bits) including the 2-byte header.
 * Using 16,384 bytes (0x4000) sends each 32 KB firmware bank in two 16,386-byte DMA transfers.
 */
#define VL53L8CX_SPI_MAX_TX_SIZE  0x4000U
#define VL53L8CX_SPI_MAX_RX_SIZE  0x1000U

static WORD_ALIGNED_ATTR DRAM_ATTR uint8_t s_spi_tx_buf[VL53L8CX_SPI_MAX_TX_SIZE + 4];
static WORD_ALIGNED_ATTR DRAM_ATTR uint8_t s_spi_rx_buf[VL53L8CX_SPI_MAX_RX_SIZE + 4];

esp_err_t VL53L8CX_Platform_Init_SPI(
    VL53L8CX_Platform *p_platform,
    spi_host_device_t host,
    gpio_num_t mosi_pin,
    gpio_num_t miso_pin,
    gpio_num_t sclk_pin,
    gpio_num_t ncs_pin,
    gpio_num_t lpn_pin,
    gpio_num_t int_pin,
    gpio_num_t spi_i2c_n_pin,
    int clock_speed_hz)
{
    p_platform->address       = 0x52;
    p_platform->ncs_pin       = ncs_pin;
    p_platform->lpn_pin       = lpn_pin;
    p_platform->int_pin       = int_pin;
    p_platform->spi_i2c_n_pin = spi_i2c_n_pin;

    /* 1. Pre-drive NCS HIGH */
    if (ncs_pin != GPIO_NUM_NC) {
        gpio_set_direction(ncs_pin, GPIO_MODE_OUTPUT);
        gpio_set_level(ncs_pin, 1);
    }

    /* 2. Drive SPI_I2C_N HIGH to select SPI mode */
    if (spi_i2c_n_pin != GPIO_NUM_NC) {
        gpio_config_t io_conf = {
            .pin_bit_mask = (1ULL << spi_i2c_n_pin),
            .mode         = GPIO_MODE_OUTPUT,
            .pull_up_en   = GPIO_PULLUP_ENABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type    = GPIO_INTR_DISABLE
        };
        gpio_config(&io_conf);
        gpio_set_level(spi_i2c_n_pin, 1);
    }

    /* 3. Drive LPn HIGH to enable sensor communication */
    if (lpn_pin != GPIO_NUM_NC) {
        gpio_config_t io_conf = {
            .pin_bit_mask = (1ULL << lpn_pin),
            .mode         = GPIO_MODE_OUTPUT,
            .pull_up_en   = GPIO_PULLUP_ENABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type    = GPIO_INTR_DISABLE
        };
        gpio_config(&io_conf);
        gpio_set_level(lpn_pin, 1);
    }

    /* 4. Configure INT pin (Input with Pull-Up) */
    if (int_pin != GPIO_NUM_NC) {
        gpio_config_t io_conf = {
            .pin_bit_mask = (1ULL << int_pin),
            .mode         = GPIO_MODE_INPUT,
            .pull_up_en   = GPIO_PULLUP_ENABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type    = GPIO_INTR_DISABLE
        };
        gpio_config(&io_conf);
    }

    gpio_set_pull_mode(miso_pin, GPIO_PULLUP_ONLY);

    /* 5. Initialize SPI Bus */
    spi_bus_config_t buscfg = {
        .mosi_io_num     = mosi_pin,
        .miso_io_num     = miso_pin,
        .sclk_io_num     = sclk_pin,
        .quadwp_io_num   = -1,
        .quadhd_io_num   = -1,
        .max_transfer_sz = VL53L8CX_SPI_MAX_TX_SIZE + 8
    };
    esp_err_t ret = spi_bus_initialize(host, &buscfg, SPI_DMA_CH_AUTO);
    if (ret != ESP_OK && ret != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "Failed to init SPI bus: %s", esp_err_to_name(ret));
        return ret;
    }

    /* 6. Attach VL53L8CX in SPI Mode 3 (CPOL=1, CPHA=1) */
    spi_device_interface_config_t devcfg = {
        .clock_speed_hz   = clock_speed_hz,
        .mode             = 3,
        .spics_io_num     = ncs_pin,
        .queue_size       = 1,
        .cs_ena_pretrans  = 2,
        .cs_ena_posttrans = 2,
        .input_delay_ns   = 25,
        .flags            = 0
    };
    ret = spi_bus_add_device(host, &devcfg, &p_platform->spi_handle);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "Failed to add SPI device: %s", esp_err_to_name(ret));
        return ret;
    }

    /* Use gentle 5 mA slew rate so the breakout's level shifter never glitches on fast edges */
    gpio_set_drive_capability(mosi_pin, GPIO_DRIVE_CAP_0);
    gpio_set_drive_capability(sclk_pin, GPIO_DRIVE_CAP_0);
    gpio_set_drive_capability(ncs_pin,  GPIO_DRIVE_CAP_0);

    /* 7. Reset sequence and dummy read to park SCLK HIGH */
    VL53L8CX_Reset_Sensor(p_platform);

    uint8_t dummy = 0;
    VL53L8CX_RdByte(p_platform, 0x0000, &dummy);
    VL53L8CX_WaitMs(p_platform, 10);

    return ESP_OK;
}

uint8_t VL53L8CX_WrMulti(
    VL53L8CX_Platform *p_platform,
    uint16_t RegisterAddress,
    uint8_t *p_values,
    uint32_t size)
{
    uint32_t offset = 0;

    while (offset < size) {
        uint32_t chunk_len = (size - offset > VL53L8CX_SPI_MAX_TX_SIZE)
                             ? VL53L8CX_SPI_MAX_TX_SIZE
                             : (size - offset);

        uint16_t reg_w = SPI_WRITE_MASK(RegisterAddress + (uint16_t)offset);
        s_spi_tx_buf[0] = (uint8_t)(reg_w >> 8);
        s_spi_tx_buf[1] = (uint8_t)(reg_w & 0xFF);
        memcpy(&s_spi_tx_buf[2], &p_values[offset], chunk_len);

        spi_transaction_t t = {
            .length    = (chunk_len + 2) * 8,
            .tx_buffer = s_spi_tx_buf,
            .rx_buffer = NULL
        };

        esp_err_t err = spi_device_transmit(p_platform->spi_handle, &t);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "SPI Write failed at 0x%04X (len=%lu): %s",
                     RegisterAddress + (uint16_t)offset, (unsigned long)chunk_len, esp_err_to_name(err));
            return 1;
        }
        offset += chunk_len;
    }
    return 0;
}

uint8_t VL53L8CX_RdMulti(
    VL53L8CX_Platform *p_platform,
    uint16_t RegisterAddress,
    uint8_t *p_values,
    uint32_t size)
{
    uint32_t offset = 0;

    while (offset < size) {
        uint32_t chunk_len = (size - offset > VL53L8CX_SPI_MAX_RX_SIZE)
                             ? VL53L8CX_SPI_MAX_RX_SIZE
                             : (size - offset);

        uint16_t reg_r = SPI_READ_MASK(RegisterAddress + (uint16_t)offset);
        s_spi_tx_buf[0] = (uint8_t)(reg_r >> 8);
        s_spi_tx_buf[1] = (uint8_t)(reg_r & 0xFF);
        memset(&s_spi_tx_buf[2], 0x00, chunk_len);

        spi_transaction_t t = {
            .length    = (chunk_len + 2) * 8,
            .rxlength  = 0,
            .tx_buffer = s_spi_tx_buf,
            .rx_buffer = s_spi_rx_buf
        };

        esp_err_t err = spi_device_polling_transmit(p_platform->spi_handle, &t);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "SPI Read failed at 0x%04X", RegisterAddress + (uint16_t)offset);
            return 1;
        }

        memcpy(&p_values[offset], &s_spi_rx_buf[2], chunk_len);
        offset += chunk_len;
    }
    return 0;
}

uint8_t VL53L8CX_WrByte(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t value)
{
    return VL53L8CX_WrMulti(p_platform, RegisterAddress, &value, 1);
}

uint8_t VL53L8CX_RdByte(VL53L8CX_Platform *p_platform, uint16_t RegisterAddress, uint8_t *p_value)
{
    return VL53L8CX_RdMulti(p_platform, RegisterAddress, p_value, 1);
}

uint8_t VL53L8CX_Reset_Sensor(VL53L8CX_Platform *p_platform)
{
    if (p_platform->lpn_pin != GPIO_NUM_NC) {
        gpio_set_level(p_platform->lpn_pin, 0);
    }
    if (p_platform->spi_i2c_n_pin != GPIO_NUM_NC) {
        gpio_set_level(p_platform->spi_i2c_n_pin, 0);
    }
    VL53L8CX_WaitMs(p_platform, 50);

    if (p_platform->spi_i2c_n_pin != GPIO_NUM_NC) {
        gpio_set_level(p_platform->spi_i2c_n_pin, 1);
    }
    VL53L8CX_WaitMs(p_platform, 20);

    if (p_platform->lpn_pin != GPIO_NUM_NC) {
        gpio_set_level(p_platform->lpn_pin, 1);
    }
    VL53L8CX_WaitMs(p_platform, 100);
    return 0;
}

void VL53L8CX_SwapBuffer(uint8_t *buffer, uint16_t size)
{
    for (uint16_t i = 0; i < size; i += 4) {
        uint32_t tmp = ((uint32_t)buffer[i]     << 24) |
                       ((uint32_t)buffer[i + 1] << 16) |
                       ((uint32_t)buffer[i + 2] << 8)  |
                       ((uint32_t)buffer[i + 3]);
        memcpy(&buffer[i], &tmp, 4);
    }
}

uint8_t VL53L8CX_WaitMs(VL53L8CX_Platform *p_platform, uint32_t TimeMs)
{
    (void)p_platform;
    if (TimeMs >= portTICK_PERIOD_MS) {
        vTaskDelay(pdMS_TO_TICKS(TimeMs));
    } else {
        esp_rom_delay_us(TimeMs * 1000);
    }
    return 0;
}