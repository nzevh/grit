extends SceneTree
const Terrain = preload("res://scripts/terrain_renderer.gd")
func _initialize() -> void:
	call_deferred("run")
func require(ok: bool, msg: String) -> bool:
	if not ok:
		push_error(msg)
		quit(1)
	return ok
func drain(t: NeumaTerrain) -> bool:
	var deadline := Time.get_ticks_msec()+10000
	while not t.idle() and Time.get_ticks_msec()<deadline:
		await process_frame
	return t.idle()
func run() -> void:
	var t := Terrain.new()
	root.add_child(t)
	if not require(t.native_enabled,"native extension required"): return
	var maps: Dictionary = preload("res://scripts/terrain_materials.gd").build()
	if not require(maps.size()==3,"procedural PBR material library created"): return
	# Inspect raw vertex, normal, index and transform buffer contract.
	t.grid.apply_delta([19,19,0.1,3,0.1])
	t.grid.apply_delta([20,19,0.3,2,0.1])
	var data: Dictionary = t.native_mesher.call("build_mesh",t.grid.heights,t.grid.roughness,t.grid.variance,t.grid.valid,t.grid.classes,0,0,0,false,true,0.0)
	if not require(data.cells==1 and data.vertices.size()==5 and data.indices.size()==12,"indexed cell geometry"): return
	if not require(is_equal_approx(data.vertices[4].y,0.1),"unsmoothed measured center"): return
	var detail: PackedFloat32Array = data.details[(3*3+(19*17+19*11)%3)]
	if not require(detail.size()==12 and is_equal_approx(detail[3],0.975) and is_equal_approx(detail[7],0.1) and is_equal_approx(detail[11],-0.975),"row-major detail transform"): return
	var voxel: Dictionary = t.native_mesher.call("build_mesh",t.grid.heights,t.grid.roughness,t.grid.variance,t.grid.valid,t.grid.classes,0,0,0,true,true,0.8)
	if not require(voxel.columns.size()==16 and is_equal_approx(voxel.columns[5],0.25),"row-major voxel data"): return
	# Start work, change mode while a batch is in flight, then update live data.
	t._process(0)
	t.set_view(5)
	t.grid.apply_delta([19,19,0.4,3,0.1])
	if not require(await drain(t),"pending batch drains after settings change"): return
	for chunk in t.chunks.values():
		for node in chunk.get_children():
			if not require(node is MeshInstance3D and node.mesh.surface_get_primitive_type(0)==Mesh.PRIMITIVE_LINES,"old surface cannot publish after wire switch"): return
	# Reset during a new job: no outdated chunks must reappear.
	t.set_view(0)
	t._process(0)
	t.reset()
	if not require(await drain(t) and t.chunks.is_empty(),"reset invalidates inflight work"): return
	t.grid.apply_delta([200,200,0.2,4,0.1])
	if not require(await drain(t) and t.chunks.size()==1,"new session rebuilds after reset"): return
	print("PASS: indexed data, transform buffers, concurrent mode/delta changes, reset and new session")
	quit(0)
