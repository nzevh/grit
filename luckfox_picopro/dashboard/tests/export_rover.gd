extends SceneTree
# Export a static reference model (metres, +X forward / +Y up).
# Runtime articulation is implemented by rover_model.gd / rover_twin.gd.
const Model=preload("res://scripts/rover_model.gd")
func _initialize() -> void:
	call_deferred("run")
func run() -> void:
	var args:=OS.get_cmdline_user_args()
	if args.size()!=1 or not args[0].to_lower().ends_with(".glb"):
		push_error("Usage: --script tests/export_rover.gd -- /path/to/rover.glb")
		quit(1)
		return
	var model:=Model.new()
	model.export_static=true
	root.add_child(model)
	await process_frame
	var state:=GLTFState.new()
	var doc:=GLTFDocument.new()
	var err:=doc.append_from_scene(model,state)
	if err==OK: err=doc.write_to_filesystem(state,args[0])
	if err!=OK:
		push_error("GLB export failed: %s"%error_string(err))
		quit(1)
		return
	var check_state:=GLTFState.new()
	err=doc.append_from_file(args[0],check_state)
	if err!=OK:
		push_error("GLB round-trip parse failed: %s"%error_string(err))
		quit(1)
		return
	print("PASS: exported and parsed static GLB: ",args[0])
	quit(0)
