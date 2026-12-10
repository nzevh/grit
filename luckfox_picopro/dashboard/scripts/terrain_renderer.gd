class_name NeumaTerrain
extends Node3D

const Grid = preload("res://scripts/terrain_grid.gd")
const Assets = preload("res://scripts/terrain_assets.gd")
var grid: NeumaGrid = Grid.new()
var chunks: Dictionary = {}
var mode := 0
var detail_enabled := true
var terrain_mat := StandardMaterial3D.new()
var detail_mat := StandardMaterial3D.new()
var detail_meshes: Array = []
var camera: Camera3D
var render_budget := 4
var native_mesher: Object

func chunk_corners(key: Vector2i) -> PackedFloat32Array:
	if native_mesher != null:
		return native_mesher.call("corner_heights", grid.heights, grid.valid, key.x, key.y)
	var out := PackedFloat32Array()
	for y in range(Grid.CHUNK+1):
		for x in range(Grid.CHUNK+1):
			out.append(grid.corner_height(key.x*Grid.CHUNK+x,key.y*Grid.CHUNK+y))
	return out

func _ready() -> void:
	if ClassDB.class_exists("NeumaNativeMesher"):
		native_mesher = ClassDB.instantiate("NeumaNativeMesher")
	terrain_mat.vertex_color_use_as_albedo = true
	terrain_mat.roughness = 0.92
	terrain_mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	detail_mat.vertex_color_use_as_albedo = true
	detail_mat.roughness = 0.89
	detail_mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	for cls in range(5):
		var variants: Array = []
		for v in range(3):
			variants.append(Assets.detail_mesh(cls, v))
		detail_meshes.append(variants)

func _process(_dt: float) -> void:
	var done := 0
	for key in grid.dirty.keys():
		grid.dirty.erase(key)
		build_chunk(key)
		done += 1
		if done >= render_budget:
			break

func reset() -> void:
	for node in chunks.values():
		remove_child(node)
		node.queue_free()
	chunks.clear()
	grid.reset()

func set_view(new_mode: int) -> void:
	mode = new_mode
	for key in chunks:
		grid.dirty[key] = true

func set_details(enabled: bool) -> void:
	detail_enabled = enabled
	for key in chunks:
		grid.dirty[key] = true

func cell_color(i: int) -> Color:
	var cls: int = Grid.category(grid.classes[i])
	match mode:
		1:
			return Assets.CLASS_COLORS[cls]
		2:
			return Color("#3552af").lerp(Color("#f8bb65"), clampf((grid.heights[i]+0.1)/0.5,0,1))
		3:
			return Color("#30ca98").lerp(Color("#f45f58"),clampf(grid.roughness[i]/0.45,0,1))
		4:
			return Color("#60666e") if is_nan(grid.variance[i]) else Color("#2886ac").lerp(Color("#e95a57"),clampf(grid.variance[i]/0.002,0,1))
	var tone: float = 0.93 + float((i * 37) % 17) / 140.0
	return Assets.COLORS[cls] * tone

func build_chunk(key: Vector2i) -> void:
	if chunks.has(key):
		var old: Node3D = chunks[key]
		remove_child(old)
		old.queue_free()
		chunks.erase(key)
	var root := Node3D.new()
	root.name = "Chunk_%d_%d" % [key.x,key.y]
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var groups: Dictionary = {}
	var count := 0
	var corners := chunk_corners(key)
	var base := Grid.world(key.x*Grid.CHUNK,key.y*Grid.CHUNK,0.0)
	root.position = base
	for y in range(key.y*Grid.CHUNK, (key.y+1)*Grid.CHUNK):
		for x in range(key.x*Grid.CHUNK, (key.x+1)*Grid.CHUNK):
			var i: int = y*Grid.DIM+x
			if not grid.valid[i]:
				continue
			count += 1
			var j := (y-key.y*Grid.CHUNK)*(Grid.CHUNK+1)+x-key.x*Grid.CHUNK
			var a := Grid.world(x,y,corners[j])-base
			var b := Grid.world(x+1,y,corners[j+1])-base
			var c := Grid.world(x+1,y+1,corners[j+Grid.CHUNK+2])-base
			var d := Grid.world(x,y+1,corners[j+Grid.CHUNK+1])-base
			var col := cell_color(i)
			Assets.tri(st,a,c,b,col)
			Assets.tri(st,a,d,c,col)
			var cls: int = Grid.category(grid.classes[i])
			if mode == 0 and detail_enabled and cls < 5:
				var variant: int = (x*17+y*11)%3
				var group := Vector2i(cls, variant)
				if not groups.has(group):
					groups[group] = []
				var normal := (b-a).cross(d-a).normalized()
				var rotation := Basis(Quaternion(Vector3.UP, normal)) * Basis(Vector3.UP, float((x*31+y*17)%360)*PI/180.0)
				groups[group].append(Transform3D(rotation,(a+b+c+d)*0.25))
	if count == 0:
		root.free()
		return
	st.generate_normals()
	var mesh := MeshInstance3D.new()
	mesh.mesh = st.commit()
	mesh.material_override = terrain_mat
	root.add_child(mesh)
	for group in groups:
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.mesh = detail_meshes[group.x][group.y]
		var transforms: Array = groups[group]
		mm.instance_count = transforms.size()
		for j in range(transforms.size()):
			mm.set_instance_transform(j,transforms[j])
		var inst := MultiMeshInstance3D.new()
		inst.multimesh = mm
		inst.material_override = detail_mat
		inst.visibility_range_end = 7.5
		root.add_child(inst)
	add_child(root)
	chunks[key] = root
