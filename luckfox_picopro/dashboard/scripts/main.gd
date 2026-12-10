extends Control

const Terrain = preload("res://scripts/terrain_renderer.gd")
const Grid = preload("res://scripts/terrain_grid.gd")
const Bridge = preload("res://scripts/bridge_client.gd")
const UdpMonitor = preload("res://scripts/udp_monitor.gd")
const Assets = preload("res://scripts/terrain_assets.gd")

var terrain: NeumaTerrain
var bridge: NeumaBridge
var udp: NeumaUdpMonitor
var camera: Camera3D
var rover: Node3D
var twin: NeumaRoverTwin
var camera_mode := 0
var replay=preload("res://scripts/rover_replay.gd").new()
var world: Node3D
var stage: NeumaEnvironment
var control = preload("res://scripts/control_client.gd").new()
var view: SubViewportContainer
var status: Label
var stats: Label
var diagnostics: Label
var legend: Label
var inspect: Label
var url: LineEdit
var yaw := 0.65
var pitch := 0.75
var radius := 4.5
var focus := Vector3.ZERO
var telemetry: Dictionary = {}
var demo := false
var elapsed := 0.0
var inspector_timer := 0.0
var orbiting := false
var following := false

func _ready() -> void:
	make_ui()
	bridge = Bridge.new()
	add_child(bridge)
	control.bridge=bridge
	bridge.status_changed.connect(func(s: String): status.text = s)
	bridge.message.connect(on_message)
	udp = UdpMonitor.new()
	add_child(udp)
	udp.status_changed.connect(func(s: String): status.text = s)
	udp.message.connect(on_message)
	load_demo()

func label(parent: Node, value: String, font_size: int = 15) -> Label:
	var l := Label.new()
	l.text = value
	l.add_theme_font_size_override("font_size",font_size)
	parent.add_child(l)
	return l

func button(parent: Node, value: String, callback: Callable) -> Button:
	var b := Button.new()
	b.text = value
	b.custom_minimum_size.y = 34
	b.pressed.connect(callback)
	parent.add_child(b)
	return b

var ui = preload("res://scripts/dashboard_ui.gd").new()
var demo_paused := false

func make_ui() -> void:
	ui.build(self)

func _unhandled_key_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		match event.keycode:
			KEY_1, KEY_2, KEY_3, KEY_4: ui.switch(event.keycode-KEY_1)
			KEY_L: ui.toggle_panel(0)
			KEY_R: ui.toggle_panel(1)
			KEY_B: ui.toggle_panel(2)
			KEY_SPACE:
				if demo: demo_paused = not demo_paused

func make_world() -> void:
	stage = preload("res://scripts/environment_stage.gd").new()
	world.add_child(stage)
	terrain = Terrain.new()
	world.add_child(terrain)
	camera = Camera3D.new()
	camera.fov = 53
	camera.near = 0.005
	camera.far = 100
	world.add_child(camera)
	camera.make_current()
	terrain.camera = camera
	twin = preload("res://scripts/rover_twin.gd").new()
	world.add_child(twin)
	rover=twin.model
	update_camera()

func arm_dialog() -> void:
	if not control.available:
		status.text="Connect the local guarded bridge first"
		return
	var dlg:=ConfirmationDialog.new()
	dlg.title="Arm native controls"
	dlg.dialog_text="Dry run: no robot UDP." if not control.hardware else "Hardware commissioning only. Secure the rover, keep the physical E-stop accessible and verify the operating area. Motion requires Run then holding Space + WASD."
	add_child(dlg)
	dlg.confirmed.connect(func(): control.arm(); dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	dlg.popup_centered()

func _notification(what: int) -> void:
	if what==NOTIFICATION_APPLICATION_FOCUS_OUT and control!=null:
		control.disarm()

func set_camera_mode(mode: int) -> void:
	camera_mode=mode
	following=mode in [1,4]
	if mode==0: pitch=.75; radius=5.5
	if mode==1: radius=.55; pitch=.55; focus=rover.position+Vector3(0,.05,0)
	if mode==2: radius=.4
	if mode==3: pitch=1.55; radius=7
	if mode==4: pitch=.75; radius=.32; focus=rover.position
	update_camera()

func reset_twin() -> void:
	twin.reset_session()

func stop_local_session() -> void:
	replay.stop_capture()
	replay.stop_playback()

func local_capture_dialog() -> void:
	if demo or replay.playing:
		status.text="Connect live telemetry before capture"
		return
	var dlg:=FileDialog.new()
	dlg.access=FileDialog.ACCESS_FILESYSTEM
	dlg.file_mode=FileDialog.FILE_MODE_SAVE_FILE
	dlg.current_file="neuma_telemetry.jsonl"
	dlg.filters=PackedStringArray(["*.jsonl ; NEUMA local capture"])
	add_child(dlg)
	dlg.file_selected.connect(func(path: String):
		status.text="Local telemetry capture" if replay.start_capture(path,Time.get_ticks_msec()) else replay.error
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	dlg.popup_centered_ratio(.7)

func replay_dialog() -> void:
	var dlg:=FileDialog.new()
	dlg.access=FileDialog.ACCESS_FILESYSTEM
	dlg.file_mode=FileDialog.FILE_MODE_OPEN_FILE
	dlg.filters=PackedStringArray(["*.jsonl ; NEUMA local capture"])
	add_child(dlg)
	dlg.file_selected.connect(func(path: String):
		status.text="Offline replay" if start_replay(path) else replay.error
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	dlg.popup_centered_ratio(.7)

func start_replay(path: String) -> bool:
	if not replay.load_file(path): return false
	replay.stop_capture()
	control.disarm()
	bridge.disconnect_bridge()
	udp.stop()
	demo=false
	terrain.reset()
	reset_twin()
	telemetry.clear()
	ui.clear_history()
	replay.start_playback(Time.get_ticks_msec())
	return true


func update_camera() -> void:
	if camera_mode==2:
		# Virtual inspection view, explicitly not a real camera feed.
		camera.position=rover.position+rover.basis*Vector3(.09,.13,0)
		camera.look_at(camera.position+rover.basis*Vector3(1,-.12,0))
		return
	camera.position=focus+Vector3(cos(yaw)*cos(pitch),sin(pitch),sin(yaw)*cos(pitch))*radius
	camera.look_at(focus)

func on_view_input(event: InputEvent) -> void:
	if event is InputEventMouseButton:
		if event.button_index == MOUSE_BUTTON_RIGHT:
			orbiting=event.pressed
			if orbiting and camera_mode==2: set_camera_mode(1)
		elif event.pressed and event.button_index == MOUSE_BUTTON_WHEEL_UP:
			radius=maxf(0.25,radius*0.85)
			update_camera()
		elif event.pressed and event.button_index == MOUSE_BUTTON_WHEEL_DOWN:
			radius=minf(35,radius*1.18)
			update_camera()
		elif event.pressed and event.button_index == MOUSE_BUTTON_LEFT:
			inspect_cell(event.position)
	elif event is InputEventMouseMotion and orbiting:
		yaw -= event.relative.x*0.008
		pitch=clampf(pitch+event.relative.y*0.008,0.08,1.55)
		update_camera()

func inspect_cell(screen_pos: Vector2) -> void:
	var origin := camera.project_ray_origin(screen_pos)
	var ray := camera.project_ray_normal(screen_pos)
	# Ray-march only through the bounded map; inspect against measured heights.
	for step in range(1,1800):
		var p := origin + ray * (step*0.02)
		var gx := floori(p.x/Grid.CELL+Grid.ORIGIN)
		var gy := floori(-p.z/Grid.CELL+Grid.ORIGIN)
		if gx<0 or gy<0 or gx>=Grid.DIM or gy>=Grid.DIM:
			continue
		var i := gy*Grid.DIM+gx
		if terrain.grid.valid[i] and p.y <= terrain.grid.heights[i]:
			inspect.text="Cell %d, %d\n%s\nHeight %.3f m\nRoughness %.3f g" % [gx,gy,Grid.CLASS_NAMES[Grid.category(terrain.grid.classes[i])],terrain.grid.heights[i],terrain.grid.roughness[i]]
			return
	inspect.text="No mapped cell"

func load_demo() -> void:
	replay.stop_playback()
	replay.stop_capture()
	if udp != null:
		udp.stop()
	if bridge != null:
		control.disarm()
		bridge.disconnect_bridge()
	terrain.reset()
	reset_twin()
	telemetry.clear()
	ui.clear_history()
	demo=true
	demo_paused=false
	elapsed=0
	status.text="DEMO · synthetic data"
	for gy in range(160,240):
		for gx in range(160,240):
			var x := float(gx-200)*0.05
			var z := float(gy-200)*0.05
			var height := 0.03*sin(x*3.1)*cos(z*2.2)
			var cls := 3
			if gx < 177: cls=0
			elif gx < 194: cls=1
			elif gx < 210: cls=2
			elif gx >= 232:
				cls=4
				height+=0.09
			terrain.grid.apply_delta([gx,gy,height,cls,0.04 + 0.065*cls])
	focus=Vector3.ZERO
	radius=5.5
	update_camera()

func connect_udp() -> void:
	replay.stop_playback()
	replay.stop_capture()
	ui.clear_history()
	control.disarm()
	bridge.disconnect_bridge()
	if udp.start() != OK:
		return
	demo=false
	terrain.reset()
	reset_twin()
	telemetry.clear()

func connect_live() -> void:
	# The legacy bridge may retain old motion commands. Do not enable a live
	# client without an explicit confirmation and a physically secured rover.
	var address := url.text.strip_edges()
	var dialog := ConfirmationDialog.new()
	dialog.title="Connect to existing bridge"
	dialog.dialog_text="Use the guarded local bridge for native controls (dry run by default). For any hardware connection, secure the rover and isolate motor power during commissioning. Legacy bridges are monitor-only in this app but may send cached commands."
	dialog.confirmed.connect(func():
		replay.stop_playback()
		replay.stop_capture()
		ui.clear_history()
		udp.stop()
		demo=false
		terrain.reset()
		reset_twin()
		telemetry.clear()
		control.disarm()
		control.reset()
		bridge.connect_bridge(address))
	dialog.close_requested.connect(dialog.queue_free)
	dialog.canceled.connect(dialog.queue_free)
	dialog.confirmed.connect(dialog.queue_free)
	add_child(dialog)
	dialog.popup_centered()

func on_message(data: Dictionary,event_ms: int = -1) -> void:
	if event_ms<0:
		if replay.playing: return
		if control.ingest(data):
			if data.get("type")=="guard_hello": status.text=control.status
			return
		replay.capture(data,Time.get_ticks_msec())
	var kind: String = str(data.get("type",""))
	if kind not in ["esp32_pose","esp32_sys_diag","esp32_tof","neuma_dual_telemetry","rec_status","rec_saved"]:
		return
	telemetry.merge(data,true)
	ui.capture(data)
	if kind == "neuma_dual_telemetry":
		var cells: Variant=data.get("cells",[])
		if cells is Array:
			for cell in cells:
				if cell is Array:
					terrain.grid.apply_delta(cell)
	twin.ingest(data,event_ms)

func _process(dt: float) -> void:
	var now:=Time.get_ticks_msec()
	var focus_owner:=get_viewport().gui_get_focus_owner()
	var safe: bool=get_window().has_focus() and ui.pages[0].visible and ui.dock.visible and not demo and not replay.playing and not (focus_owner is LineEdit or focus_owner is TextEdit or focus_owner is OptionButton)
	control.step(now,safe,Input.is_physical_key_pressed(KEY_SPACE),float(Input.is_physical_key_pressed(KEY_W))-float(Input.is_physical_key_pressed(KEY_S)),float(Input.is_physical_key_pressed(KEY_D))-float(Input.is_physical_key_pressed(KEY_A)))
	if replay.playing:
		for event in replay.drain(now):
			on_message(event.packet,replay.playback_start+int(event.ms))
		if not replay.playing: status.text="Replay finished · offline"
	if demo and not demo_paused:
		elapsed+=dt
		twin.demo_step(dt,elapsed,now)
	elif not demo:
		twin.animate(dt,now)
	if following:
		focus=focus.lerp(rover.position+Vector3(0,.05,0),clampf(dt*5,0,1))
		update_camera()
	elif camera_mode==2:
		update_camera()
	inspector_timer+=dt
	if inspector_timer < 0.2:
		return
	inspector_timer=0
	ui.refresh()
	twin.update_contacts(terrain.grid)
	stats.text="%s / 160,000\n%.2f m² mapped\n%d FPS · %d queued chunks · %s" % [str(terrain.grid.mapped),terrain.grid.mapped*0.0025,Engine.get_frames_per_second(),terrain.pending_count(),"C++" if terrain.native_enabled else "GDScript"]
	var lines: Array[String]=[]
	for i in range(6):
		lines.append("%s  %d" % [Grid.CLASS_NAMES[i],terrain.grid.class_counts[i]])
	legend.text="\n".join(lines)
	if demo:
		diagnostics.text="Synthetic demo\nNo hardware connected\nRover position:\n%.2f, %.2f m" % [rover.position.x,-rover.position.z]
	else:
		diagnostics.text="Packets: %s\nBattery: %s V\nNPU class: %s\nNPU confidence: %s\nLuckfox CPU: %s\nUART RTT: %s µs\nRecording: %s" % [telemetry.get("type","—"),telemetry.get("batt_v","—"),telemetry.get("npu_class","—"),telemetry.get("npu_conf","—"),telemetry.get("lf_cpu","—"),telemetry.get("rtt_us","—"),telemetry.get("recording","—")]

func export_dialog(ply: bool) -> void:
	var dlg := FileDialog.new()
	dlg.access=FileDialog.ACCESS_FILESYSTEM
	dlg.file_mode=FileDialog.FILE_MODE_SAVE_FILE
	dlg.current_file="neuma_surface.ply" if ply else "neuma_cells.csv"
	dlg.add_filter("*.ply" if ply else "*.csv")
	dlg.file_selected.connect(func(path: String):
		var error := export_surface(path) if ply else export_map(path,false)
		status.text="Export saved" if error==OK else "Export failed: %s" % error_string(error)
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	add_child(dlg)
	dlg.popup_centered_ratio(0.7)

func export_surface(path: String) -> Error:
	# Shared corner vertices in Z-up metres, two triangles per observed cell.
	# Decorative geometry is excluded from this scientific export.
	var g: NeumaGrid = terrain.grid
	if g.mapped == 0: return ERR_INVALID_DATA
	var vertices := {}
	var faces := PackedInt32Array()
	for i in range(Grid.COUNT):
		if not g.valid[i]: continue
		var x := i%Grid.DIM
		var y := i/Grid.DIM
		var ids := PackedInt32Array()
		for point in [Vector2i(x,y),Vector2i(x+1,y),Vector2i(x+1,y+1),Vector2i(x,y+1)]:
			if not vertices.has(point): vertices[point] = vertices.size()
			ids.append(vertices[point])
		faces.append_array(PackedInt32Array([ids[0],ids[1],ids[2],ids[0],ids[2],ids[3]]))
	var f := FileAccess.open(path,FileAccess.WRITE)
	if f == null: return FileAccess.get_open_error()
	f.store_string("ply\nformat binary_little_endian 1.0\ncomment NEUMA continuous 5cm measured height field; metres; Z-up\nelement vertex %d\nproperty float x\nproperty float y\nproperty float z\nelement face %d\nproperty list uchar int vertex_indices\nend_header\n"%[vertices.size(),faces.size()/3])
	for point in vertices:
		f.store_float((point.x-Grid.ORIGIN)*Grid.CELL)
		f.store_float((point.y-Grid.ORIGIN)*Grid.CELL)
		f.store_float(g.corner_height(point.x,point.y))
	for i in range(0,faces.size(),3):
		f.store_8(3)
		for j in range(3): f.store_32(faces[i+j])
	f.close()
	return OK

func export_map(path: String,ply: bool) -> Error:
	var f:=FileAccess.open(path,FileAccess.WRITE)
	if f==null:
		return FileAccess.get_open_error()
	var g: NeumaGrid = terrain.grid
	if ply:
		# One measured center point per cell; no procedural details.
		f.store_string("ply\nformat ascii 1.0\ncomment NEUMA measured cell centers (Z up)\nelement vertex %d\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n" % g.mapped)
	else:
		f.store_line("gx,gy,x_m,y_m,height_m,class,roughness_g,variance_m2,confidence_pct,flags")
	for i in range(Grid.COUNT):
		if not g.valid[i]: continue
		var gx:=i%Grid.DIM
		var gy:=i/Grid.DIM
		var x:float=(gx-Grid.ORIGIN+0.5)*Grid.CELL
		var y:float=(gy-Grid.ORIGIN+0.5)*Grid.CELL
		if ply:
			var c:Color=Assets.CLASS_COLORS[Grid.category(g.classes[i])]
			f.store_line("%.5f %.5f %.5f %d %d %d" % [x,y,g.heights[i],c.r8,c.g8,c.b8])
		else:
			f.store_line("%d,%d,%.5f,%.5f,%.5f,%d,%s,%s,%s,%d" % [gx,gy,x,y,g.heights[i],g.classes[i],g.roughness[i],g.variance[i],g.confidence[i],g.flags[i]])
	f.close()
	return OK

func import_rover_dialog() -> void:
	var dlg := FileDialog.new()
	dlg.access = FileDialog.ACCESS_FILESYSTEM
	dlg.file_mode = FileDialog.FILE_MODE_OPEN_FILE
	dlg.filters = PackedStringArray(["*.glb,*.gltf ; glTF rover models"])
	add_child(dlg)
	dlg.file_selected.connect(func(path: String):
		var doc := GLTFDocument.new()
		var state := GLTFState.new()
		if doc.append_from_file(path,state) == OK:
			var model := doc.generate_scene(state)
			if model is Node3D:
				twin.model.replace_visual(model)
				status.text = "Static model loaded · metres / +X forward / +Y up"
		else: status.text = "Model import failed"
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	dlg.popup_centered_ratio(0.7)

func import_ply_dialog() -> void:
	var dlg := FileDialog.new()
	dlg.access = FileDialog.ACCESS_FILESYSTEM
	dlg.file_mode = FileDialog.FILE_MODE_OPEN_FILE
	dlg.filters = PackedStringArray(["*.ply ; PLY points / surface"])
	add_child(dlg)
	dlg.file_selected.connect(func(path: String):
		var result := import_ply(path)
		status.text = "PLY imported" if result == OK else "PLY unsupported / invalid"
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	dlg.popup_centered_ratio(0.7)

func import_ply(path: String) -> Error:
	# Import ASCII or little-endian vertex clouds in NEUMA Z-up metres; reject unsupported formats before mutation.
	var f := FileAccess.open(path,FileAccess.READ)
	if f == null: return FileAccess.get_open_error()
	if f.get_line().strip_edges() != "ply": return ERR_FILE_UNRECOGNIZED
	var count := -1
	var format := ""
	var vertex_section := false
	var properties: Array[String] = []
	var types: Array[String] = []
	var ended := false
	for n in range(1000):
		if f.eof_reached(): break
		var line := f.get_line().strip_edges().split(" ",false)
		if line.is_empty(): continue
		if line[0] == "format" and line.size()>1: format = line[1]
		if line[0] == "element":
			vertex_section = line.size()>2 and line[1]=="vertex"
			if vertex_section: count = int(line[2])
		if line[0] == "property" and vertex_section:
			if line.size()!=3: return ERR_INVALID_DATA
			properties.append(line[2])
			types.append(line[1])
		if line[0] == "end_header": ended=true; break
	if format not in ["ascii","binary_little_endian"] or not ended or count<0 or count>1000000: return ERR_INVALID_DATA
	var ix := properties.find("x")
	var iy := properties.find("y")
	var iz := properties.find("z")
	if mini(ix,mini(iy,iz))<0: return ERR_INVALID_DATA
	var imported := Grid.new()
	for n in range(count):
		if f.eof_reached(): return ERR_INVALID_DATA
		var fields: Array = []
		if format == "ascii":
			var raw := f.get_line().strip_edges().split(" ",false)
			if raw.size()<properties.size(): return ERR_INVALID_DATA
			for field in raw:
				if not field.is_valid_float(): return ERR_INVALID_DATA
				fields.append(float(field))
		else:
			for type in types:
				match type:
					"float","float32": fields.append(f.get_float())
					"double","float64": fields.append(f.get_double())
					"uchar","uint8","char","int8": fields.append(f.get_8())
					"ushort","uint16","short","int16": fields.append(f.get_16())
					"uint","uint32","int","int32": fields.append(f.get_32())
					_: return ERR_INVALID_DATA
			if f.get_position()>f.get_length() or f.get_error()!=OK: return ERR_INVALID_DATA
		var x := float(fields[ix])
		var y := float(fields[iy])
		var z := float(fields[iz])
		if not is_finite(x) or not is_finite(y) or not is_finite(z): return ERR_INVALID_DATA
		imported.apply_delta([floori(x/Grid.CELL+Grid.ORIGIN+0.00001),floori(y/Grid.CELL+Grid.ORIGIN+0.00001),z,255,0.0])
	if imported.mapped==0: return ERR_INVALID_DATA
	demo=false
	control.disarm()
	bridge.disconnect_bridge()
	udp.stop()
	telemetry.clear()
	ui.clear_history()
	terrain.reset()
	reset_twin()
	stop_local_session()
	terrain.grid=imported
	return OK
