extends SceneTree

const Grid = preload("res://scripts/terrain_grid.gd")
const Main = preload("res://scenes/main.tscn")

func _initialize() -> void:
	call_deferred("run")

func check(ok: bool, description: String) -> bool:
	if not ok:
		push_error(description)
		quit(1)
		return false
	return true

func run() -> void:
	var grid := Grid.new()
	if not check(grid.mapped == 0, "empty map"): return
	if not check(not grid.apply_delta([-1,0,0,0,0]) and not grid.apply_delta([400,0,0,0,0]), "bounds validation"): return
	if not check(not grid.apply_delta([1,1,NAN,0,0]) and not grid.apply_delta([1,1,0,"bad",0]), "invalid telemetry"): return
	grid.apply_delta([19,19,1.0,3,0.2])
	grid.apply_delta([20,19,2.0,2,0.1])
	grid.apply_delta([19,20,3.0,0,0.1])
	grid.apply_delta([20,20,4.0,1,0.1])
	if not check(is_equal_approx(grid.corner_height(20,20),2.5), "shared corner"): return
	if not check(grid.dirty.size() == 4, "dirty neighbors"): return
	grid.apply_delta([19,19,1.0,1,0.2,0.001,95,3])
	if not check(grid.mapped == 4 and grid.class_counts[3] == 0 and grid.class_counts[1] == 2, "cell updates do not double count"): return
	if not check(grid.flags[19*400+19] == 3, "extended flags"): return
	if not check(is_equal_approx(Grid.world(200.5,200.5,1).x,0.025), "coordinate conversion"): return
	var app := Main.instantiate()
	root.add_child(app)
	for i in range(240):
		await create_timer(0.005).timeout
		await process_frame
	if not check(app.terrain.grid.mapped == 6400, "demo map cell count"): return
	if not check(app.terrain.chunks.size() == 16 and app.terrain.idle(), "demo chunks built"): return
	if OS.get_cmdline_user_args().has("--require-native"):
		if not check(ClassDB.class_exists("NeumaNativeMesher") and app.terrain.native_enabled, "native extension loaded"): return
		var native_corners: PackedFloat32Array = app.terrain.native_mesher.call("corner_heights",grid.heights,grid.valid,0,0)
		if not check(native_corners.size() == 441 and is_equal_approx(native_corners[440],2.5), "native corner calculation"): return
	var instance_count := 0
	for chunk in app.terrain.chunks.values():
		for child in chunk.get_children():
			if child is MultiMeshInstance3D:
				instance_count += child.multimesh.instance_count
	if not check(instance_count == 6400,"one 3D detail instance per classified cell"): return
	for i in range(4):
		app.ui.switch(i)
		if not check(app.ui.pages[i].visible, "workspace navigation"): return
	app.ui.switch(0)
	app.ui.toggle_panel(0)
	if not check(not app.ui.left.visible, "sidebar toggle"): return
	app.ui.toggle_panel(0)
	app.terrain.set_quality(2)
	app.terrain.set_voxels(true)
	for i in range(40):
		await create_timer(0.005).timeout
		await process_frame
	var voxel_count := 0
	for chunk in app.terrain.chunks.values():
		for child in chunk.get_children():
			if child is MultiMeshInstance3D and not child.has_meta("detail_group"): voxel_count += child.multimesh.instance_count
	if not check(voxel_count == 6400, "voxel visualization has one column per cell"): return
	app.terrain.set_voxels(false)
	app.terrain.set_view(5)
	for i in range(40):
		await create_timer(0.005).timeout
		await process_frame
	var wire_count := 0
	for chunk in app.terrain.chunks.values():
		for child in chunk.get_children():
			if child is MeshInstance3D and (child.mesh is ImmediateMesh or (child.mesh is ArrayMesh and child.mesh.surface_get_primitive_type(0)==Mesh.PRIMITIVE_LINES)): wire_count += 1
	if not check(wire_count == 16, "wire view"): return
	app.terrain.set_view(0)
	app.terrain.reset()
	app.demo=false
	# Local UDP socket integration test; never contacts hardware.
	if not check(app.udp.start(0) == OK, "UDP bind"): return
	var sender := PacketPeerUDP.new()
	sender.set_dest_address("127.0.0.1",app.udp.socket.get_local_port())
	sender.put_packet(JSON.stringify({"type":"neuma_dual_telemetry","cells":[[200,200,0.05,3,0.2]]}).to_utf8_buffer())
	for i in range(10): await process_frame
	if not check(app.terrain.grid.mapped == 1, "UDP loopback ingestion"): return
	app.udp.stop()
	app.terrain.reset()
	app.on_message({"type":"neuma_dual_telemetry","x":1.0,"y":2.0,"z":0.1,"yaw":0.0,"pitch":0.0,"roll":0.0,"cells":[[399,399,0.1,3,0.2],[0,0,0.03,2,0.1]]})
	if not check(app.terrain.grid.mapped == 2 and app.rover.position.is_equal_approx(Vector3(1,0.1,-2)), "live message ingestion"): return
	if not check(app.export_map("user://test_cells.csv",false) == OK and app.export_map("user://test_cells.ply",true) == OK,"exports"): return
	if not check(FileAccess.get_file_as_string("user://test_cells.ply").contains("element vertex 2"), "PLY vertex count"): return
	if not check(FileAccess.get_file_as_string("user://test_cells.csv").contains("399,399"), "CSV full grid"): return
	if not check(app.export_surface("user://test_surface.ply") == OK,"binary surface export"): return
	var surface := FileAccess.get_file_as_bytes("user://test_surface.ply").get_string_from_ascii()
	if not check(surface.contains("element face 4"),"two triangles per observed cell"): return
	if not check(app.import_ply("user://test_cells.ply") == OK and app.terrain.grid.mapped==2,"ASCII PLY round-trip"): return
	if not check(app.import_ply("user://test_surface.ply") == OK and app.terrain.grid.mapped>0,"binary PLY vertex import"): return
	DirAccess.remove_absolute(ProjectSettings.globalize_path("user://test_surface.ply"))
	DirAccess.remove_absolute(ProjectSettings.globalize_path("user://test_cells.csv"))
	DirAccess.remove_absolute(ProjectSettings.globalize_path("user://test_cells.ply"))
	print("PASS: full-grid bounds, validation, corner seams, class counts, 6400 3D instances, telemetry, workspace navigation, voxel/wire rendering, PLY import and exports")
	quit(0)
