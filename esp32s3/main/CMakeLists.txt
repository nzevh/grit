idf_component_register(
    SRCS "main.cpp"
    INCLUDE_DIRS "."
    REQUIRES
        robot_common
        icm42688_spi
        us100_uart
        ina226
        mmc5983ma
        tb6612_motor
        vl53l8cx
        nvs_flash
        spiffs
        esp_wifi
        esp_netif
        esp_event
        lwip
        esp_timer
        esp_driver_spi
        esp_driver_i2c
        esp_driver_uart
        esp_driver_gpio
        esp_driver_pcnt
        esp_driver_ledc
)