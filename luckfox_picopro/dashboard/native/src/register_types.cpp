#include "neuma_grid.hpp"
#include <godot_cpp/classes/ref_counted.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/godot.hpp>
#include <godot_cpp/variant/packed_byte_array.hpp>
#include <godot_cpp/variant/packed_float32_array.hpp>
using namespace godot;

class NeumaNativeMesher : public RefCounted {
    GDCLASS(NeumaNativeMesher, RefCounted)
protected:
    static void _bind_methods() {
        ClassDB::bind_method(D_METHOD("corner_heights", "heights", "valid", "chunk_x", "chunk_y"),
                             &NeumaNativeMesher::corner_heights);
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
