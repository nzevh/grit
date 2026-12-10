#include "neuma_mesh.hpp"
#include <godot_cpp/classes/ref_counted.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/godot.hpp>
#include <godot_cpp/variant/packed_byte_array.hpp>
#include <godot_cpp/variant/packed_float32_array.hpp>
#include <godot_cpp/variant/packed_vector3_array.hpp>
#include <godot_cpp/variant/packed_vector2_array.hpp>
#include <godot_cpp/variant/packed_color_array.hpp>
#include <godot_cpp/variant/packed_int32_array.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/basis.hpp>
#include <godot_cpp/variant/quaternion.hpp>
using namespace godot;

class NeumaNativeMesher : public RefCounted {
    GDCLASS(NeumaNativeMesher, RefCounted)
protected:
    static void _bind_methods() {
        ClassDB::bind_method(D_METHOD("corner_heights", "heights", "valid", "chunk_x", "chunk_y"),
                             &NeumaNativeMesher::corner_heights);
        ClassDB::bind_method(D_METHOD("build_mesh", "heights", "roughness", "variance", "valid", "classes", "chunk_x", "chunk_y", "mode", "voxels", "details", "smooth"), &NeumaNativeMesher::build_mesh);
    }
public:
    PackedFloat32Array corner_heights(const PackedFloat32Array &h, const PackedByteArray &v,
                                      int x, int y) const {
        if (h.size() != neuma::dimension * neuma::dimension || v.size() != h.size() ||
            x < 0 || y < 0 || x >= neuma::dimension / neuma::chunk || y >= neuma::dimension / neuma::chunk)
            return {};
        auto result = neuma::corner_heights({h.ptr(), static_cast<size_t>(h.size())},
                                           {v.ptr(), static_cast<size_t>(v.size())}, x, y);
        PackedFloat32Array out;
        if (!result) return {};
        out.resize(result->size());
        std::copy(result->begin(), result->end(), out.ptrw());
        return out;
    }
    Dictionary build_mesh(const PackedFloat32Array &h,const PackedFloat32Array &r,const PackedFloat32Array &v,
                          const PackedByteArray &valid,const PackedByteArray &classes,int x,int y,int mode,
                          bool voxels,bool details,float smooth) const {
        auto m=neuma::mesh_chunk({{h.ptr(),size_t(h.size())},{r.ptr(),size_t(r.size())},{v.ptr(),size_t(v.size())},
          {valid.ptr(),size_t(valid.size())},{classes.ptr(),size_t(classes.size())}},x,y,mode,voxels,details,smooth);
        if(!m) return {};
        PackedVector3Array vertices,normals;
        PackedVector2Array uv2;
        PackedColorArray colors;
        PackedInt32Array indices;
        PackedFloat32Array column_data;
        Array detail_buffers;
        std::array<std::vector<float>,15> groups;
        vertices.resize(m->vertices.size()); normals.resize(m->normals.size());
        uv2.resize(m->classes.size());colors.resize(m->colors.size());indices.resize(m->indices.size());
        auto *vp=vertices.ptrw();auto *np=normals.ptrw();auto *uv=uv2.ptrw();auto *cp=colors.ptrw();
        for(size_t i=0;i<m->vertices.size();++i) {auto p=m->vertices[i];vp[i]=Vector3(p.x,p.y,p.z);}
        for(size_t i=0;i<m->normals.size();++i) {auto p=m->normals[i];np[i]=Vector3(p.x,p.y,p.z);}
        for(size_t i=0;i<m->classes.size();++i) uv[i]=Vector2(m->classes[i],0);
        for(size_t i=0;i<m->colors.size();++i) {auto c=m->colors[i];cp[i]=Color(c.r,c.g,c.b,c.a);}
        if(!m->indices.empty()) std::copy(m->indices.begin(),m->indices.end(),indices.ptrw());
        // RenderingServer MultiMesh 3D buffer: 3 rows of [basis xyz, origin].
        // All transform math is worker-side; no per-instance Godot calls on upload.
        for(auto d:m->details) {
            auto &buf=groups[d.group];
            const Vector3 up(0,1,0), normal(d.normal.x,d.normal.y,d.normal.z);
            const Basis basis=Basis(Quaternion(up,normal))*Basis(up,d.angle);
            const float pos[]={d.position.x,d.position.y,d.position.z};
            for(int row=0;row<3;++row) {
                for(int col=0;col<3;++col) buf.push_back(basis[row][col]);
                buf.push_back(pos[row]);
            }
        }
        for(const auto &group:groups) {
            PackedFloat32Array buf;buf.resize(group.size());
            if(!group.empty()) std::copy(group.begin(),group.end(),buf.ptrw());
            detail_buffers.append(buf);
        }
        column_data.resize(m->columns.size()*16);auto *kp=column_data.ptrw();
        for(auto c:m->columns) {
            const float record[]={1,0,0,c.position.x,0,c.height,0,c.position.y,0,0,1,c.position.z,c.color.r,c.color.g,c.color.b,c.color.a};
            std::copy(std::begin(record),std::end(record),kp);kp+=16;
        }
        Dictionary out;
        out["vertices"]=vertices;out["normals"]=normals;out["uv2"]=uv2;out["colors"]=colors;out["indices"]=indices;
        out["details"]=detail_buffers;out["columns"]=column_data;out["cells"]=m->cells;
        return out;
    }

};

void initialize_neuma(ModuleInitializationLevel level) {
    if (level == MODULE_INITIALIZATION_LEVEL_SCENE)
        ClassDB::register_class<NeumaNativeMesher>();
}
void uninitialize_neuma(ModuleInitializationLevel) {}
extern "C" GDExtensionBool GDE_EXPORT neuma_library_init(
    GDExtensionInterfaceGetProcAddress address, GDExtensionClassLibraryPtr library,
    GDExtensionInitialization *initialization) {
    GDExtensionBinding::InitObject init(address, library, initialization);
    init.register_initializer(initialize_neuma);
    init.register_terminator(uninitialize_neuma);
    init.set_minimum_library_initialization_level(MODULE_INITIALIZATION_LEVEL_SCENE);
    return init.init();
}
