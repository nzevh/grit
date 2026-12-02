idf_component_register(
    SRCS "ina226.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_i2c robot_common
)