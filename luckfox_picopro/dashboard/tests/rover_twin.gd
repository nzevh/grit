extends SceneTree
const Twin=preload("res://scripts/rover_twin.gd")
const Model=preload("res://scripts/rover_model.gd")
const Replay=preload("res://scripts/rover_replay.gd")
const Grid=preload("res://scripts/terrain_grid.gd")

func _initialize() -> void:
	call_deferred("run")

func require(ok: bool,msg: String) -> bool:
	if not ok:
		push_error(msg)
		quit(1)
	return ok

func run() -> void:
	var t:=Twin.new()
	root.add_child(t)
	await process_frame
	if not require(t.model.wheels.size()==2 and t.model.casters.size()==2 and t.model.caster_wheels.size()==2,"4W2D articulated model"): return
	if not require(is_equal_approx(t.model.wheels[0].position.distance_to(t.model.wheels[1].position),.126),"product sheet visual track"): return
	if not require(is_equal_approx(Model.KINEMATIC_TRACK,.145) and is_equal_approx(Model.WHEEL_RADIUS,.024),"firmware calibration constants"): return
	if not require(t.model.plate_open(44,0) and t.model.plate_open(-20,-42) and not t.model.plate_open(115,0),"perforation pattern"): return
	if not require(t.model.body.get_node("VL53L8CX_OpticalOrigin").position.is_equal_approx(Vector3(.080,.115,0)),"mapper lens origin"): return
	# Compare coordinate conversion against firmware Rz Ry Rx explicitly.
	var yaw:=.63
	var pitch:=-.27
	var roll:=.18
	var p:=Vector3(.12,.04,.11)
	var cy:=cos(yaw); var sy:=sin(yaw)
	var cp:=cos(pitch); var sp:=sin(pitch)
	var cr:=cos(roll); var sr:=sin(roll)
	var expected:=Vector3(
		cy*cp*p.x+(cy*sp*sr-sy*cr)*p.y+(cy*sp*cr+sy*sr)*p.z,
		sy*cp*p.x+(sy*sp*sr+cy*cr)*p.y+(sy*sp*cr-cy*sr)*p.z,
		-sp*p.x+cp*sr*p.y+cp*cr*p.z)
	if not require((Twin.attitude(yaw,pitch,roll)*Twin.to_godot(p)).is_equal_approx(Twin.to_godot(expected)),"firmware attitude matrix parity"): return
	t.reset_session()
	t.ingest({"type":"esp32_pose","x":1.0,"y":2.0,"z":.1,"yaw":PI/2,"pitch":0,"roll":0},1000)
	if not require(t.model.position.is_equal_approx(Vector3(1,.1,-2)) and (t.model.basis*Vector3.RIGHT).is_equal_approx(Vector3.FORWARD),"pose and yaw coordinate conversion"): return
	t.ingest({"type":"esp32_sys_diag","num_wheels":2,"pcnt":[300,400],"v_wheels":[.3,.3]},1000)
	t.ingest({"type":"esp32_sys_diag","num_wheels":2,"pcnt":[560,140],"v_wheels":[.3,-.3]},1100)
	# Count deltas are bounded using the configured maximum speed and elapsed time.
	# A 260-count jump at 100 ms is valid at 0.38 m/s.
	if not require(is_equal_approx(t.angles.x,PI/2) and is_equal_approx(t.angles.y,-PI/2),"signed encoder quarter turn"): return
	t.animate(.01,1100)
	if not require(is_equal_approx(t.model.wheels[0].rotation.z,-PI/2),"wheel spin axis"): return
	var angle:=t.angles
	t.ingest({"type":"esp32_sys_diag","num_wheels":2,"pcnt":[560,140],"v_wheels":[.3,-.3]},1200)
	t.animate(.1,1200)
	if not require(t.angles.is_equal_approx(angle),"duplicate counts do not double integrate speeds"): return
	t.ingest({"type":"esp32_sys_diag","num_wheels":2,"pcnt":[999999,-999999]},1300)
	if not require(t.angles.is_equal_approx(angle),"discontinuous count rebasing"): return
	t.ingest({"type":"esp32_sys_diag","num_wheels":2,"v_wheels":[.24,.24]},1400)
	t.animate(.1,1400)
	if not require(is_equal_approx(t.angles.x, fposmod(angle.x+1.0,TAU)),"velocity-only fallback"): return
	var stopped:=t.angles
	t.animate(.1,3000)
	if not require(t.angles.is_equal_approx(stopped),"stale speed freezes wheel animation"): return
	t.reset_session()
	t.ingest({"type":"esp32_pose","x":0,"y":0,"z":0,"yaw":0,"pitch":0,"roll":0},4000)
	var distances:=[]; distances.resize(64); distances.fill(200)
	var statuses:=[]; statuses.resize(64); statuses.fill(5)
	statuses[0]=0; statuses[1]=9; distances[2]=3000
	t.ingest({"type":"esp32_tof","dist_mm":distances,"status":statuses,"us100_mm":120},4001)
	t.animate(.01,4001)
	if not require(t.valid_zones==62 and t.rays_mesh.mesh!=null and t.us_mesh.mesh!=null,"valid ToF and ultrasound filtering"): return
	if not require(Twin.ray_direction(0).is_normalized() and Twin.ray_direction(0).z<0 and Twin.ray_direction(63).z>0,"ToF direction ordering"): return
	t.animate(.01,5200)
	if not require(not t.rays_mesh.visible and not t.us_mesh.visible,"stale ranges hidden"): return
	t.ingest({"type":"esp32_pose","x":.1,"y":0,"z":0,"yaw":0,"pitch":0,"roll":0},5201)
	if not require(t.path.size()==2 and t.path_mesh.mesh!=null,"trajectory constructed"): return
	t.ingest({"type":"esp32_pose","x":4,"y":0,"z":0,"yaw":0,"pitch":0,"roll":0},5202)
	if not require(t.path.size()==1 and t.path_mesh.mesh==null,"discontinuous trail clears old mesh"): return
	t.reset_session()
	if not require(t.path.is_empty() and not t.model.visible and t.angles==Vector2.ZERO and t.valid_zones==0,"session reset"): return

	var r:=Replay.new()
	var path:="user://neuma_twin_test.jsonl"
	if not require(r.start_capture(path,1000),"local capture open"): return
	r.capture({"type":"esp32_pose","x":1,"y":2,"z":.1,"yaw":0,"pitch":0,"roll":0},1000)
	r.capture({"type":"esp32_sys_diag","pcnt":[1,2]},1100)
	r.stop_capture()
	if not require(r.load_file(path),"valid local replay loads"): return
	r.start_playback(2000)
	if not require(r.drain(2000).size()==1 and r.drain(2099).is_empty() and r.drain(2100).size()==1 and not r.playing,"timed playback"): return
	var app = preload("res://scenes/main.tscn").instantiate()
	root.add_child(app)
	await process_frame
	for i in range(5):
		app.set_camera_mode(i)
		if not require(app.camera_mode==i,"camera mode selection"): return
	if not require(app.start_replay(path) and not app.demo,"application replay starts offline"): return
	var deadline:=Time.get_ticks_msec()+2000
	while app.replay.playing and Time.get_ticks_msec()<deadline: await process_frame
	if not require(not app.replay.playing and app.rover.position.is_equal_approx(Vector3(1,.1,-2)),"application replay applies pose"): return
	DirAccess.remove_absolute(ProjectSettings.globalize_path(path))
	print("PASS: 4W2D geometry, calibrated constants, pose matrix, encoder/speed animation, stale ranges, trajectory, reset, capture/replay")
	quit(0)
