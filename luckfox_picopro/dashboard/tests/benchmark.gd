extends SceneTree
# Headless scene benchmark, not FPS or GPU measurement.
const Terrain = preload("res://scripts/terrain_renderer.gd")
const Grid = preload("res://scripts/terrain_grid.gd")
func _initialize() -> void:
	call_deferred("run")

func run() -> void:
	var gpu := OS.get_cmdline_user_args().has("--gpu")
	if gpu and DisplayServer.get_name()=="headless":
		push_error("--gpu requires a graphical display (omit --headless)")
		quit(1)
		return
	var t := Terrain.new()
	root.add_child(t)
	var fallback := OS.get_cmdline_user_args().has("--fallback")
	if fallback:
		t.native_enabled = false
		t.native_mesher = null
	elif not t.native_enabled:
		push_error("Native mesh extension unavailable; use --fallback explicitly")
		quit(1)
		return
	var camera: Camera3D
	if gpu:
		root.size = Vector2i(1280,800)
		camera = Camera3D.new()
		root.add_child(camera)
		camera.position = Vector3(6,5,6)
		camera.look_at(Vector3.ZERO)
		camera.make_current()
		t.camera = camera
		var sun := DirectionalLight3D.new()
		sun.rotation_degrees = Vector3(-55,-35,0)
		sun.shadow_enabled = true
		root.add_child(sun)
	t.set_process(false)
	var start := Time.get_ticks_usec()
	for y in range(Grid.DIM):
		for x in range(Grid.DIM):
			t.grid.apply_delta([x,y,0.05*sin(x*0.08)*cos(y*0.05),x/80,0.15,0.0001])
	var ingestion := Time.get_ticks_usec()-start
	t.set_process(true)
	start = Time.get_ticks_usec()
	var frames := 0
	var max_frame := 0
	var deadline := start+120000000
	while not t.idle() and Time.get_ticks_usec()<deadline:
		var frame_start := Time.get_ticks_usec()
		await process_frame
		max_frame = maxi(max_frame,Time.get_ticks_usec()-frame_start)
		frames += 1
	var elapsed := Time.get_ticks_usec()-start
	var instances := 0
	for chunk in t.chunks.values():
		for node in chunk.get_children():
			if node is MultiMeshInstance3D: instances += node.multimesh.instance_count
	var ok := t.idle() and t.chunks.size()==400 and instances==160000
	print(JSON.stringify({"backend":"GDScript" if fallback else "C++ indexed", "mapped":t.grid.mapped,"chunks":t.chunks.size(),"details":instances,"ingest_ms":ingestion/1000.0,"scene_build_ms":elapsed/1000.0,"worker_ms":t.worker_usec/1000.0,"upload_ms":t.upload_usec/1000.0,"frames":frames,"max_headless_frame_interval_ms":max_frame/1000.0,"pass":ok}))
	if gpu and ok:
		# Fixed six-second orbit, after a two-second warm-up. Wall-clock
		# frame intervals include rendering, vsync and CPU scheduling.
		await create_timer(2.0).timeout
		var intervals: Array[float] = []
		var begin := Time.get_ticks_usec()
		var previous := begin
		while Time.get_ticks_usec()-begin < 6000000:
			var phase := float(Time.get_ticks_usec()-begin)/6000000.0*TAU
			camera.position = Vector3(cos(phase)*6,5,sin(phase)*6)
			camera.look_at(Vector3.ZERO)
			await process_frame
			var now := Time.get_ticks_usec()
			intervals.append((now-previous)/1000.0)
			previous = now
		intervals.sort()
		var total := 0.0
		for ms in intervals: total += ms
		print(JSON.stringify({"display_benchmark":true,"backend":"GDScript" if fallback else "C++ indexed","resolution":"1280x800","mean_fps":1000.0*intervals.size()/total,"p50_frame_ms":intervals[intervals.size()/2],"p95_frame_ms":intervals[mini(intervals.size()-1,int(intervals.size()*0.95))],"samples":intervals.size(),"vsync_note":"window/driver dependent"}))
	quit(0 if ok else 1)
