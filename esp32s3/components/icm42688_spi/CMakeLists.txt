idf_component_register(
    SRCS "icm42688_spi.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_spi esp_driver_gpio esp_timer freertos robot_common
)