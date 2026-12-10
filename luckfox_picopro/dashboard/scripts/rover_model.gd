class_name NeumaRoverModel
extends Node3D
## Metres; +X forward, +Y up, +Z right. Product-sheet geometry from web/script.js.
## Electronics placement is illustrative; calibrated ToF origin follows MapperConfig.
const WHEEL_RADIUS := 0.024
const WHEEL_WIDTH := 0.019
const VISUAL_HALF_TRACK := 0.063
const KINEMATIC_TRACK := 0.145
const COUNTS_PER_REV := 1040.0
const CASTER_RADIUS := 0.0127
const TOF_ORIGIN := Vector3(0.080,0.115,0)
const TOF_TILT := deg_to_rad(35.0)
const ULTRASONIC_ORIGIN := Vector3(0.108,0.071,0) # illustrative mount, not calibrated
var wheels: Array[Node3D] = []
var casters: Array[Node3D] = []
var caster_wheels: Array[Node3D] = []
var electronics: Node3D
var body: Node3D
var imported: Node3D
var mats := {}
var export_static := false

func mat(c: String, rough: float, metal: float = 0.0) -> StandardMaterial3D:
	var m := StandardMaterial3D.new()
	m.albedo_color = Color(c)
	m.roughness = rough
	m.metallic = metal
	return m

func node_at(parent: Node3D, id: String, pos: Vector3) -> Node3D:
	var n := Node3D.new()
	n.name = id
	n.position = pos
	parent.add_child(n)
	return n

func mesh_at(parent: Node3D, mesh: Mesh, material: Material, pos: Vector3, rot := Vector3.ZERO) -> MeshInstance3D:
	var n := MeshInstance3D.new()
	n.mesh = mesh
	n.material_override = material
	n.position = pos
	n.rotation = rot
	parent.add_child(n)
	return n

func box(parent: Node3D,size: Vector3,pos: Vector3,key: String,rot := Vector3.ZERO) -> MeshInstance3D:
	var m := BoxMesh.new()
	m.size=size
	return mesh_at(parent,m,mats[key],pos,rot)

func cylinder(parent: Node3D,r: float,h: float,pos: Vector3,key: String,axis_z := false,segments := 24) -> MeshInstance3D:
	var m := CylinderMesh.new()
	m.top_radius=r
	m.bottom_radius=r
	m.height=h
	m.radial_segments=segments
	m.rings=0
	return mesh_at(parent,m,mats[key],pos,Vector3(PI/2,0,0) if axis_z else Vector3.ZERO)

func _ready() -> void:
	mats = {"acrylic":mat("#101014",0.18),"steel":mat("#c6c9ce",0.3,0.9),"darksteel":mat("#787d86",0.4,0.9),"brass":mat("#d2a15c",0.32,0.9),"bracket":mat("#202124",0.5,0.65),"rubber":mat("#141414",0.9),"tread":mat("#454545",0.85),"rim":mat("#24262a",0.35,0.35),"pcb":mat("#0d6b3b",0.58),"bluepcb":mat("#163b6b",0.58),"white":mat("#e6e5dc",0.6),"chip":mat("#08090a",0.5),"caster":mat("#6a5648",0.75),"battery":mat("#293d55",0.45),"red":mat("#ad262c",0.55),"gold":mat("#bfa250",0.4,0.7)}
	body=node_at(self,"ProductSheetChassis",Vector3.ZERO)
	build_plate()
	for side in [-1,1]: build_drive(side)
	for side in [-1,1]: build_caster(side)
	build_electronics()

# Plate hole pattern ported from buildChassisKit. One-millimetre tessellation:
# open through-holes and slots, not decals; rounded corners are sampled.
var plate_circles: Array[Vector3] = []
var plate_slots: Array = []
var plate_windows: Array[Vector2] = []

func init_holes() -> void:
	plate_circles = [Vector3(44,0,6.5),Vector3(85,0,1.7),Vector3(-20,-42,1.7),Vector3(-20,-20,1.7),Vector3(-20,20,1.7),Vector3(-20,42,1.7)]
	for sx in [8,30,52,74]:
		for sz in [-36,36]: plate_circles.append(Vector3(sx,sz,1.6))
	for sy in [-1,1]:
		for dx in [-10,10]:
			for dz in [-10,10]: plate_circles.append(Vector3(94+dx,sy*24+dz,1.7))
	for offset in [-19,19]:
		plate_slots.append([Vector2(44+offset-5.2,0),Vector2(44+offset+5.2,0),1.8])
		plate_slots.append([Vector2(44,offset-5.2),Vector2(44,offset+5.2),1.8])
	for z in [-43,43]: plate_slots.append([Vector2(67,z),Vector2(93,z),2.0])
	plate_windows=[Vector2(0,-9),Vector2(0,9)]
	var grid_holes: Array[Vector3]=[]
	for x in range(-22,111,12):
		for z in range(-48,49,12):
			if hole_distance(Vector2(x,z))>=4: grid_holes.append(Vector3(x,z,1.6))
	plate_circles.append_array(grid_holes)

func hole_distance(p: Vector2) -> float:
	var distance:=INF
	for c in plate_circles: distance=minf(distance,p.distance_to(Vector2(c.x,c.y))-c.z)
	for slot in plate_slots: distance=minf(distance,Geometry2D.get_closest_point_to_segment(p,slot[0],slot[1]).distance_to(p)-slot[2])
	for window in plate_windows:
		var q:= (p-window).abs()-Vector2(2.2,5.5)
		distance=minf(distance,Vector2(maxf(q.x,0),maxf(q.y,0)).length()+minf(maxf(q.x,q.y),0))
	return distance

func plate_open(x: float,z: float) -> bool:
	var q := Vector2(maxf(absf(x-44)-69,0),maxf(absf(z)-50,0))
	return q.length()>3 or hole_distance(Vector2(x,z))<0

func quad(st: SurfaceTool,a: Vector3,b: Vector3,c: Vector3,d: Vector3,normal: Vector3) -> void:
	for v in [a,b,c,a,c,d]:
		st.set_normal(normal)
		st.add_vertex(v)

func build_plate() -> void:
	init_holes()
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var occupied := PackedByteArray()
	occupied.resize(144*106)
	for z in range(106):
		for x in range(144): occupied[z*144+x] = 0 if plate_open(x-27.5,z-52.5) else 1
	for z in range(106):
		for x in range(144):
			if occupied[z*144+x]==0: continue
			var x0 := (x-28)*0.001
			var z0 := (z-53)*0.001
			var a := Vector3(x0,0.040,z0)
			var b := a+Vector3(0.001,0,0)
			var c := a+Vector3(0.001,0,0.001)
			var d := a+Vector3(0,0,0.001)
			var down := Vector3(0,-0.003,0)
			quad(st,a,b,c,d,Vector3.UP)
			quad(st,a+down,d+down,c+down,b+down,Vector3.DOWN)
			if z==0 or occupied[(z-1)*144+x]==0: quad(st,a,a+down,b+down,b,Vector3.FORWARD)
			if z==105 or occupied[(z+1)*144+x]==0: quad(st,d,c,c+down,d+down,Vector3.BACK)
			if x==0 or occupied[z*144+x-1]==0: quad(st,a,d,d+down,a+down,Vector3.LEFT)
			if x==143 or occupied[z*144+x+1]==0: quad(st,b,b+down,c+down,c,Vector3.RIGHT)
	st.index()
	mesh_at(body,st.commit(),mats.acrylic,Vector3.ZERO).name="PerforatedAcrylic144x106x3"
	box(body,Vector3(0.030,0.0015,0.104),Vector3(0,0.01125,0),"bracket")
	box(body,Vector3(0.02025,0.0015,0.104),Vector3(-0.023875,0.03625,0),"bracket")
	for side in [-1,1]:
		box(body,Vector3(0.0015,0.025,0.018),Vector3(-0.0145,0.023,side*0.041),"bracket")
		for x in [0.008,0.030,0.052,0.074]:
			cylinder(body,0.00295,0.006,Vector3(x,0.043,side*0.036),"brass",false,6)
			cylinder(body,0.0024,0.0014,Vector3(x,0.0467,side*0.036),"chip",false,16)

# Lathed tire profile around Z, with real sidewall curvature.
func tire(parent: Node3D,profile: Array,material: Material,segments: int) -> void:
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	for i in range(segments):
		var a := TAU*i/segments
		var b := TAU*(i+1)/segments
		for j in range(profile.size()-1):
			var p: Vector2=profile[j]
			var q: Vector2=profile[j+1]
			var v0:=Vector3(cos(a)*p.x,sin(a)*p.x,p.y)
			var v1:=Vector3(cos(b)*p.x,sin(b)*p.x,p.y)
			var v2:=Vector3(cos(b)*q.x,sin(b)*q.x,q.y)
			var v3:=Vector3(cos(a)*q.x,sin(a)*q.x,q.y)
			for v in [v0,v1,v2,v0,v2,v3]: st.add_vertex(v)
	st.generate_normals()
	st.index()
	var n:=mesh_at(parent,st.commit(),material,Vector3.ZERO)
	# Profiles are closed; render both sides for mirrored wheel components.
	n.material_override.cull_mode=BaseMaterial3D.CULL_DISABLED

func build_drive(side: int) -> void:
	var motor := node_at(body,"MG310_Left" if side==-1 else "MG310_Right",Vector3(0,WHEEL_RADIUS,0))
	for part in [[0.012,0.040,0.052,"steel"],[0.0126,0.051,0.0522,"darksteel"],[0.0045,0.0522,0.0545,"steel"],[0.0015,0.0545,0.068,"steel"],[0.0116,0.009,0.040,"steel"],[0.0106,0.0074,0.009,"chip"],[0.0052,0.0058,0.0074,"chip"],[0.011,0.0042,0.0058,"pcb"]]:
		cylinder(motor,part[0],part[2]-part[1],Vector3(0,0,side*(part[1]+part[2])/2),"steel" if part[3]=="steel" else part[3],true,32)
	box(motor,Vector3(0.012,0.006,0.003),Vector3(0,0.007,side*0.0027),"white")
	var spin := node_at(body,"DriveWheelLeft" if side==-1 else "DriveWheelRight",Vector3(0,WHEEL_RADIUS,side*VISUAL_HALF_TRACK))
	wheels.append(spin)
	var profile: Array = []
	for p in [[17.5,-9.5],[21.8,-9.5],[23.2,-8.9],[23.9,-7.6],[24,-6],[24,6],[23.9,7.6],[23.2,8.9],[21.8,9.5],[17.5,9.5],[17.5,-9.5]]:
		profile.append(Vector2(p[0],p[1])*0.001)
	tire(spin,profile,mats.rubber,64)
	cylinder(spin,0.0176,0.0012,Vector3(0,0,-side*0.0045),"darksteel",true,48)
	cylinder(spin,0.007,0.015,Vector3.ZERO,"rim",true,32)
	cylinder(spin,0.0026,0.001,Vector3(0,0,side*0.0082),"steel",true,16)
	for i in range(10):
		var a := TAU*i/10.0
		box(spin,Vector3(0.013,0.003,0.014),Vector3(cos(a)*0.011,sin(a)*0.011,0),"rim",Vector3(0,0,a))
	var tread_mesh:=BoxMesh.new()
	tread_mesh.size=Vector3(0.0011,0.0005,0.0076)
	var mm:=MultiMesh.new()
	mm.transform_format=MultiMesh.TRANSFORM_3D
	mm.mesh=tread_mesh
	mm.instance_count=76
	for i in range(38):
		var a := TAU*i/38.0
		for j in range(2):
			var sg := -1 if j==0 else 1
			var orientation:=Basis(Vector3(0,0,1),a-PI/2)*Basis(Vector3.UP,sg*0.66)
			var transform:=Transform3D(orientation,Vector3(cos(a)*0.024,sin(a)*0.024,sg*0.0046))
			if export_static:
				var lug:=mesh_at(spin,tread_mesh,mats.tread,Vector3.ZERO)
				lug.transform=transform
			else:
				mm.set_instance_transform(i*2+j,transform)
	if not export_static:
		var inst:=MultiMeshInstance3D.new()
		inst.multimesh=mm
		inst.material_override=mats.tread
		spin.add_child(inst)

func build_caster(side: int) -> void:
	var mount:=node_at(body,"CasterMountLeft" if side==-1 else "CasterMountRight",Vector3(0.094,0,side*0.024))
	box(mount,Vector3(0.028,0.002,0.028),Vector3(0,0.036,0),"steel")
	for dx in [-0.010,0.010]:
		for dz in [-0.010,0.010]: cylinder(mount,0.0024,0.002,Vector3(dx,0.035,dz),"darksteel",false,16)
	cylinder(mount,0.010,0.002,Vector3(0,0.033,0),"darksteel")
	var swivel:=node_at(mount,"Swivel",Vector3.ZERO)
	casters.append(swivel)
	cylinder(swivel,0.009,0.002,Vector3(0,0.031,0),"darksteel")
	box(swivel,Vector3(0.021,0.002,0.0166),Vector3(-0.0025,0.030,0),"steel")
	for z in [-0.0058,0.0058]:
		box(swivel,Vector3(0.009,0.020,0.0016),Vector3(-0.006,0.021,z),"steel",Vector3(0,0,-0.24))
	var roll:=node_at(swivel,"CasterWheel",Vector3(-0.007,CASTER_RADIUS,0))
	caster_wheels.append(roll)
	tire(roll,[Vector2(.007,-.0045),Vector2(.0118,-.0045),Vector2(.0127,-.003),Vector2(.0127,.003),Vector2(.0118,.0045),Vector2(.007,.0045),Vector2(.007,-.0045)],mats.caster,40)
	cylinder(roll,0.0072,0.0094,Vector3.ZERO,"darksteel",true)
	for i in range(5):
		var a:=TAU*i/5
		cylinder(roll,0.0015,0.0007,Vector3(cos(a)*.0046,sin(a)*.0046,.005),"chip",true,12)
	cylinder(swivel,0.0021,0.015,Vector3(-.007,CASTER_RADIUS,0),"steel",true)

func board(id: String,pos: Vector3,size: Vector3,key: String) -> Node3D:
	var n:=node_at(electronics,id,pos)
	box(n,size,Vector3.ZERO,key)
	box(n,Vector3(size.x*.29,.002,size.z*.42),Vector3(0,.002,0),"chip")
	for s in [-1,1]:
		for i in range(8):
			box(n,Vector3(.0012,.001,.002),Vector3(-size.x*.39+i*size.x*.11,.0015,s*size.z*.43),"gold")
	return n

func build_electronics() -> void:
	electronics=node_at(body,"IllustrativeElectronics",Vector3.ZERO)
	# Part identities are documented; board envelope and mounting positions are illustrative.
	var esp:=board("ESP32_S3_N16R8",Vector3(.025,.052,-.023),Vector3(.045,.002,.023),"pcb")
	box(esp,Vector3(.017,.002,.015),Vector3(.009,.004,0),"darksteel")
	box(esp,Vector3(.007,.003,.009),Vector3(-.023,.002,0),"steel")
	var lf:=board("Luckfox_Pico_Pro_RV1106",Vector3(.026,.052,.024),Vector3(.045,.002,.026),"pcb")
	box(lf,Vector3(.012,.005,.013),Vector3(-.019,.004,0),"steel")
	box(lf,Vector3(.013,.003,.011),Vector3(.014,.003,0),"darksteel")
	board("ICM42688P_IMU",Vector3(.005,.052,0),Vector3(.013,.0016,.011),"bluepcb")
	board("MMC5983MA_Magnetometer",Vector3(.073,.052,-.039),Vector3(.013,.002,.012),"bluepcb")
	board("INA226_Left",Vector3(-.015,.051,-.035),Vector3(.018,.002,.013),"pcb")
	board("INA226_Right",Vector3(-.015,.051,.035),Vector3(.018,.002,.013),"pcb")
	var driver:=board("ZK_BM1_DualMotorDriver",Vector3(.073,.052,.022),Vector3(.032,.002,.026),"pcb")
	for z in [-.009,0,.009]: box(driver,Vector3(.007,.007,.005),Vector3(.013,.004,z),"white")
	var battery:=node_at(electronics,"4S_LiHV_IllustrativeEnvelope",Vector3(.039,.078,0))
	box(battery,Vector3(.065,.033,.038),Vector3.ZERO,"battery")
	for x in [-.023,.023]: box(battery,Vector3(.005,.034,.039),Vector3(x,0,0),"bracket")
	box(battery,Vector3(.009,.004,.003),Vector3(-.034,0,-.010),"red")
	box(battery,Vector3(.009,.004,.003),Vector3(-.034,0,-.004),"chip")
	# Mapper-calibrated lens position, not the older web demo mast.
	cylinder(body,.0016,TOF_ORIGIN.y-.040,Vector3(TOF_ORIGIN.x,(TOF_ORIGIN.y+.040)/2,0),"bracket")
	var tof:=node_at(body,"VL53L8CX_OpticalOrigin",TOF_ORIGIN)
	tof.rotation.z=-TOF_TILT
	box(tof,Vector3(.0016,.020,.020),Vector3(-.002,0,0),"pcb")
	box(tof,Vector3(.0015,.0095,.005),Vector3(-.00075,0,0),"chip")
	var us:=node_at(electronics,"US100_IllustrativeMount",ULTRASONIC_ORIGIN)
	box(us,Vector3(.002,.020,.045),Vector3(-.003,0,0),"pcb")
	for z in [-.013,.013]:
		var can:=cylinder(us,.008,.009,Vector3(.001,0,z),"steel",false,32)
		can.rotation.z=PI/2
		var face:=cylinder(us,.006,.001,Vector3(.006,0,z),"chip",false,24)
		face.rotation.z=PI/2

func replace_visual(model: Node3D) -> void:
	# Imported static CAD is kept separate; never delete the wheel/sensor rig.
	if imported!=null: imported.queue_free()
	imported=model
	add_child(imported)
	body.hide()

func restore_visual() -> void:
	if imported!=null: imported.queue_free(); imported=null
	body.show()
