idf_component_register(
    SRCS "tb6612_motor.cpp"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_pcnt esp_driver_ledc esp_driver_gpio robot_common
)