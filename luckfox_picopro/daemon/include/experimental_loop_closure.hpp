#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <deque>
#include <optional>
#include "protocol_defs.hpp"

namespace neuma {
// Experimental ToF range-feature revisit detector. Candidate proposals only:
// a downward 8x8 sensor lacks enough geometry for trusted automatic closure.
class ExperimentalLoopClosure {
public:
    struct Candidate { uint64_t earlier_us, current_us; float rms_m, distance_m; };
    std::optional<Candidate> observe(const PosePayload& pose, const TofPayload& frame) {
        if (pose.slip_score > 0.3f) return {};
        Key key{}; key.pose=pose;
        unsigned valid=0;
        for (size_t i=0;i<64;++i) {
            if ((frame.status[i]==5 || frame.status[i]==9) && frame.dist_mm[i]>=20 && frame.dist_mm[i]<=2200) {
                key.features[i]=frame.dist_mm[i] * 0.001f; ++valid;
            }
        }
        if (valid < 40) return {};
        if (!keys_.empty() && std::hypot(pose.x-keys_.back().pose.x,pose.y-keys_.back().pose.y)<0.25f) return {};
        if (!keys_.empty()) travel_+=std::hypot(pose.x-keys_.back().pose.x,pose.y-keys_.back().pose.y);
        key.travel=travel_;
        std::optional<Candidate> best;
        for (const auto& old : keys_) {
            if (pose.timestamp_us <= old.pose.timestamp_us || pose.timestamp_us-old.pose.timestamp_us<30000000 ||
                travel_-old.travel<3.0f) continue;
            const float dist=std::hypot(pose.x-old.pose.x,pose.y-old.pose.y);
            const float heading=std::fabs(std::remainder(pose.yaw-old.pose.yaw,6.28318530718f));
            if (dist>1.0f || heading>0.35f) continue;
            float sq=0, sum=0, sum2=0; unsigned n=0;
            for (size_t i=0;i<64;++i) if (key.features[i]>0 && old.features[i]>0) {
                float d=key.features[i]-old.features[i]; sq+=d*d;
                sum+=old.features[i]; sum2+=old.features[i]*old.features[i]; ++n;
            }
            if (n<40 || sum2/n-(sum/n)*(sum/n)<0.0004f) continue; // reject featureless flat scans
            float rms=std::sqrt(sq/n);
            if (rms<0.03f && (!best || rms<best->rms_m))
                best=Candidate{old.pose.timestamp_us,pose.timestamp_us,rms,dist};
        }
        if (keys_.size()>=512) keys_.pop_front();
        keys_.push_back(key);
        return best;
    }
private:
    struct Key { PosePayload pose{}; std::array<float,64> features{}; float travel{0}; };
    std::deque<Key> keys_;
    float travel_{0};
};
}
