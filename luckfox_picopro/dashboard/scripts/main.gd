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
var world: Node3D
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

func make_ui() -> void:
	var theme_resource := Theme.new()
	theme_resource.default_font_size = 15
	var panel_style := StyleBoxFlat.new()
	panel_style.bg_color = Color("#15202b")
	panel_style.set_corner_radius_all(8)
	panel_style.content_margin_left = 12
	panel_style.content_margin_right = 12
	panel_style.content_margin_top = 10
	panel_style.content_margin_bottom = 10
	theme_resource.set_stylebox("panel", "PanelContainer", panel_style)
	theme = theme_resource
	var background := ColorRect.new()
	background.color = Color("#0c141d")
	background.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	add_child(background)
	var margin := MarginContainer.new()
	margin.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	for side in ["left","right","top","bottom"]:
		margin.add_theme_constant_override("margin_"+side,12)
	add_child(margin)
	var layout := VBoxContainer.new()
	layout.add_theme_constant_override("separation",10)
	margin.add_child(layout)
	var top := HBoxContainer.new()
	layout.add_child(top)
	label(top,"NEUMA  /  MISSION CONTROL",23)
	status = label(top,"Offline",15)
	status.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	url = LineEdit.new()
	url.text = "ws://127.0.0.1:8765"
	url.custom_minimum_size.x = 230
	top.add_child(url)
	button(top,"Bridge",connect_live)
	button(top,"UDP",connect_udp)
	button(top,"Disconnect",func():
		bridge.disconnect_bridge()
		udp.stop()
		demo = false)
	var body := HBoxContainer.new()
	body.size_flags_vertical = Control.SIZE_EXPAND_FILL
	body.add_theme_constant_override("separation",10)
	layout.add_child(body)
	var left_panel := PanelContainer.new()
	left_panel.custom_minimum_size.x = 230
	body.add_child(left_panel)
	var left := VBoxContainer.new()
	left_panel.add_child(left)
	label(left,"TERRAIN MAP",18)
	stats = label(left,"0 / 160,000")
	legend = label(left,"",15)
	label(left,"RENDER MODE",17)
	var modes := OptionButton.new()
	for name_text in ["Realistic","Classification","Elevation","Roughness","Uncertainty"]:
		modes.add_item(name_text)
	modes.item_selected.connect(func(i: int): terrain.set_view(i))
	left.add_child(modes)
	var details := CheckButton.new()
	details.text = "3D surface details"
	details.button_pressed = true
	details.toggled.connect(func(on: bool): terrain.set_details(on))
	left.add_child(details)
	button(left,"Demo terrain",load_demo)
	button(left,"Clear map",func():
		demo = false
		terrain.reset())
	button(left,"Export CSV",func(): export_dialog(false))
	button(left,"Export measured points (PLY)",func(): export_dialog(true))
	label(left,"Cell inspection",17)
	inspect = label(left,"Left-click a cell")
	inspect.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	view = SubViewportContainer.new()
	view.stretch = true
	view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	view.size_flags_vertical = Control.SIZE_EXPAND_FILL
	view.custom_minimum_size.x = 400
	body.add_child(view)
	var viewport := SubViewport.new()
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	viewport.handle_input_locally = false
	view.add_child(viewport)
	view.gui_input.connect(on_view_input)
	world = Node3D.new()
	viewport.add_child(world)
	make_world()
	var right_panel := PanelContainer.new()
	right_panel.custom_minimum_size.x = 250
	body.add_child(right_panel)
	var right := VBoxContainer.new()
	right_panel.add_child(right)
	label(right,"LIVE TELEMETRY",18)
	diagnostics = label(right,"No live packets")
	diagnostics.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	label(right,"CAMERA",17)
	button(right,"Orbit / reset",func():
		following=false
		focus=Vector3.ZERO
		pitch=0.75
		radius=4.5
		update_camera())
	button(right,"Top view",func():
		following=false
		pitch=1.55
		radius=7.0
		update_camera())
	button(right,"Follow rover",func(): following=true)
	label(right,"Right-drag: orbit\nWheel: zoom\nLeft-click: inspect",14)
	var note := label(layout,"SIMULATION DETAILS ARE ILLUSTRATIVE  •  LIVE CONNECTION IS MONITORING ONLY  •  5 cm grid / 20 × 20 m",13)
	note.modulate = Color("#a5b8c7")

func make_world() -> void:
	var environment_node := WorldEnvironment.new()
	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = Color("#263746")
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = Color("#b9cde0")
	env.ambient_light_energy = 0.65
	environment_node.environment = env
	world.add_child(environment_node)
	var light := DirectionalLight3D.new()
	light.rotation_degrees = Vector3(-55,-35,0)
	light.light_energy = 1.15
	light.shadow_enabled = true
	world.add_child(light)
	terrain = Terrain.new()
	world.add_child(terrain)
	camera = Camera3D.new()
	camera.fov = 53
	camera.near = 0.02
	camera.far = 100
	world.add_child(camera)
	camera.make_current()
	terrain.camera = camera
	rover = Node3D.new()
	world.add_child(rover)
	box_part(rover,Vector3(0.24,0.055,0.15),Vector3(0,0.075,0),Color("#233847"))
	box_part(rover,Vector3(0.17,0.025,0.12),Vector3(0,0.115,0),Color("#b1bdc6"))
	box_part(rover,Vector3(0.035,0.04,0.035),Vector3(0.10,0.14,0),Color("#4ac9ac"))
	for side in [-1,1]:
		var wheel := MeshInstance3D.new()
		var cylinder := CylinderMesh.new()
		cylinder.top_radius=0.041
		cylinder.bottom_radius=0.041
		cylinder.height=0.025
		wheel.mesh=cylinder
		wheel.material_override=Assets.material(Color("#13171b"))
		wheel.rotation.z=PI/2
		# Rover forward is +X, wheel axes are along Z.
		wheel.rotation=Vector3(PI/2,0,0)
		wheel.position=Vector3(-0.025,0.041,side*0.086)
		rover.add_child(wheel)
	update_camera()

func box_part(parent: Node3D,size: Vector3,pos: Vector3,color: Color) -> void:
	var mesh := MeshInstance3D.new()
	var shape := BoxMesh.new()
	shape.size=size
	mesh.mesh=shape
	mesh.material_override=Assets.material(color)
	mesh.position=pos
	parent.add_child(mesh)

func update_camera() -> void:
	camera.position=focus+Vector3(cos(yaw)*cos(pitch),sin(pitch),sin(yaw)*cos(pitch))*radius
	camera.look_at(focus)

func on_view_input(event: InputEvent) -> void:
	if event is InputEventMouseButton:
		if event.button_index == MOUSE_BUTTON_RIGHT:
			orbiting=event.pressed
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
	if udp != null:
		udp.stop()
	if bridge != null:
		bridge.disconnect_bridge()
	terrain.reset()
	telemetry.clear()
	demo=true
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
	bridge.disconnect_bridge()
	if udp.start() != OK:
		return
	demo=false
	terrain.reset()
	telemetry.clear()

func connect_live() -> void:
	# The legacy bridge may retain old motion commands. Do not enable a live
	# client without an explicit confirmation and a physically secured rover.
	var dialog := ConfirmationDialog.new()
	dialog.title="Connect to existing bridge"
	dialog.dialog_text="Monitoring only. The legacy bridge sends motor heartbeats. Secure the rover / disable motor power before connecting, and close other control clients."
	dialog.confirmed.connect(func():
		udp.stop()
		demo=false
		terrain.reset()
		telemetry.clear()
		bridge.connect_bridge(url.text.strip_edges()))
	dialog.close_requested.connect(dialog.queue_free)
	dialog.canceled.connect(dialog.queue_free)
	dialog.confirmed.connect(dialog.queue_free)
	add_child(dialog)
	dialog.popup_centered()

func on_message(data: Dictionary) -> void:
	var kind: String = str(data.get("type",""))
	if kind not in ["esp32_pose","esp32_sys_diag","esp32_tof","neuma_dual_telemetry","rec_status","rec_saved"]:
		return
	telemetry.merge(data,true)
	if kind == "neuma_dual_telemetry":
		var cells: Variant=data.get("cells",[])
		if cells is Array:
			for cell in cells:
				if cell is Array:
					terrain.grid.apply_delta(cell)
	if kind in ["esp32_pose","neuma_dual_telemetry"]:
		var vals: Array=[data.get("x"),data.get("y"),data.get("z"),data.get("yaw"),data.get("pitch"),data.get("roll")]
		if vals.all(Grid.is_number):
			rover.position=Vector3(float(vals[0]),float(vals[2]),-float(vals[1]))
			# Convert the original Z-up attitude basis to Godot Y-up.
			var original := Basis(Vector3.FORWARD*-1,float(vals[3])) * Basis(Vector3.UP,float(vals[4])) * Basis(Vector3.RIGHT,float(vals[5]))
			var convert := Basis(Vector3.RIGHT,-PI/2)
			rover.basis=convert*original*convert.inverse()

func _process(dt: float) -> void:
	if demo:
		elapsed+=dt
		rover.position=Vector3(0.6*cos(elapsed*0.35),0.02,0.6*sin(elapsed*0.35))
		rover.rotation.y=-elapsed*0.35-PI/2
	if following:
		focus=focus.lerp(rover.position,clampf(dt*5,0,1))
		update_camera()
	inspector_timer+=dt
	if inspector_timer < 0.2:
		return
	inspector_timer=0
	stats.text="%s / 160,000\n%.2f m² mapped\n%d FPS · %d dirty chunks" % [str(terrain.grid.mapped),terrain.grid.mapped*0.0025,Engine.get_frames_per_second(),terrain.grid.dirty.size()]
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
	dlg.current_file="neuma_measured.ply" if ply else "neuma_cells.csv"
	dlg.add_filter("*.ply" if ply else "*.csv")
	dlg.file_selected.connect(func(path: String):
		var error := export_map(path,ply)
		status.text="Export saved" if error==OK else "Export failed: %s" % error_string(error)
		dlg.queue_free())
	dlg.canceled.connect(dlg.queue_free)
	add_child(dlg)
	dlg.popup_centered_ratio(0.7)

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
