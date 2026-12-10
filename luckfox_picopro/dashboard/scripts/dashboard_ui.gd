extends RefCounted
# Native counterpart to web/index.html and web/style.css. No browser runtime.
const INK = Color("#ededed")
const MUTED = Color("#a1a1a1")
const GREEN = Color("#4db380")
const BG = Color("#0a0a0a")
const PANEL = Color("#0e0e0e")
const LINE = Color("#252525")
const Plot = preload("res://scripts/dashboard_plot.gd")
var app: Control
var pages: Array[Control] = []
var tabs: Array[Button] = []
var labels := {}
var charts := {}
var history := {}
var left: Control
var right: Control
var dock: Control
var toggles: HBoxContainer
var meters := {}

func style(color: Color, border: Color = LINE, margin: int = 8) -> StyleBoxFlat:
	var s := StyleBoxFlat.new()
	s.bg_color = color
	s.border_color = border
	s.set_border_width_all(1)
	s.set_corner_radius_all(3)
	s.content_margin_left = margin
	s.content_margin_right = margin
	s.content_margin_top = margin / 2.0
	s.content_margin_bottom = margin / 2.0
	return s

func theme_for() -> Theme:
	var t := Theme.new()
	var font := SystemFont.new()
	font.font_names = PackedStringArray(["IBM Plex Sans", "DejaVu Sans", "Arial"])
	t.default_font = font
	t.default_font_size = 14
	t.set_color("font_color", "Label", INK)
	for type in ["Button", "OptionButton", "CheckButton"]:
		t.set_color("font_color", type, INK)
		t.set_color("font_disabled_color", type, Color("#656565"))
		for state in ["normal","hover","pressed","disabled","focus"]:
			var c := {"normal":BG,"hover":Color("#161616"),"pressed":Color("#081c15"),"disabled":PANEL,"focus":Color("#161616")}[state] as Color
			t.set_stylebox(state,type,style(c,GREEN if state == "pressed" else LINE,8))
	t.set_stylebox("panel","PanelContainer",style(PANEL))
	t.set_stylebox("normal","LineEdit",style(BG))
	for type in ["HBoxContainer","VBoxContainer","GridContainer"]:
		t.set_constant("separation",type,6)
	return t

func box(parent: Node, horizontal := false, gap := 6) -> BoxContainer:
	var b: BoxContainer = HBoxContainer.new() if horizontal else VBoxContainer.new()
	b.add_theme_constant_override("separation",gap)
	parent.add_child(b)
	return b

func text_label(parent: Node, value: String, size_px := 14, color := INK) -> Label:
	var l := Label.new()
	l.text = value
	l.add_theme_font_size_override("font_size",size_px)
	l.add_theme_color_override("font_color",color)
	parent.add_child(l)
	return l

func mono(parent: Node, value: String, size_px := 13, color := INK) -> Label:
	var l := text_label(parent,value,size_px,color)
	var font := SystemFont.new()
	font.font_names = PackedStringArray(["IBM Plex Mono","DejaVu Sans Mono","Consolas"])
	l.add_theme_font_override("font",font)
	return l

func btn(parent: Node, title: String, action: Callable = Callable(), toggle := false) -> Button:
	var b := Button.new()
	b.text = title
	b.toggle_mode = toggle
	b.custom_minimum_size.y = 28
	b.disabled = not action.is_valid()
	if b.disabled:
		b.tooltip_text = "Monitor-only: hardware action not enabled in native dashboard"
	else:
		b.pressed.connect(action)
	parent.add_child(b)
	return b

func stretch(parent: Node) -> void:
	var spacer := Control.new()
	spacer.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	parent.add_child(spacer)

func card(parent: Node, title: String, badge := "") -> VBoxContainer:
	var p := PanelContainer.new()
	parent.add_child(p)
	p.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var v := box(p)
	var h := box(v,true)
	text_label(h,title,15)
	stretch(h)
	if not badge.is_empty(): mono(h,badge,11,MUTED)
	return v

func metric(parent: Node, title: String, key: String) -> void:
	var h := box(parent,true)
	text_label(h,title,12,MUTED)
	stretch(h)
	labels[key] = mono(h,"—",12)

func choice(parent: Node, values: Array[String], action: Callable = Callable()) -> OptionButton:
	var opt := OptionButton.new()
	for value in values: opt.add_item(value)
	parent.add_child(opt)
	if action.is_valid(): opt.item_selected.connect(action)
	else: opt.disabled = true
	return opt

func build(owner: Control) -> void:
	app = owner
	app.theme = theme_for()
	var background := ColorRect.new()
	background.color = BG
	background.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	app.add_child(background)
	var layout := VBoxContainer.new()
	layout.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	layout.add_theme_constant_override("separation",0)
	app.add_child(layout)
	var header := PanelContainer.new()
	header.add_theme_stylebox_override("panel",style(BG,LINE,12))
	layout.add_child(header)
	var top := box(header,true,6)
	top.custom_minimum_size.y = 50
	text_label(top,"⬢",26,GREEN)
	var brand := box(top,false,0)
	text_label(brand,"NEUMA",20)
	mono(brand,"ESP32-S3 × RV1106",10,MUTED)
	var status_button := btn(top,"●",connection_dialog)
	app.status = text_label(top,"OFFLINE",11,GREEN)
	app.status.clip_text = true
	app.status.custom_minimum_size.x = 95
	status_button.tooltip_text = "Configure WebSocket bridge / UDP"
	for i in range(4):
		tabs.append(btn(top,["3D Map  1","Sensors  2","NPU & UART  3","Experiments  4"][i],func(): switch(i),true))
	stretch(top)
	toggles = box(top,true,2)
	btn(toggles,"L",func(): toggle_panel(0))
	btn(toggles,"R",func(): toggle_panel(1))
	btn(toggles,"B",func(): toggle_panel(2))
	btn(top,"Clear",func(): app.demo=false; app.stop_local_session(); app.terrain.reset(); app.reset_twin())
	btn(top,"Export mesh .PLY",func(): app.export_dialog(true))
	btn(top,"Rover model",app.import_rover_dialog)
	btn(top,"Load .PLY",app.import_ply_dialog)
	var kpis := box(layout,true,0)
	var titles := ["Drive & Buses","IMU 2 kHz","NPU (6-ch)","UART1 COBS","INA226 Power","4S LiHV","ToF + US-100","5 cm Voxels"]
	for i in range(titles.size()):
		var p := PanelContainer.new()
		p.add_theme_stylebox_override("panel",style(PANEL,LINE,12))
		p.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		kpis.add_child(p)
		var v := box(p,false,2)
		text_label(v,titles[i],11,MUTED)
		labels["kpi%d" % i] = mono(v,"—",13)
	var stage := Control.new()
	stage.size_flags_vertical = Control.SIZE_EXPAND_FILL
	layout.add_child(stage)
	for i in range(4):
		var page := VBoxContainer.new()
		page.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
		stage.add_child(page)
		pages.append(page)
	build_map(pages[0])
	build_diagnostics(pages[1],false)
	build_diagnostics(pages[2],true)
	build_experiments(pages[3])
	var foot := mono(layout," MONITOR ONLY  •  DEMO IS SYNTHETIC  •  5 cm grid / 20 × 20 m",10,MUTED)
	foot.custom_minimum_size.y = 17
	switch(0)

func sidebar(parent: Node, width: int) -> VBoxContainer:
	var s := ScrollContainer.new()
	s.custom_minimum_size.x = width
	s.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	parent.add_child(s)
	var v := box(s,false,7)
	v.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	return v

func build_map(page: Control) -> void:
	var body := box(page,true,5)
	body.size_flags_vertical = Control.SIZE_EXPAND_FILL
	var l := sidebar(body,288)
	left = l.get_parent()
	var c := card(l,"Surface Classes","5×5 cm")
	app.legend = mono(c,"",13)
	for i in range(6):
		var row := box(c,true)
		var swatch := ColorRect.new()
		swatch.color = NeumaAssets.CLASS_COLORS[i]
		swatch.custom_minimum_size = Vector2(10,10)
		row.add_child(swatch)
		metric(row,NeumaGrid.CLASS_NAMES[i],"class%d"%i)
	app.legend.hide()
	c = card(l,"ESP32-S3","4W2D MG310")
	for pair in [["IMU rate","imu_ovf"],["IMU temp","imu_temp"],["Vibration RMS","rms_g"]]: metric(c,pair[0],pair[1])
	var wheels := GridContainer.new()
	wheels.columns = 2
	c.add_child(wheels)
	for i in range(4):
		var w := card(wheels,["FL / L","FR / R","W3","W4"][i])
		labels["wheel%d"%i] = mono(w,"—",11)
	for pair in [["Magnetometer","mag"],["I2C errors","i2c_err"],["SRAM / PSRAM","mem"]]: metric(c,pair[0],pair[1])
	c = card(l,"Cell inspection")
	app.inspect = mono(c,"Left-click a cell",12)
	app.inspect.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	var center := box(body,false,2)
	center.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var toolbar := box(center,true,2)
	var modes := ButtonGroup.new()
	for i in range(6):
		var b := btn(toolbar,["Realistic","Classes","Elevation","Roughness","Variance","Wire"][i],func(): app.terrain.set_view(i),true)
		b.button_group = modes
		b.button_pressed = i == 0
	var camera_bar := box(center,true,3)
	var surface := ButtonGroup.new()
	for i in range(2):
		var b := btn(camera_bar,["Surface","5 cm cubes"][i],func(): app.terrain.set_voxels(i==1),true)
		b.button_group = surface
		b.button_pressed = i == 0
	choice(camera_bar,["Orbit","Follow","Virtual FPV","Top","Rover close-up"],func(i): app.set_camera_mode(i))
	choice(camera_bar,["High","Medium","Low"],func(i): app.terrain.set_quality(i))
	var lighting_bar := box(center,true,3)
	text_label(lighting_bar,"Lighting",12,MUTED)
	choice(lighting_bar,["Daylight","Overcast","Studio","Night"],func(i): app.stage.set_preset(i))
	btn(lighting_bar,"Survey boundary",func(): app.stage.perimeter.visible=not app.stage.perimeter.visible,true).button_pressed=true
	var twin_bar := box(center,true,3)
	btn(twin_bar,"Trail",func(): app.twin.show_path=not app.twin.show_path,true).button_pressed=true
	btn(twin_bar,"Range rays",func(): app.twin.show_rays=not app.twin.show_rays,true).button_pressed=true
	btn(twin_bar,"Contacts",func(): app.twin.show_contacts=not app.twin.show_contacts,true).button_pressed=true
	btn(twin_bar,"Kit model",func(): app.twin.model.restore_visual())
	labels["twin_state"]=mono(twin_bar,"Awaiting telemetry",11,MUTED)
	labels["twin_state"].tooltip_text="ToF from raw ESP32 packets, US-100 near range indicative; electronics mount locations illustrative"
	var playback_bar:=box(center,true,3)
	btn(playback_bar,"Capture JSONL",app.local_capture_dialog)
	btn(playback_bar,"Replay JSONL",app.replay_dialog)
	btn(playback_bar,"Stop local",func(): app.stop_local_session(); app.status.text="Local capture/replay stopped")
	app.view = SubViewportContainer.new()
	app.view.stretch = true
	app.view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	app.view.size_flags_vertical = Control.SIZE_EXPAND_FILL
	center.add_child(app.view)
	var viewport := SubViewport.new()
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	viewport.handle_input_locally = false
	app.view.add_child(viewport)
	app.view.gui_input.connect(app.on_view_input)
	app.world = Node3D.new()
	viewport.add_child(app.world)
	app.make_world()
	labels["hud"] = mono(center,"X 0.00m · Y 0.00m · Z 0.00m | STRAIGHT",12)
	var r := sidebar(body,296)
	right = r.get_parent()
	c = card(r,"RV1106 NPU","RKNPU2")
	var banner := card(c,"LIVE PREDICTION")
	labels["pred"] = mono(banner,"—",19,GREEN)
	for pair in [["Latency","npu_ms"],["Window → class RTT","rtt_us"],["COBS frames / drops","cobs"],["Cortex-A7","cpu"],["RAM free","lf_ram_mb"]]: metric(c,pair[0],pair[1])
	c = card(r,"Pose & Slip","MODE 2")
	for pair in [["Mapped / wheel cells","mapped"],["Position","pose"],["Roll / Pitch / Yaw","rpy"],["Wheel speed L / R","speed"],["Steering ωz","gz"],["Z drift","z_drift"],["Slip score","slip"],["Yaw residual","cue_yaw"],["Current excess","cue_cur"],["Vibration vs speed","cue_vib"]]: metric(c,pair[0],pair[1])
	for pair in [["Yaw residual","cue_yaw"],["Current excess","cue_cur"],["Vibration vs speed","cue_vib"]]:
		var meter := ProgressBar.new()
		meter.max_value = 1.0
		meter.show_percentage = false
		meter.custom_minimum_size.y = 5
		meter.add_theme_stylebox_override("background",style(Color("#161616"),LINE,0))
		meter.add_theme_stylebox_override("fill",style(GREEN,GREEN,0))
		c.add_child(meter)
		meters[pair[1]] = meter
	app.stats = mono(c,"",11,MUTED)
	app.diagnostics = mono(c,"",11,MUTED)
	app.diagnostics.hide()
	var d := box(page,true,5)
	dock = d
	c = card(d,"Mode & Safety","GUARDED")
	var h := box(c,true)
	btn(h,"Mode 1: Log",func(): app.control.select_mode(0))
	btn(h,"Mode 2: Map",func(): app.control.select_mode(1))
	h = box(c,true)
	btn(h,"Run",func():
		if app.demo: app.demo_paused=false
		elif app.control.token!="": app.control.run_requested=true)
	btn(h,"Pause",func(): app.demo_paused=true; app.control.pause())
	btn(h,"Disarm",func(): app.demo_paused=true; app.control.disarm())
	h = box(c,true)
	var emergency := btn(h,"SOFT STOP",func(): app.control.stop())
	emergency.add_theme_color_override("font_disabled_color",Color("#e5484d"))
	btn(h,"Arm",app.arm_dialog)
	labels["guard"]=mono(c,"Monitor only",11,MUTED)
	btn(c,"Demo terrain",app.load_demo)
	c = card(d,"Mode 1 .NPZ Recorder","GUARDED")
	h = box(c,true)
	choice(h,["Loc A","Loc B"],func(i): app.control.location=["locA","locB"][i])
	choice(h,["30 s","10 s","60 s","120 s"],func(i): app.control.duration=[30,10,60,120][i])
	btn(h,"REC .NPZ",func(): app.control.record(true))
	btn(h,"Save",func(): app.control.record(false))
	h = box(c,true)
	choice(h,["Tile","Asphalt","Gravel","Grass","Lifted"],func(i): app.control.surface=i)
	h = box(c,true)
	mono(h,"Commissioning cap: 0.30 m/s",11,MUTED)
	h = box(c,true)
	var smooth := CheckButton.new()
	smooth.text = "Auto smooth"
	smooth.button_pressed = true
	smooth.toggled.connect(func(on): app.terrain.set_smoothing_enabled(on))
	h.add_child(smooth)
	text_label(h,"SMOOTH",11,MUTED)
	var strength := HSlider.new()
	strength.max_value = 1
	strength.step = 0.05
	strength.value = 0.8
	strength.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	h.add_child(strength)
	var percentage := mono(h,"80%",11)
	strength.value_changed.connect(func(v): percentage.text="%d%%"%roundi(v*100); app.terrain.set_smoothing(v))
	labels["rec"] = mono(c,"IDLE · — samples",12,MUTED)
	c = card(d,"Drive (20 Hz)","HOLD TO DRIVE")
	h = box(c,true)
	btn(h,"Manual")
	btn(h,"Cruise")
	btn(h,"Sim auto",app.load_demo)
	h = box(c,true)
	var stick := preload("res://scripts/dashboard_joystick.gd").new()
	stick.custom_minimum_size = Vector2(70,70)
	h.add_child(stick)
	var keys := box(h)
	var grid := GridContainer.new()
	grid.columns = 3
	keys.add_child(grid)
	grid.add_child(Control.new())
	btn(grid,"W")
	grid.add_child(Control.new())
	for key in ["A","S","D"]: btn(grid,key)
	btn(keys,"HOLD SPACE")
	text_label(c,"Space + WASD · 0.30 m/s cap",12,MUTED)

func switch(i: int) -> void:
	if i!=0: app.control.disarm()
	for j in range(pages.size()):
		pages[j].visible = j == i
		tabs[j].set_pressed_no_signal(j==i)
	toggles.visible = i == 0

func toggle_panel(i: int) -> void:
	var p: Control = [left,right,dock][i]
	p.visible = not p.visible

func connection_dialog() -> void:
	var dialog := Window.new()
	dialog.title = "WebSocket bridge"
	dialog.size = Vector2i(580,160)
	var v := box(dialog)
	v.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT,Control.PRESET_MODE_MINSIZE,12)
	text_label(v,"Monitor telemetry only. Secure rover before connecting.",14,MUTED)
	app.url = LineEdit.new()
	app.url.text = "ws://127.0.0.1:8766"
	v.add_child(app.url)
	var h := box(v,true)
	btn(h,"Connect",func(): app.connect_live(); dialog.queue_free())
	btn(h,"UDP",func(): app.connect_udp(); dialog.queue_free())
	btn(h,"Disconnect",func(): app.bridge.disconnect_bridge(); app.udp.stop(); app.demo=false; app.stop_local_session(); dialog.queue_free())
	dialog.close_requested.connect(dialog.queue_free)
	app.add_child(dialog)
	dialog.popup_centered(Vector2i(580,160))

func page_grid(page: Control, eyebrow: String, title: String) -> GridContainer:
	text_label(page,eyebrow.to_upper(),12,GREEN)
	text_label(page,title,25)
	var g := GridContainer.new()
	g.columns = 3
	g.size_flags_vertical = Control.SIZE_EXPAND_FILL
	page.add_child(g)
	return g

func chart(parent: Node, title: String, key: String, kind := 0) -> void:
	var c := card(parent,title)
	(c.get_parent() as Control).size_flags_vertical = Control.SIZE_EXPAND_FILL
	var p := Plot.new()
	p.kind = kind
	p.custom_minimum_size = Vector2(180,95)
	p.size_flags_vertical = Control.SIZE_EXPAND_FILL
	c.add_child(p)
	charts[key] = p

func build_diagnostics(page: Control,npu: bool) -> void:
	var g := page_grid(page,"Inference" if npu else "Telemetry","NPU & UART" if npu else "Sensors & DSP")
	if not npu:
		for pair in [["Accel (5 Hz HPF)","accel",0],["Vibration FFT","fft",1],["ToF 8×8 depth (mm)","tof",2],["Current & power","current",0],["PID velocity tracking","pid",0],["Heading, ωz & US-100","heading",0]]: chart(g,pair[0],pair[1],pair[2])
	else:
		for pair in [["Input tensor (1,6,1,256)","tensor",2],["Softmax output","probs",1],["Thread load","cpu_chart",0],["Kalman height","height",0]]: chart(g,pair[0],pair[1],pair[2])
		var c := card(g,"UART1 COBS inspector","921,600 baud")
		labels["uart_log"] = mono(c,"Awaiting telemetry",12,GREEN)
		btn(c,"Simulate EMI fault",func():
			if app.demo: labels["uart_log"].text="SIMULATED CRC fault · no packet transmitted")

func build_experiments(page: Control) -> void:
	var g := page_grid(page,"Validation","Experiments")
	for pair in [["Exp 1: confusion matrix (Loc B)","confusion",2],["Exp 2: channel ablation","ablation",1],["Exp 5 & 8: loop closure","closure",0]]: chart(g,pair[0],pair[1],pair[2])
	var c := card(page,"Ten-experiment validation matrix","Project NEUMA")
	var table := GridContainer.new()
	table.columns = 5
	c.add_child(table)
	for h in ["Experiment","Protocol","Metric","Target","Status"]: text_label(table,h,12,GREEN)
	var names := ["Terrain classification","Input ablation","Speed robustness","Quantization & latency","Odometry loop drift","Slip detection","Height accuracy","Whole-map quality","Split arch & glass","Lights-off run"]
	var metrics := ["Macro-F1","Δ Macro-F1","ΔF1","ΔF1 / cos / ms","Return-to-start error","Slip-flag hit rate","Height RMSE (mm)","Height RMSE / cell acc","IMU OVF / glass flag","Δ vs lit baseline"]
	var protocols := ["Train Loc A, test held-out Loc B","3-ch → 4-ch → 5-ch → 6-ch","Train 0.20 & 0.35, test 0.50 m/s","FP32 ONNX vs INT8 .rknn","4 m square, 5 CW + 5 CCW","Tape vs loose gravel/sand","15% ramp, 3.5 cm step vs laser","Multi-surface raw vs loop-closed","ESP32 + Luckfox vs single board","Multi-surface course at 0 lux"]
	var targets := ["Held-out Loc B","Steering robustness","Speed-conditioned","~0.86 ms · cos ≥ 0.985","Calibrated Dw & b","3-cue + 4WD diff","1D Kalman ToF","5×5 cm grid","0 OVF · sonar hit","Camera-free parity"]
	for i in range(10):
		text_label(table,"%d. %s"%[i+1,names[i]],12)
		text_label(table,protocols[i],12,MUTED)
		text_label(table,metrics[i],12,MUTED)
		text_label(table,targets[i],12,MUTED)
		text_label(table,"AWAITING RESULTS",11,MUTED)
	var h := box(page,true)
	btn(h,"Download smooth terrain .PLY",func(): app.export_dialog(true))
	btn(h,"Download 5 cm grid .CSV",func(): app.export_dialog(false))

func val(key: String, suffix := "") -> String:
	var v: Variant = app.telemetry.get(key)
	return "—" if v == null else str(v)+suffix

func set_label(key: String,value: String) -> void:
	if labels.has(key): labels[key].text = value

func capture(packet: Dictionary) -> void:
	for pair in [["accel","ax"],["current","cur_ema"],["pid","speed"],["heading","gz"],["cpu_chart","lf_cpu"],["height","z"]]:
		if NeumaGrid.is_number(packet.get(pair[1])):
			if not history.has(pair[0]): history[pair[0]] = []
			var data: Array = history[pair[0]]
			data.append(float(packet[pair[1]]))
			if data.size()>120: data.pop_front()
			charts[pair[0]].values = data
			charts[pair[0]].queue_redraw()

func refresh() -> void:
	set_label("guard",app.control.status)
	var t: Dictionary = app.telemetry
	for key in ["imu_ovf","imu_temp","rms_g","i2c_err","npu_ms","rtt_us","lf_ram_mb","gz","z_drift","slip","cue_yaw","cue_cur","cue_vib"]: set_label(key,val(key))
	for key in meters:
		meters[key].value = clampf(float(t[key]),0,1) if NeumaGrid.is_number(t.get(key)) else 0.0
	set_label("kpi0","%s wheels"%val("num_wheels"))
	set_label("kpi1","OVF "+val("imu_ovf"))
	set_label("kpi2",val("npu_ms"," ms"))
	set_label("kpi3",val("rtt_us"," µs"))
	set_label("kpi4",val("cur_ema"," A"))
	set_label("kpi5",val("batt_v"," V"))
	set_label("kpi6",val("us100_mm"," mm"))
	set_label("kpi7","%d / 160,000"%app.terrain.grid.mapped)
	for i in range(6): set_label("class%d"%i,str(app.terrain.grid.class_counts[i]))
	set_label("mapped","%d / —"%app.terrain.grid.mapped)
	set_label("speed",val("v_wheels"," m/s"))
	set_label("pred",val("npu_class")+" · "+val("npu_conf","%"))
	set_label("cpu",val("lf_cpu","%")+" · "+val("lf_temp"," °C"))
	set_label("cobs",val("rx_win")+" win / "+val("crc_drops")+" drops")
	set_label("mag",val("mx")+" / "+val("my")+" / "+val("mz"))
	set_label("mem",val("sram_b"," B")+" / "+val("psram_b"," B"))
	set_label("rec","Saved: "+val("filename") if t.get("type")=="rec_saved" else "Recording: "+val("recording")+" · "+val("raw_samples")+" samples")
	set_label("twin_state","%s · ToF %d/64"%[app.twin.source,app.twin.valid_zones if app.twin.rays_mesh.visible else 0])
	var p: Vector3 = app.rover.position
	var coords := "%.2f, %.2f, %.2f m"%[p.x,-p.z,p.y]
	set_label("pose",coords)
	set_label("hud","X / Y / Z  "+coords+"  |  ωz "+val("gz"))
	set_label("rpy",val("roll")+" / "+val("pitch")+" / "+val("yaw"))
	for i in range(4):
		var amps: Array = t.get("ina_amps",[]) if t.get("ina_amps",[]) is Array else []
		var speeds: Array = t.get("v_wheels",[]) if t.get("v_wheels",[]) is Array else []
		set_label("wheel%d"%i,"%s A · %s m/s"%[str(amps[i]) if i<amps.size() else "—",str(speeds[i]) if i<speeds.size() else "—"])
	for pair in [["tof","dist_mm"],["probs","probs"]]:
		if t.get(pair[1]) is Array:
			charts[pair[0]].values = t[pair[1]]
			charts[pair[0]].queue_redraw()

func clear_history() -> void:
	history.clear()
	for plot in charts.values():
		plot.values = []
		plot.queue_redraw()
