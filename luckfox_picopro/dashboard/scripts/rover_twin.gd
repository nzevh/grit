class_name NeumaRoverTwin
extends Node3D
## Receive-only visualization. No simulated wheel motion is used as live data.
const Model = preload("res://scripts/rover_model.gd")
const Grid = preload("res://scripts/terrain_grid.gd")
const MAX_TRAIL := 2048
const STALE_MS := 1000
var model: NeumaRoverModel
var path_mesh: MeshInstance3D
var rays_mesh: MeshInstance3D
var contacts_mesh: MeshInstance3D
var us_mesh: MeshInstance3D
var us_time := -1
var path: PackedVector3Array = []
var angles := Vector2.ZERO
var velocity := Vector2.ZERO
var encoder_last: Array = []
var encoder_time := -1
var speed_time := -1
var pose_time := -1
var tof_time := -1
var slip := -1.0
var encoder_mode := false
var source := "Awaiting telemetry"
var show_path := true
var show_rays := true
var show_contacts := true
var valid_zones := 0
var last_distance_mm := -1.0
var ray_material := StandardMaterial3D.new()
var path_material := StandardMaterial3D.new()
var contact_material := StandardMaterial3D.new()
var pose_basis := Basis.IDENTITY

func _ready() -> void:
	# The twin controller is world-space, while the model has the actual pose.
	model=Model.new()
	model.name="Rover"
	add_child(model)
	for m in [ray_material,path_material,contact_material]:
		m.shading_mode=BaseMaterial3D.SHADING_MODE_UNSHADED
		m.vertex_color_use_as_albedo=true
		m.cull_mode=BaseMaterial3D.CULL_DISABLED
	path_mesh=MeshInstance3D.new()
	path_mesh.material_override=path_material
	path_mesh.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(path_mesh)
	rays_mesh=MeshInstance3D.new()
	rays_mesh.material_override=ray_material
	rays_mesh.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(rays_mesh)
	contacts_mesh=MeshInstance3D.new()
	contacts_mesh.material_override=contact_material
	contacts_mesh.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(contacts_mesh)
	us_mesh=MeshInstance3D.new()
	us_mesh.material_override=ray_material
	us_mesh.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(us_mesh)

# Firmware convention: Rz(yaw) Ry(pitch) Rx(roll); world [X,Y,Z] -> [X,Z,-Y].
static func to_godot(p: Vector3) -> Vector3:
	return Vector3(p.x,p.z,-p.y)

static func attitude(yaw: float,pitch: float,roll: float) -> Basis:
	var convert:=Basis(Vector3.RIGHT,-PI/2)
	var firmware:=Basis(Vector3.BACK,yaw)*Basis(Vector3.UP,pitch)*Basis(Vector3.RIGHT,roll)
	return convert*firmware*convert.inverse()

static func ray_direction(index: int) -> Vector3:
	var row:=index/8
	var col:=index%8
	var step:=deg_to_rad(45.0)/8
	var raw:=Vector3(1,tan((3.5-col)*step),tan((3.5-row)*step)).normalized()
	var c:=cos(Model.TOF_TILT)
	var s:=sin(Model.TOF_TILT)
	return to_godot(Vector3(c*raw.x+s*raw.z,raw.y,-s*raw.x+c*raw.z))

func reset_session() -> void:
	path.clear()
	path_mesh.mesh=null
	rays_mesh.mesh=null
	contacts_mesh.mesh=null
	us_mesh.mesh=null
	us_time=-1
	angles=Vector2.ZERO
	velocity=Vector2.ZERO
	encoder_last.clear()
	encoder_time=-1
	speed_time=-1
	pose_time=-1
	tof_time=-1
	slip=-1.0
	encoder_mode=false
	valid_zones=0
	last_distance_mm=-1
	source="Awaiting telemetry"
	model.position=Vector3.ZERO
	model.basis=Basis.IDENTITY
	model.visible=false
	for w in model.wheels: w.rotation.z=0
	for c in model.casters: c.rotation.y=0
	for w in model.caster_wheels: w.rotation.z=0

func set_pose(p: Vector3,b: Basis,now: int) -> void:
	model.position=p
	model.basis=b
	model.visible=true
	pose_time=now
	pose_basis=b
	var point:=p+Vector3(0,.004,0)
	if path.is_empty() or path[-1].distance_to(point)>=.02:
		# Discontinuous pose jumps split the path rather than inventing a link.
		if not path.is_empty() and path[-1].distance_to(point)>1.0: path.clear()
		path.append(point)
		if path.size()>MAX_TRAIL: path.remove_at(0)
		update_path()

func update_path() -> void:
	if path.size()<2:
		path_mesh.mesh=null
		return
	var m:=ImmediateMesh.new()
	m.surface_begin(Mesh.PRIMITIVE_LINE_STRIP)
	for point in path:
		m.surface_set_color(Color("#4db380"))
		m.surface_add_vertex(point)
	m.surface_end()
	path_mesh.mesh=m

func ingest(data: Dictionary,now: int = -1) -> void:
	if now<0: now=Time.get_ticks_msec()
	var kind:=str(data.get("type",""))
	if kind in ["esp32_pose","neuma_dual_telemetry"]:
		var vals: Array=[data.get("x"),data.get("y"),data.get("z"),data.get("yaw"),data.get("pitch"),data.get("roll")]
		if vals.all(Grid.is_number):
			set_pose(to_godot(Vector3(vals[0],vals[1],vals[2])),attitude(vals[3],vals[4],vals[5]),now)
	if Grid.is_number(data.get("slip")): slip=clampf(float(data.slip),0,1)
	if kind in ["esp32_sys_diag","neuma_dual_telemetry"]:
		# The firmware already sign-corrects cumulative counts. Never apply kEncSign twice.
		var counts: Variant=data.get("pcnt")
		var speeds: Variant=data.get("v_wheels")
		var supported: bool = data.get("num_wheels",2)==2
		if not supported:
			velocity=Vector2.ZERO
			speed_time=-1
			encoder_last.clear()
			encoder_mode=false
			source="Unsupported drive layout (4W2D model)"
		else:
			if speeds is Array and speeds.size()>=2 and Grid.is_number(speeds[0]) and Grid.is_number(speeds[1]):
				velocity=Vector2(clampf(speeds[0],-.8,.8),clampf(speeds[1],-.8,.8))
				speed_time=now
			if counts is Array and counts.size()>=2 and Grid.is_number(counts[0]) and Grid.is_number(counts[1]):
				if encoder_last.size()==2 and encoder_mode and now>=encoder_time and now-encoder_time<=STALE_MS:
					var delta:=Vector2(float(counts[0])-encoder_last[0],float(counts[1])-encoder_last[1])
					var bound:=.8*float(now-encoder_time)/1000.0/(TAU*Model.WHEEL_RADIUS)*Model.COUNTS_PER_REV+80
					if absf(delta.x)<=bound and absf(delta.y)<=bound:
						angles+=delta*TAU/Model.COUNTS_PER_REV
						if speed_time!=now and now>encoder_time:
							velocity=(delta*TAU*Model.WHEEL_RADIUS/Model.COUNTS_PER_REV/(float(now-encoder_time)/1000)).clamp(Vector2(-.8,-.8),Vector2(.8,.8))
							speed_time=now
				encoder_last=[float(counts[0]),float(counts[1])]
				encoder_time=now
				encoder_mode=true
				source="PCNT encoder"
			elif speed_time==now:
				encoder_last.clear()
				encoder_mode=false
				source="Wheel-speed estimate"
	if kind in ["esp32_tof","esp32_sys_diag","neuma_dual_telemetry"] and Grid.is_number(data.get("us100_mm")):
		last_distance_mm=float(data.us100_mm)
		update_ultrasonic(now)
	if kind=="esp32_tof" and pose_time>=0 and now-pose_time<=STALE_MS:
		update_rays(data,now)

func update_ultrasonic(now: int) -> void:
	us_mesh.mesh=null
	# Same near-obstacle range gate as TerrainMapper; the physical module
	# position is not calibrated in the repository, so the overlay is indicative.
	if pose_time<0 or now-pose_time>STALE_MS or last_distance_mm<25 or last_distance_mm>450: return
	var start:=model.position+model.basis*Model.ULTRASONIC_ORIGIN
	var end:=start+model.basis*Vector3(last_distance_mm*.001,0,0)
	var m:=ImmediateMesh.new()
	m.surface_begin(Mesh.PRIMITIVE_LINES)
	m.surface_set_color(Color("#e6a15a")); m.surface_add_vertex(start)
	m.surface_set_color(Color("#e6a15a")); m.surface_add_vertex(end)
	m.surface_end()
	us_mesh.mesh=m
	us_time=now

func update_rays(data: Dictionary,now: int) -> void:
	var distances: Variant=data.get("dist_mm")
	var statuses: Variant=data.get("status")
	valid_zones=0
	rays_mesh.mesh=null
	if not distances is Array or not statuses is Array or distances.size()!=64 or statuses.size()!=64: return
	var m:=ImmediateMesh.new()
	var start:=model.position+model.basis*Model.TOF_ORIGIN
	m.surface_begin(Mesh.PRIMITIVE_LINES)
	for i in range(64):
		if not Grid.is_number(distances[i]) or statuses[i] not in [5,9]: continue
		var dist:=float(distances[i])*.001
		if dist<.05 or dist>2.2: continue
		var local_hit:=Model.TOF_ORIGIN+ray_direction(i)*dist
		if local_hit.y>.35: continue
		var color:=Color("#4db380") if statuses[i]==5 else Color("#d2a15c")
		m.surface_set_color(color)
		m.surface_add_vertex(start)
		m.surface_set_color(color)
		m.surface_add_vertex(model.position+model.basis*local_hit)
		valid_zones+=1
	if valid_zones>0:
		m.surface_end()
		rays_mesh.mesh=m
	tof_time=now

func demo_step(dt: float,elapsed: float,now: int) -> void:
	var theta:=elapsed*.35
	var p:=Vector3(.6*cos(theta),.02,.6*sin(theta))
	var heading:=-theta-PI/2
	set_pose(p,Basis(Vector3.UP,heading),now)
	var speed:=.6*.35
	var omega:=-.35
	velocity=Vector2(speed-omega*Model.KINEMATIC_TRACK/2,speed+omega*Model.KINEMATIC_TRACK/2)
	speed_time=now
	encoder_mode=false
	source="Synthetic demo"
	slip=-1.0
	animate(dt,now)

func animate(dt: float,now: int) -> void:
	var fresh:=speed_time>=0 and now-speed_time<=STALE_MS
	var v:=velocity if fresh else Vector2.ZERO
	if not encoder_mode and fresh: angles+=v*minf(dt,.1)/Model.WHEEL_RADIUS
	if not fresh and (encoder_time<0 or now-encoder_time>STALE_MS) and source!="Awaiting telemetry": source="Stale / stopped animation"
	angles=Vector2(fposmod(angles.x,TAU),fposmod(angles.y,TAU))
	for i in range(2):
		model.wheels[i].rotation.z=-angles[i]
		var forward:=(v.x+v.y)*.5
		var omega:=(v.y-v.x)/Model.KINEMATIC_TRACK
		var lateral:=.024 if i==0 else -.024
		var vx:=forward-omega*lateral
		var vy:=omega*.094
		var speed:=Vector2(vx,vy).length()
		if speed>.01:
			var caster:=model.casters[i]
			caster.rotation.y=lerp_angle(caster.rotation.y,atan2(vy,vx),clampf(dt*10,0,1))
			model.caster_wheels[i].rotation.z=fposmod(model.caster_wheels[i].rotation.z-speed*minf(dt,.1)/Model.CASTER_RADIUS,TAU)
	path_mesh.visible=show_path
	rays_mesh.visible=show_rays and tof_time>=0 and now-tof_time<=STALE_MS
	us_mesh.visible=show_rays and us_time>=0 and now-us_time<=STALE_MS
	contacts_mesh.visible=show_contacts and model.visible and pose_time>=0 and now-pose_time<=STALE_MS

func update_contacts(grid: NeumaGrid) -> void:
	# Geometric projected contacts, not measured wheel forces or per-wheel slip.
	if not model.visible: return
	var m:=ImmediateMesh.new()
	m.surface_begin(Mesh.PRIMITIVE_LINES)
	var points: Array[Vector3]=[Vector3(0,0,-Model.VISUAL_HALF_TRACK),Vector3(0,0,Model.VISUAL_HALF_TRACK)]
	for w in model.caster_wheels:
		points.append(model.to_local(w.global_position)-Vector3(0,Model.CASTER_RADIUS,0))
	for local in points:
		var p:=model.position+model.basis*local
		var gx:=floori(p.x/Grid.CELL+Grid.ORIGIN)
		var gy:=floori(-p.z/Grid.CELL+Grid.ORIGIN)
		var known:=gx>=0 and gx<Grid.DIM and gy>=0 and gy<Grid.DIM and grid.valid[gy*Grid.DIM+gx]!=0
		var col:=Color("#4db380") if known else Color("#87939f")
		if slip>=.5: col=Color("#e5484d")
		if known: p.y=grid.heights[gy*Grid.DIM+gx]+.005
		for axis in [Vector3.RIGHT,Vector3.BACK]:
			m.surface_set_color(col); m.surface_add_vertex(p-axis*.009)
			m.surface_set_color(col); m.surface_add_vertex(p+axis*.009)
	m.surface_end()
	contacts_mesh.mesh=m
