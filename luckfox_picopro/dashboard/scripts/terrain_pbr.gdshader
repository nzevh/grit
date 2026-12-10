shader_type spatial;
render_mode cull_disabled;
varying vec3 world_position;
varying float surface_class;
uniform sampler2DArray albedo_layers : repeat_enable, filter_linear_mipmap;
uniform sampler2DArray normal_layers : repeat_enable, filter_linear_mipmap;
uniform sampler2DArray roughness_layers : repeat_enable, filter_linear_mipmap;
void vertex() {
	world_position = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	surface_class = UV2.x;
}
void fragment() {
	float layer = clamp(floor(surface_class+0.5),0.0,5.0);
	float scale = layer < 0.5 ? 4.0 : (layer < 1.5 ? 18.0 : 10.0);
	vec3 uv = vec3(world_position.xz*scale,layer);
	float macro = texture(albedo_layers,vec3(world_position.xz*0.63,layer)).r;
	ALBEDO = COLOR.rgb * texture(albedo_layers,uv).rgb * mix(0.83,1.11,macro);
	// Subtle micro-occlusion from the generated grain, not measured geometry.
	AO = mix(0.8,1.0,texture(albedo_layers,uv).r);
	ROUGHNESS = texture(roughness_layers,uv).r;
	METALLIC = 0.0;
	// Construct a view-space frame from world X and Z projected onto the
	// measured surface. Normal detail is independent of screen resolution.
	vec3 n = normalize(NORMAL);
	vec3 world_x = mat3(VIEW_MATRIX)*vec3(1.0,0.0,0.0);
	vec3 world_z = mat3(VIEW_MATRIX)*vec3(0.0,0.0,1.0);
	vec3 t = world_x-n*dot(world_x,n);
	vec3 b = world_z-n*dot(world_z,n);
	vec3 map_n = texture(normal_layers,uv).xyz*2.0-1.0;
	NORMAL = normalize(n*max(map_n.z,0.1)+t*map_n.x+b*map_n.y);
}
