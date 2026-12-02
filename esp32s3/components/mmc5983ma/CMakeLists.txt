idf_component_register(
    SRCS "mmc5983ma.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_i2c freertos robot_common
)