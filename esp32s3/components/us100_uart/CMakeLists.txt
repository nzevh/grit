idf_component_register(
    SRCS "us100_uart.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_uart esp_driver_gpio robot_common
)