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
var realistic_mat := ShaderMaterial.new()
var wire_mat := StandardMaterial3D.new()
var voxels := false
var smooth_enabled := true
var smooth_strength := 0.8
var quality := 0
var voxel_mesh := BoxMesh.new()
var lod_timer := 0.0
var corner_worker := Thread.new()
const MAX_BATCH := 8
const UPLOAD_BUDGET_USEC := 3500
var pending_keys: Array = []
var ready_chunks: Array = []
var native_enabled := false
var completed_chunks := 0
var native_batches := 0
var worker_usec := 0
var upload_usec := 0
var generation := 0
var pending_generation := -1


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
		native_enabled = native_mesher != null and native_mesher.has_method("build_mesh")
	realistic_mat.shader = preload("res://scripts/terrain_pbr.gdshader")
	var material_maps := preload("res://scripts/terrain_materials.gd").build()
	for parameter in material_maps:
		realistic_mat.set_shader_parameter(parameter,material_maps[parameter])
	wire_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	wire_mat.albedo_color = Color("#4db380")
	voxel_mesh.size = Vector3(Grid.CELL,1,Grid.CELL)
	terrain_mat.vertex_color_use_as_albedo = true
	terrain_mat.roughness = 0.92
	terrain_mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	detail_mat.vertex_color_use_as_albedo = true
	detail_mat.roughness = 0.89
	detail_mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	for cls in range(5):
		var variants: Array = []
		for v in range(3):
			variants.append([Assets.detail_mesh(cls, v, 0),Assets.detail_mesh(cls, v, 1)])
		detail_meshes.append(variants)

func build_batch(mesher: Object, keys: Array, heights: PackedFloat32Array, roughness: PackedFloat32Array, variance: PackedFloat32Array, valid: PackedByteArray, classes: PackedByteArray, render_mode: int, as_voxels: bool, details: bool, smooth: float) -> Dictionary:
	# No SceneTree calls: all data is immutable for this job.
	var start := Time.get_ticks_usec()
	var results := []
	for key in keys:
		results.append([key, mesher.call("build_mesh",heights,roughness,variance,valid,classes,key.x,key.y,render_mode,as_voxels,details,smooth)])
	return {"results": results, "usec": Time.get_ticks_usec()-start}

func _process(dt: float) -> void:
	if corner_worker.is_started() and not corner_worker.is_alive():
		var batch: Dictionary = corner_worker.wait_to_finish()
		native_batches += 1
		worker_usec += int(batch.get("usec",0))
		if pending_generation == generation:
			ready_chunks.append_array(batch.get("results",[]))
		pending_keys.clear()
	var start := Time.get_ticks_usec()
	var done := 0
	while not ready_chunks.is_empty() and done < render_budget:
		var item: Array = ready_chunks.pop_front()
		# A later telemetry delta leaves the key dirty. Publish this coherent
		# snapshot for progress; a newer snapshot will replace it next batch.
		if item[1].is_empty():
			grid.dirty[item[0]] = true
			native_enabled = false
		else:
			upload_native_chunk(item[0],item[1])
		completed_chunks += 1
		done += 1
		if Time.get_ticks_usec()-start >= UPLOAD_BUDGET_USEC: break
	if done:
		upload_usec += Time.get_ticks_usec()-start
	if native_enabled and not corner_worker.is_started() and ready_chunks.is_empty() and not grid.dirty.is_empty():
		pending_keys = grid.dirty.keys().slice(0,MAX_BATCH)
		for key in pending_keys: grid.dirty.erase(key)
		pending_generation = generation
		var error := corner_worker.start(build_batch.bind(native_mesher,pending_keys.duplicate(),grid.heights,grid.roughness,grid.variance,grid.valid,grid.classes,mode,voxels,detail_enabled,smooth_strength if smooth_enabled else 0.0))
		if error != OK:
			for key in pending_keys: grid.dirty[key] = true
			pending_keys.clear()
			native_enabled = false
	elif not native_enabled:
		var fallback_start := Time.get_ticks_usec()
		for key in grid.dirty.keys():
			grid.dirty.erase(key)
			build_chunk(key)
			completed_chunks += 1
			done += 1
			if done >= render_budget or Time.get_ticks_usec()-start >= UPLOAD_BUDGET_USEC: break
		upload_usec += Time.get_ticks_usec()-fallback_start
	lod_timer += dt
	if lod_timer >= 0.3:
		lod_timer = 0
		update_lod()

func pending_count() -> int:
	return grid.dirty.size()+pending_keys.size()+ready_chunks.size()

func idle() -> bool:
	return grid.dirty.is_empty() and not corner_worker.is_started() and ready_chunks.is_empty()

func rebuild_settings() -> void:
	# In-flight results use the old render settings, so invalidate and requeue.
	generation += 1
	for key in pending_keys: grid.dirty[key] = true
	for item in ready_chunks: grid.dirty[item[0]] = true
	ready_chunks.clear()
	for key in chunks: grid.dirty[key] = true

func _exit_tree() -> void:
	if corner_worker.is_started(): corner_worker.wait_to_finish()

func update_lod() -> void:
	if camera == null: return
	for root in chunks.values():
		var distance: float = camera.global_position.distance_to(root.global_position+Vector3(0.5,0,-0.5))
		for child in root.get_children():
			if child is MultiMeshInstance3D and child.has_meta("detail_group"):
				var group: Vector2i = child.get_meta("detail_group")
				var lod := 1 if quality == 1 or distance > 3.0 else 0
				child.visible = quality != 2 and distance < (7.5 if quality == 0 else 4.0)
				child.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_ON if lod == 0 else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
				var target: Mesh = detail_meshes[group.x][group.y][lod]
				if child.multimesh.mesh != target: child.multimesh.mesh = target

func set_quality(q: int) -> void:
	quality = clampi(q,0,2)
	update_lod()

func set_smoothing_enabled(on: bool) -> void:
	smooth_enabled = on
	rebuild_settings()

func set_smoothing(value: float) -> void:
	smooth_strength = clampf(value,0,1)
	rebuild_settings()

func set_voxels(on: bool) -> void:
	voxels = on
	rebuild_settings()

func reset() -> void:
	generation += 1
	pending_keys.clear()
	ready_chunks.clear()
	for node in chunks.values():
		remove_child(node)
		node.queue_free()
	chunks.clear()
	grid.reset()

func set_view(new_mode: int) -> void:
	mode = clampi(new_mode,0,5)
	rebuild_settings()

func set_details(enabled: bool) -> void:
	detail_enabled = enabled
	rebuild_settings()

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

func build_chunk(key: Vector2i, prepared := PackedFloat32Array()) -> void:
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
	var wire := ImmediateMesh.new()
	if mode == 5: wire.surface_begin(Mesh.PRIMITIVE_LINES,wire_mat)
	var corners := prepared if prepared.size() == 441 else chunk_corners(key)
	var columns: Array[Transform3D] = []
	var column_colors: Array[Color] = []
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
			var cls: int = Grid.category(grid.classes[i])
			st.set_uv2(Vector2(cls,0))
			if mode == 5:
				for point in [a,b,b,c,c,d,d,a]: wire.surface_add_vertex(point)
			else:
				var center := (a+b+c+d)*0.25
				center.y = lerpf(grid.heights[i],center.y,smooth_strength if smooth_enabled else 0.0)
				Assets.tri(st,a,center,b,col)
				Assets.tri(st,b,center,c,col)
				Assets.tri(st,c,center,d,col)
				Assets.tri(st,d,center,a,col)
			if voxels:
				var h := maxf(0.005,grid.heights[i]+0.15)
				columns.append(Transform3D(Basis.from_scale(Vector3(1,h,1)),Vector3(a.x+0.025,-0.15+h/2,a.z-0.025)))
				column_colors.append(col)
			if mode == 0 and detail_enabled and not voxels and cls < 5:
				var variant: int = (x*17+y*11)%3
				var group := Vector2i(cls, variant)
				if not groups.has(group):
					groups[group] = []
				var normal := (b-a).cross(d-a).normalized()
				var rotation := Basis(Quaternion(Vector3.UP, normal)) * Basis(Vector3.UP, float((x*31+y*17)%360)*PI/180.0)
				var position := (a+b+c+d)*0.25
				position.y = lerpf(grid.heights[i],position.y,smooth_strength if smooth_enabled else 0.0)
				groups[group].append(Transform3D(rotation,position))
	if count == 0:
		root.free()
		return
	var mesh := MeshInstance3D.new()
	if voxels:
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.use_colors = true
		mm.mesh = voxel_mesh
		mm.instance_count = columns.size()
		for i in range(columns.size()):
			mm.set_instance_transform(i,columns[i])
			mm.set_instance_color(i,column_colors[i])
		var instance := MultiMeshInstance3D.new()
		instance.multimesh = mm
		instance.material_override = terrain_mat
		root.add_child(instance)
		mesh.free()
	elif mode == 5:
		wire.surface_end()
		mesh.mesh = wire
		root.add_child(mesh)
	else:
		st.generate_normals()
		mesh.mesh = st.commit()
		mesh.material_override = realistic_mat if mode == 0 else terrain_mat
		root.add_child(mesh)
	for group in groups:
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.mesh = detail_meshes[group.x][group.y][0]
		var transforms: Array = groups[group]
		mm.instance_count = transforms.size()
		for j in range(transforms.size()):
			mm.set_instance_transform(j,transforms[j])
		var inst := MultiMeshInstance3D.new()
		inst.multimesh = mm
		inst.material_override = detail_mat
		inst.set_meta("detail_group",group)
		inst.visible = quality != 2
		inst.visibility_range_end = 8.5
		root.add_child(inst)
	add_child(root)
	chunks[key] = root

func upload_native_chunk(key: Vector2i,data: Dictionary) -> void:
	var old: Node3D = chunks.get(key)
	if int(data["cells"]) == 0:
		if old != null:
			remove_child(old)
			old.queue_free()
			chunks.erase(key)
		return
	var root := Node3D.new()
	root.name = "Chunk_%d_%d" % [key.x,key.y]
	root.position = Grid.world(key.x*Grid.CHUNK,key.y*Grid.CHUNK,0.0)
	if voxels:
		var columns: PackedFloat32Array = data["columns"]
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.use_colors = true
		mm.mesh = voxel_mesh
		mm.instance_count = columns.size()/16
		mm.buffer = columns
		var inst := MultiMeshInstance3D.new()
		inst.multimesh = mm
		inst.material_override = terrain_mat
		root.add_child(inst)
	else:
		var arrays := []
		arrays.resize(Mesh.ARRAY_MAX)
		arrays[Mesh.ARRAY_VERTEX] = data["vertices"]
		if mode != 5:
			arrays[Mesh.ARRAY_NORMAL] = data["normals"]
			arrays[Mesh.ARRAY_COLOR] = data["colors"]
			arrays[Mesh.ARRAY_TEX_UV2] = data["uv2"]
			arrays[Mesh.ARRAY_INDEX] = data["indices"]
		var mesh := ArrayMesh.new()
		mesh.add_surface_from_arrays(Mesh.PRIMITIVE_LINES if mode == 5 else Mesh.PRIMITIVE_TRIANGLES,arrays)
		var inst := MeshInstance3D.new()
		inst.mesh = mesh
		inst.material_override = wire_mat if mode == 5 else (realistic_mat if mode == 0 else terrain_mat)
		root.add_child(inst)
		var detail: Array = data["details"]
		for group in range(detail.size()):
			var buffer: PackedFloat32Array = detail[group]
			if buffer.is_empty(): continue
			var cls := group/3
			var variant := group%3
			var mm := MultiMesh.new()
			mm.transform_format = MultiMesh.TRANSFORM_3D
			mm.mesh = detail_meshes[cls][variant][0]
			mm.instance_count = buffer.size()/12
			mm.buffer = buffer
			var inst_detail := MultiMeshInstance3D.new()
			inst_detail.multimesh = mm
			inst_detail.material_override = detail_mat
			inst_detail.set_meta("detail_group",Vector2i(cls,variant))
			inst_detail.visible = quality != 2
			inst_detail.visibility_range_end = 8.5
			root.add_child(inst_detail)
	# Construct first, then swap; the existing scene remains visible during computation.
	if old != null:
		remove_child(old)
		old.queue_free()
	add_child(root)
	chunks[key] = root
