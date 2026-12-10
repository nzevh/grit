extends SceneTree
func _initialize() -> void:
	call_deferred("run")
func run() -> void:
	var stage := NeumaEnvironment.new()
	root.add_child(stage)
	assert(stage.perimeter.get_child_count()==4)
	for i in range(4):
		stage.set_preset(i)
		assert(stage.preset==i and stage.sun.shadow_enabled)
	assert(stage.sun.light_energy<0.5)
	var materials := NeumaMaterials.build()
	assert(materials.albedo_layers.get_width()==128)
	assert(materials.normal_layers.get_layers()==6)
	assert(materials.roughness_layers.get_layers()==6)
	var bridge := NeumaBridge.new()
	root.add_child(bridge)
	var control := NeumaControl.new()
	control.bridge=bridge
	bridge.message.connect(control.ingest)
	bridge.connect_bridge("ws://127.0.0.1:18766")
	for i in range(150):
		await create_timer(.01).timeout
		if control.available: break
	assert(control.available and not control.hardware)
	control.arm()
	for i in range(150):
		await create_timer(.01).timeout
		if control.token!="": break
	assert(control.token!="")
	control.run_requested=true
	for i in range(5):
		control.step(Time.get_ticks_msec(),true,false,0,0)
		await create_timer(.05).timeout
	assert(control.token!="")
	control.step(Time.get_ticks_msec(),false,true,1,0)
	assert(control.token=="" and not control.run_requested)
	bridge.disconnect_bridge()
	print("PASS: four lighting profiles, generated PBR arrays, native dry-run handshake, lease and focus-loss disarm")
	quit()
