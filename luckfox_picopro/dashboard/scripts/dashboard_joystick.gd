extends Control
# Visual counterpart to the web joystick. No hardware input is transmitted.
func _draw() -> void:
	var p := size*0.5
	var r := minf(size.x,size.y)*0.43
	draw_circle(p,r,Color("#080808"))
	draw_arc(p,r,0,TAU,40,Color("#333333"),1,true)
	draw_line(p-Vector2(r,0),p+Vector2(r,0),Color("#252525"))
	draw_line(p-Vector2(0,r),p+Vector2(0,r),Color("#252525"))
	draw_circle(p,r*0.28,Color("#1b1b1b"))
	draw_arc(p,r*0.28,0,TAU,24,Color("#4db380"),1,true)
