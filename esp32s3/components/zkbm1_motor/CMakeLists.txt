idf_component_register(
    SRCS "zkbm1_motor.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_pcnt esp_driver_ledc esp_driver_gpio robot_common
)