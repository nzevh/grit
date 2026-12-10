class_name NeumaAssets
extends RefCounted
# Deterministically generated, actual triangle meshes. Decorative, not measured data.

const COLORS := [Color("#bbb7a9"), Color("#464a4c"), Color("#a48c66"), Color("#587746"), Color("#856f5a"), Color("#737d85")]
const CLASS_COLORS := [Color("#e2e8f0"), Color("#94a3b8"), Color("#f59e0b"), Color("#34d399"), Color("#a78bfa"), Color("#4b5563")]

static func material(color: Color) -> StandardMaterial3D:
	var mat := StandardMaterial3D.new()
	mat.albedo_color = color
	mat.roughness = 0.93
	return mat

static func detail_mesh(surface: int, variant: int, lod := 0) -> ArrayMesh:
	var rng := RandomNumberGenerator.new()
	rng.seed = 4817 + surface * 101 + variant * 13
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	if surface == 3:
		# Three-dimensional crossed triangular blades, not billboards.
		for i in range(25 if lod == 0 else 6):
			var p := Vector3(rng.randf_range(-0.021, 0.021), 0.001, rng.randf_range(-0.021, 0.021))
			var w := rng.randf_range(0.0007, 0.0018)
			var h := rng.randf_range(0.008, 0.024)
			var a := rng.randf_range(0.0, TAU)
			var side := Vector3(cos(a), 0, sin(a)) * w
			var tip := p + Vector3(rng.randf_range(-0.004, 0.004), h, rng.randf_range(-0.004, 0.004))
			var c := Color("#597c41").lerp(Color("#a3b963"), rng.randf())
			tri(st, p-side, p+side, tip, c)
			tri(st, p+side, p-side, tip, c)
	elif surface == 2 or surface == 1:
		var count := (15 if surface == 2 else 9) if lod == 0 else 3
		for i in range(count):
			var p := Vector3(rng.randf_range(-0.018, 0.018), 0.001, rng.randf_range(-0.018, 0.018))
			var r := rng.randf_range(0.002, 0.006) if surface == 2 else rng.randf_range(0.001, 0.003)
			var h := r * rng.randf_range(0.45, 1.25)
			var c: Color = COLORS[surface].lerp(Color("#d1c4a3"), rng.randf() * 0.5)
			var points: Array[Vector3] = []
			var upper: Array[Vector3] = []
			for j in range(5):
				var a := TAU * j / 5.0
				points.append(p + Vector3(cos(a)*r, 0, sin(a)*r))
				upper.append(p + Vector3(cos(a)*r*0.55,h*rng.randf_range(0.55,1.0),sin(a)*r*0.55))
			for j in range(5):
				var k := (j+1)%5
				tri(st,points[j],upper[j],upper[k],c)
				tri(st,points[j],upper[k],points[k],c)
				tri(st,upper[j],p+Vector3(0,h,0),upper[k],c.lightened(0.08))
	else:
		# Subtle raised ceramic/concrete facets, occupying only the cell interior.
		var s := 0.022
		var h := 0.002 if surface == 4 else 0.0008
		var a := Vector3(-s,h,-s)
		var b := Vector3(s,h,-s)
		var c := Vector3(s,h,s)
		var d := Vector3(-s,h,s)
		tri(st, a,b,c,COLORS[surface])
		tri(st, a,c,d,COLORS[surface])
		for edge in [[a,b],[b,c],[c,d],[d,a]]:
			var u: Vector3 = edge[0]
			var v: Vector3 = edge[1]
			tri(st,u,v,v*Vector3(1,0,1),COLORS[surface].darkened(0.18))
			tri(st,u,v*Vector3(1,0,1),u*Vector3(1,0,1),COLORS[surface].darkened(0.18))
	st.generate_normals()
	return st.commit()

static func tri(st: SurfaceTool, a: Vector3, b: Vector3, c: Vector3, color: Color) -> void:
	for p in [a,b,c]:
		st.set_color(color)
		st.add_vertex(p)
