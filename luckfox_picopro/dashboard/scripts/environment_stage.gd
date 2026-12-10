class_name NeumaEnvironment
extends Node3D
## Presentation only. No geometry is inserted into the measured 20 m map.
var env: Environment
var sun: DirectionalLight3D
var sky_material: ProceduralSkyMaterial
var perimeter: Node3D
var preset := 0

func _ready() -> void:
	var we := WorldEnvironment.new()
	env = Environment.new()
	sky_material = ProceduralSkyMaterial.new()
	var sky := Sky.new()
	sky.sky_material = sky_material
	sky.radiance_size = Sky.RADIANCE_SIZE_128
	env.sky = sky
	env.background_mode = Environment.BG_SKY
	env.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	env.tonemap_mode = Environment.TONE_MAPPER_FILMIC
	we.environment = env
	add_child(we)
	sun = DirectionalLight3D.new()
	sun.shadow_enabled = true
	sun.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
	sun.directional_shadow_max_distance = 24.0
	sun.directional_shadow_split_1 = 0.06
	sun.directional_shadow_split_2 = 0.18
	sun.directional_shadow_split_3 = 0.4
	sun.shadow_bias = 0.025
	sun.shadow_normal_bias = 0.15
	add_child(sun)
	if RenderingServer.get_current_rendering_method() == "forward_plus":
		env.ssao_enabled = true
		env.ssao_radius = 0.15
		env.ssao_intensity = 1.1
	# Four neutral survey-area border strips, never inside the map.
	perimeter = Node3D.new()
	perimeter.name = "UnmeasuredSurveyBoundary"
	add_child(perimeter)
	var mat := StandardMaterial3D.new()
	mat.albedo_color = Color("#343b40")
	mat.roughness = 0.94
	var noise := FastNoiseLite.new()
	noise.seed = 1039
	noise.frequency = 0.12
	var tex := NoiseTexture2D.new()
	tex.width = 256
	tex.height = 256
	tex.seamless = true
	tex.noise = noise
	mat.albedo_texture = tex
	mat.uv1_scale = Vector3(12,12,12)
	var extent := NeumaGrid.DIM*NeumaGrid.CELL*0.5
	for i in range(4):
		var m := MeshInstance3D.new()
		var slab := BoxMesh.new()
		slab.size = Vector3(2*extent+0.6,0.04,0.3) if i<2 else Vector3(0.3,0.04,2*extent)
		m.mesh = slab
		m.material_override = mat
		m.position = Vector3(0,-0.20,(-1 if i==0 else 1)*(extent+0.15)) if i<2 else Vector3((-1 if i==2 else 1)*(extent+0.15),-0.20,0)
		perimeter.add_child(m)
	set_preset(0)

func set_preset(value: int) -> void:
	preset = clampi(value,0,3)
	var settings := [
		[Color("#527fa7"),Color("#d3dbe1"),Color("#6d7478"),Color("#fff1d5"),1.35,0.65,Vector3(-48,-38,0)],
		[Color("#8c9ba6"),Color("#d5dbdc"),Color("#858b8b"),Color("#e5eef5"),0.38,0.92,Vector3(-65,-25,0)],
		[Color("#353e50"),Color("#697787"),Color("#353c44"),Color("#fff5e5"),1.65,0.75,Vector3(-58,30,0)],
		[Color("#101c32"),Color("#344863"),Color("#252c38"),Color("#b8d2ff"),0.35,0.48,Vector3(-30,-65,0)]
	]
	var p: Array = settings[preset]
	sky_material.sky_top_color = p[0]
	sky_material.sky_horizon_color = p[1]
	sky_material.ground_bottom_color = p[2]
	sky_material.ground_horizon_color = p[1]
	env.ambient_light_energy = p[5]
	sun.light_color = p[3]
	sun.light_energy = p[4]
	sun.rotation_degrees = p[6]
	sun.shadow_enabled = true
