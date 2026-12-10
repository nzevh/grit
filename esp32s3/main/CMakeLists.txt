idf_component_register(
    SRCS "main.cpp"
    INCLUDE_DIRS "."
    REQUIRES
        robot_common
        icm42688_spi
        us100_uart
        ina226
        mmc5983ma
        zkbm1_motor
        vl53l8cx
        nvs_flash
        spiffs
        esp_wifi
        esp_netif
        esp_event
        lwip
        mbedtls
        esp_hw_support
        esp_timer
        esp_driver_spi
        esp_driver_i2c
        esp_driver_uart
        esp_driver_gpio
        esp_driver_pcnt
        esp_driver_ledc
)
# A missing/invalid local key keeps remote motion disabled. Never commit the key.
set(NEUMA_COMMAND_KEY_HEX "$ENV{NEUMA_COMMAND_KEY_HEX}")
string(LENGTH "${NEUMA_COMMAND_KEY_HEX}" NEUMA_KEY_LEN)
if(NEUMA_KEY_LEN EQUAL 64 AND NEUMA_COMMAND_KEY_HEX MATCHES "^[0-9a-fA-F]+$")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE NEUMA_COMMAND_KEY_HEX="${NEUMA_COMMAND_KEY_HEX}")
else()
    message(WARNING "NEUMA_COMMAND_KEY_HEX absent or invalid; remote commands disabled")
endif()
