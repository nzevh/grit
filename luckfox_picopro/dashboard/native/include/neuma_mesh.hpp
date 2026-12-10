#pragma once
#include "neuma_grid.hpp"
#include <cmath>
#include <vector>

namespace neuma {
struct Vec3 {
    float x{}, y{}, z{};
    Vec3 operator+(Vec3 b) const { return {x+b.x,y+b.y,z+b.z}; }
    Vec3 operator-(Vec3 b) const { return {x-b.x,y-b.y,z-b.z}; }
    Vec3 operator*(float t) const { return {x*t,y*t,z*t}; }
};
inline Vec3 cross(Vec3 a, Vec3 b) { return {a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x}; }
inline Vec3 unit(Vec3 a) {
    const auto l=std::sqrt(a.x*a.x+a.y*a.y+a.z*a.z);
    return l>1e-12f ? a*(1.f/l):Vec3{0,1,0};
}
struct RGBA { float r,g,b,a; };
inline RGBA rgb(uint32_t hex) {
    return {float((hex>>16)&255)/255.f,float((hex>>8)&255)/255.f,float(hex&255)/255.f,1};
}
inline RGBA mix(RGBA a,RGBA b,float t) {
    t=std::clamp(t,0.f,1.f);
    return {a.r+(b.r-a.r)*t,a.g+(b.g-a.g)*t,a.b+(b.b-a.b)*t,a.a+(b.a-a.a)*t};
}
inline int category(uint8_t c) { return c<5?c:5; }
inline RGBA color(int i, int cls, float h,float r,float v,int mode) {
    constexpr uint32_t base[]={0xbbb7a9,0x464a4c,0xa48c66,0x587746,0x856f5a,0x737d85};
    constexpr uint32_t classes[]={0xe2e8f0,0x94a3b8,0xf59e0b,0x34d399,0xa78bfa,0x4b5563};
    switch(mode) {
        case 1:return rgb(classes[cls]);
        case 2:return mix(rgb(0x3552af),rgb(0xf8bb65),(h+.1f)/.5f);
        case 3:return mix(rgb(0x30ca98),rgb(0xf45f58),r/.45f);
        case 4:return std::isfinite(v)?mix(rgb(0x2886ac),rgb(0xe95a57),v/.002f):rgb(0x60666e);
        default: {auto c=rgb(base[cls]);float t=.93f+float((i*37)%17)/140.f;return {c.r*t,c.g*t,c.b*t,c.a*t};}
    }
}
struct Detail { int group; Vec3 position,normal; float angle; };
struct Column { Vec3 position; float height; RGBA color; };
struct MeshData {
    std::vector<Vec3> vertices,normals;
    std::vector<RGBA> colors;
    std::vector<float> classes;
    std::vector<int32_t> indices;
    std::vector<Detail> details;
    std::vector<Column> columns;
    int cells=0;
};
struct Input {std::span<const float> heights,roughness,variance;std::span<const uint8_t> valid,classes;};
inline std::optional<MeshData> mesh_chunk(Input in,int cx,int cy,int mode,bool voxels,bool details,float smooth) {
    const auto n=dimension*dimension;
    if(in.heights.size()!=n||in.roughness.size()!=n||in.variance.size()!=n||in.valid.size()!=n||in.classes.size()!=n||
       mode<0||mode>5||!std::isfinite(smooth)) return std::nullopt;
    auto corners=corner_heights(in.heights,in.valid,cx,cy);
    if(!corners) return std::nullopt;
    smooth=std::clamp(smooth,0.f,1.f);
    MeshData out;
    out.vertices.reserve(chunk*chunk*5);
    out.normals.reserve(chunk*chunk*5);
    out.colors.reserve(chunk*chunk*5);
    out.classes.reserve(chunk*chunk*5);
    out.indices.reserve(chunk*chunk*12);
    constexpr float s=.05f, pi=3.14159265358979323846f;
    for(int y=0;y<chunk;++y) for(int x=0;x<chunk;++x) {
        const int gx=cx*chunk+x,gy=cy*chunk+y,i=gy*dimension+gx,j=y*(chunk+1)+x;
        if(!in.valid[i]||!std::isfinite(in.heights[i])) continue;
        ++out.cells;
        const float h=in.heights[i];
        const int cls=category(in.classes[i]);
        const RGBA col=color(i,cls,h,in.roughness[i],in.variance[i],mode);
        const Vec3 a={x*s,(*corners)[j],-y*s},b={(x+1)*s,(*corners)[j+1],-y*s},
                   c={(x+1)*s,(*corners)[j+chunk+2],-(y+1)*s},d={x*s,(*corners)[j+chunk+1],-(y+1)*s};
        Vec3 center=(a+b+c+d)*.25f;
        center.y=h+(center.y-h)*smooth;
        if(voxels) {
            const float height=std::max(.005f,h+.15f);
            out.columns.push_back({{a.x+.025f,-.15f+height/2,a.z-.025f},height,col});
        } else if(mode==5) {
            out.vertices.insert(out.vertices.end(),{a,b,b,c,c,d,d,a});
        } else {
            // Clockwise winding in Godot. Normals point up for a flat cell.
            const Vec3 points[]={a,b,c,d,center};
            const int32_t base_index=static_cast<int32_t>(out.vertices.size());
            Vec3 normals[5]{};
            for(int k=0;k<4;++k) {
                const int next=(k+1)%4;
                const Vec3 face=cross(points[next]-points[k],center-points[k]);
                normals[k]=normals[k]+face; normals[next]=normals[next]+face; normals[4]=normals[4]+face;
                out.indices.insert(out.indices.end(),{base_index+k,base_index+4,base_index+next});
            }
            for(int k=0;k<5;++k) {
                out.vertices.push_back(points[k]);out.normals.push_back(unit(normals[k]));
                out.colors.push_back(col);out.classes.push_back(float(cls));
            }
            if(mode==0&&details&&cls<5) {
                const int variant=(gx*17+gy*11)%3;
                out.details.push_back({cls*3+variant,center,unit(cross(b-a,d-a)),float((gx*31+gy*17)%360)*pi/180.f});
            }
        }
    }
    return out;
}
}
