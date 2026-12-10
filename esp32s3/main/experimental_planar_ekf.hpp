#pragma once
#include <algorithm>
#include <cmath>

namespace robot {
// Experimental 4-state planar EKF: x/y/yaw/gyro bias. Wheel differential
// yaw is an observation only when slip is low. No absolute position source.
class ExperimentalPlanarEkf {
public:
    void update(float dt, float v, float gyro_z, float wheel_yaw, float slip) {
        const float heading = q_[2] + 0.5f * (gyro_z - q_[3]) * dt;
        const float c = std::cos(heading), s = std::sin(heading);
        q_[0] += v * c * dt; q_[1] += v * s * dt;
        q_[2] = std::remainder(q_[2] + (gyro_z - q_[3]) * dt, 6.28318530718f);
        float f[4][4]{{1,0,-v*s*dt, v*s*dt*dt/2},
                      {0,1, v*c*dt,-v*c*dt*dt/2},
                      {0,0,1,-dt},{0,0,0,1}};
        float fp[4][4]{}, next[4][4]{};
        for (int i=0;i<4;++i) for(int j=0;j<4;++j)
            for(int k=0;k<4;++k) fp[i][j] += f[i][k]*p_[k][j];
        for (int i=0;i<4;++i) for(int j=0;j<4;++j)
            for(int k=0;k<4;++k) next[i][j] += fp[i][k]*f[j][k];
        // Provisional process noise: tune from measured runs before enabling.
        const float inflation = 1 + 8*std::clamp(slip,0.0f,1.0f);
        const float noise[4]{0.0025f*inflation,0.0025f*inflation,0.005f*inflation,0.00001f};
        for(int i=0;i<4;++i) next[i][i] += noise[i]*dt;
        for(int i=0;i<4;++i) for(int j=0;j<4;++j) p_[i][j]=next[i][j];
        if (slip >= 0.25f) return;
        // z = gyro - wheel yaw, h(q)=bias. Joseph covariance update.
        const float residual = gyro_z-wheel_yaw-q_[3];
        const float r = 0.04f;
        const float innovation = p_[3][3]+r;
        if (!std::isfinite(innovation) || innovation <= 0 || residual*residual > 9*innovation) return;
        float k[4], a[4][4]{}, ap[4][4]{}, joseph[4][4]{};
        for(int i=0;i<4;++i) { k[i]=p_[i][3]/innovation; q_[i]+=k[i]*residual; }
        q_[2]=std::remainder(q_[2],6.28318530718f);
        for(int i=0;i<4;++i) for(int j=0;j<4;++j) a[i][j]=(i==j?1.0f:0.0f)-(j==3?k[i]:0.0f);
        for(int i=0;i<4;++i) for(int j=0;j<4;++j) for(int l=0;l<4;++l) ap[i][j]+=a[i][l]*p_[l][j];
        for(int i=0;i<4;++i) for(int j=0;j<4;++j) {
            for(int l=0;l<4;++l) joseph[i][j]+=ap[i][l]*a[j][l];
            joseph[i][j]+=k[i]*r*k[j];
        }
        for(int i=0;i<4;++i) for(int j=0;j<4;++j) p_[i][j]=joseph[i][j];
    }
    float x() const { return q_[0]; }
    float y() const { return q_[1]; }
    float yaw() const { return q_[2]; }
private:
    float q_[4]{};
    float p_[4][4]{{0.01f,0,0,0},{0,0.01f,0,0},{0,0,0.05f,0},{0,0,0,0.01f}};
};
}
