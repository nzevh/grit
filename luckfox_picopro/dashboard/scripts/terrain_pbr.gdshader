shader_type spatial;
render_mode cull_disabled;
varying vec3 world_position;
varying float surface_class;
uniform sampler2D grain : repeat_enable, filter_linear_mipmap;
void vertex() {
	world_position = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	surface_class = UV2.x;
}
void fragment() {
	vec2 p = world_position.xz;
	float coarse = texture(grain, p*12.0).r;
	float fine = texture(grain, p*75.0).r;
	float detail = 0.78 + coarse*0.25 + fine*0.2;
	float rough = 0.88;
	if (surface_class < 0.5) {
		vec2 tile = abs(fract(p/0.25)-0.5);
		float grout = smoothstep(0.475,0.495,max(tile.x,tile.y));
		detail = mix(detail,0.52,grout);
		rough = mix(0.34,0.94,grout);
	} else if (surface_class < 1.5) {
		detail = 0.52 + fine*0.65;
	} else if (surface_class < 2.5) {
		detail = 0.65 + coarse*0.55;
	} else if (surface_class < 3.5) {
		detail = 0.55 + coarse*0.65;
	}
	ALBEDO = COLOR.rgb * detail;
	ROUGHNESS = rough;
	METALLIC = 0.0;
	// Small-scale procedural relief is shading only, not measured elevation.
	vec2 slope = vec2(dFdx(fine),dFdy(fine));
	NORMAL = normalize(NORMAL + vec3(-slope.x, -slope.y, 0.0)*0.18);
}
