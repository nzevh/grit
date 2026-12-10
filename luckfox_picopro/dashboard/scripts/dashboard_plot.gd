extends Control
# Real telemetry only. Unsupported diagnostics deliberately show an empty state.
var kind := 0
var values: Array = []
func _draw() -> void:
	var area := Rect2(Vector2(12,12),size-Vector2(24,24))
	if area.size.x <= 0 or area.size.y <= 0: return
	draw_rect(area,Color("#080808"))
	for i in range(5):
		var y := area.position.y+area.size.y*i/4.0
		draw_line(Vector2(area.position.x,y),Vector2(area.end.x,y),Color("#252525"))
	var data: Array[float] = []
	for v in values:
		if NeumaGrid.is_number(v): data.append(float(v))
	if data.is_empty():
		draw_string(ThemeDB.fallback_font,area.position+Vector2(12,24),"Awaiting telemetry / data",HORIZONTAL_ALIGNMENT_LEFT,-1,12,Color("#6b6b6b"))
		return
	var lo: float = data.min()
	var hi: float = data.max()
	var span := maxf(hi-lo,0.00001)
	if kind==2:
		var side := ceili(sqrt(data.size()))
		var cell := minf(area.size.x,area.size.y)/side
		for i in range(data.size()):
			draw_rect(Rect2(area.position+Vector2(i%side,i/side)*cell,Vector2.ONE*(cell-1)),Color("#081c15").lerp(Color("#4db380"),(data[i]-lo)/span))
	elif kind==1:
		var w := area.size.x/data.size()
		for i in range(data.size()):
			var h := area.size.y*clampf((data[i]-minf(0,lo))/maxf(hi-minf(0,lo),0.00001),0,1)
			draw_rect(Rect2(Vector2(area.position.x+i*w,area.end.y-h),Vector2(maxf(w-2,1),h)),Color("#4db380"))
	else:
		var points := PackedVector2Array()
		for i in range(data.size()):
			points.append(Vector2(area.position.x+area.size.x*i/maxi(data.size()-1,1),area.end.y-area.size.y*(data[i]-lo)/span))
		if points.size()>1: draw_polyline(points,Color("#4db380"),1.5,true)
		else: draw_circle(points[0],3,Color("#4db380"))
