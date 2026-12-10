#include "neuma_mesh.hpp"
#include <cassert>
#include <chrono>
#include <iostream>
#include <limits>
#include <numeric>
int main() {
    constexpr int n=neuma::dimension*neuma::dimension;
    std::vector<float> h(n,0),r(n,.15f),v(n,.0001f);
    std::vector<uint8_t> valid(n,0),classes(n,3);
    neuma::Input in{h,r,v,valid,classes};
    auto a=neuma::mesh_chunk(in,0,0,0,false,true,.8f);
    assert(a && a->cells==0 && a->vertices.empty());
    assert(!neuma::mesh_chunk(in,20,0,0,false,true,.8f));
    valid[0]=1;
    a=neuma::mesh_chunk(in,0,0,0,false,true,.8f);
    assert(a->cells==1&&a->vertices.size()==5&&a->indices.size()==12&&a->details.size()==1);
    for(auto p:a->normals) assert(std::abs(p.y-1.f)<.0001f);
    for(auto i:a->indices) assert(i>=0&&i<5);
    auto w=neuma::mesh_chunk(in,0,0,5,false,true,.8f);
    assert(w->vertices.size()==8&&w->indices.empty()&&w->details.empty());
    auto b=neuma::mesh_chunk(in,0,0,0,true,true,.8f);
    assert(b->columns.size()==1&&b->vertices.empty()&&b->details.empty());
    classes[0]=255;
    assert(neuma::mesh_chunk(in,0,0,0,false,true,.8f)->details.empty());
    // Boundary and smoothing correctness: adjacent chunk uses same world corner.
    valid[19]=valid[20]=1;h[19]=.1f;h[20]=.3f;
    auto left=neuma::mesh_chunk(in,0,0,0,false,true,0);
    auto right=neuma::mesh_chunk(in,1,0,0,false,true,1);
    assert(std::abs(left->vertices[6].y-right->vertices[0].y)<1e-6f);
    assert(std::abs(left->vertices[9].y-.1f)<1e-6f);
    // Full-grid deterministic benchmark, no GPU/engine overhead.
    for(int y=0;y<400;++y) for(int x=0;x<400;++x) {
        int i=y*400+x; valid[i]=1; classes[i]=(x/80)%5;
        h[i]=.05f*std::sin(x*.08f)*std::cos(y*.05f);
    }
    using clock=std::chrono::steady_clock;
    std::vector<double> trials;
    for(int rep=0;rep<7;++rep) {
        size_t cells=0,vertices=0,triangles=0,details=0;
        auto start=clock::now();
        for(int cy=0;cy<20;++cy) for(int cx=0;cx<20;++cx) {
            auto m=neuma::mesh_chunk(in,cx,cy,0,false,true,.8f);
            cells+=m->cells;vertices+=m->vertices.size();triangles+=m->indices.size()/3;details+=m->details.size();
        }
        auto ms=std::chrono::duration<double,std::milli>(clock::now()-start).count();
        assert(cells==160000&&vertices==800000&&triangles==640000&&details==160000);
        trials.push_back(ms);
    }
    std::sort(trials.begin(),trials.end());
    std::cout<<"PASS: empty, boundary, smoothing, normals, indices, class, wire, voxels; full grid 160000 cells, 800000 vertices, 640000 triangles, 160000 details\n";
    std::cout<<"C++ CPU-only full-grid build median "<<trials[3]<<" ms, min "<<trials.front()<<" ms, max "<<trials.back()<<" ms (7 runs)\n";
}
