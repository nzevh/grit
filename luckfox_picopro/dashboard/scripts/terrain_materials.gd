class_name NeumaMaterials
extends RefCounted
# Original, deterministic procedural PBR detail layers. These are visual
# materials only; they never alter the mapped height/class data.
const SIZE := 128
const LAYERS := 6
static var cached: Dictionary = {}

static func periodic_noise(noise: FastNoiseLite,x: int,y: int) -> float:
	var u := float(x)/SIZE
	var v := float(y)/SIZE
	u = u*u*(3.0-2.0*u)
	v = v*v*(3.0-2.0*v)
	return lerpf(lerpf(noise.get_noise_2d(x,y),noise.get_noise_2d(x-SIZE,y),u),lerpf(noise.get_noise_2d(x,y-SIZE),noise.get_noise_2d(x-SIZE,y-SIZE),u),v)

static func build() -> Dictionary:
	if not cached.is_empty(): return cached
	var albedos: Array[Image] = []
	var normals: Array[Image] = []
	var roughnesses: Array[Image] = []
	for cls in range(LAYERS):
		var noise := FastNoiseLite.new()
		noise.seed = 9001+cls*137
		noise.frequency = [0.08,0.32,0.16,0.24,0.1,0.18][cls]
		var grain := FastNoiseLite.new()
		grain.seed = 561+cls*71
		grain.noise_type = FastNoiseLite.TYPE_CELLULAR
		grain.cellular_return_type = FastNoiseLite.RETURN_DISTANCE2_SUB
		grain.frequency = 0.27 if cls==2 else 0.44
		var height := PackedFloat32Array()
		height.resize(SIZE*SIZE)
		var albedo := Image.create_empty(SIZE,SIZE,false,Image.FORMAT_RGB8)
		var normal := Image.create_empty(SIZE,SIZE,false,Image.FORMAT_RGB8)
		var rough := Image.create_empty(SIZE,SIZE,false,Image.FORMAT_L8)
		for y in range(SIZE):
			for x in range(SIZE):
				var n := periodic_noise(noise,x,y)*0.5+0.5
				var micro := periodic_noise(noise,(x*7)%SIZE,(y*7)%SIZE)*0.5+0.5
				var stone := clampf(periodic_noise(grain,x,y)*0.5+0.5,0.0,1.0)
				var tint := 0.8+0.2*n
				var h := n*0.3+micro*0.1
				var r: float = [0.36,0.91,0.96,0.92,0.78,0.9][cls]
				match cls:
					0: # sealed tile, subtle grain and narrow grout seams
						var grout := smoothstep(0.455,0.495,maxf(abs(float(x)/SIZE-0.5),abs(float(y)/SIZE-0.5)))
						tint = lerpf(0.9+0.1*n,0.48,grout)
						h = 0.45*(1.0-grout)+n*0.035
						r = lerpf(0.32,0.94,grout)
					1: # compact asphalt
						tint = 0.58+micro*0.42
						h = n*0.24+micro*0.45
					2: # granular gravel bedding
						tint = 0.48+stone*0.42+n*0.10
						h = stone*0.8+micro*0.18
						r = 0.75+stone*0.22
					3: # grassy soil, mottled green variation
						tint = 0.55+n*0.25+stone*0.20
						h = n*0.35+stone*0.38+micro*0.1
					4: # chipped raised base
						tint = 0.7+n*0.3
						h = n*0.22+micro*0.1
				height[y*SIZE+x] = h
				albedo.set_pixel(x,y,Color(tint,tint,tint))
				rough.set_pixel(x,y,Color(r,r,r))
		for y in range(SIZE):
			for x in range(SIZE):
				var dx := height[y*SIZE+(x+1)%SIZE]-height[y*SIZE+posmod(x-1,SIZE)]
				var dy := height[((y+1)%SIZE)*SIZE+x]-height[posmod(y-1,SIZE)*SIZE+x]
				var n := Vector3(-dx*2.0,-dy*2.0,1).normalized()*0.5+Vector3.ONE*0.5
				normal.set_pixel(x,y,Color(n.x,n.y,n.z))
		for image in [albedo,normal,rough]: image.generate_mipmaps()
		albedos.append(albedo)
		normals.append(normal)
		roughnesses.append(rough)
	var at := Texture2DArray.new()
	var nt := Texture2DArray.new()
	var rt := Texture2DArray.new()
	if at.create_from_images(albedos)!=OK or nt.create_from_images(normals)!=OK or rt.create_from_images(roughnesses)!=OK:
		return {}
	cached = {"albedo_layers":at,"normal_layers":nt,"roughness_layers":rt}
	return cached
