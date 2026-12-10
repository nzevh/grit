class_name NeumaGrid
extends RefCounted

const DIM := 400
const CELL := 0.05
const ORIGIN := 200
const CHUNK := 20
const CHUNKS := DIM / CHUNK
const COUNT := DIM * DIM
const CLASS_NAMES := ["Tile", "Asphalt", "Gravel / Sand", "Grass", "Lifted (Base)", "Unknown"]

var heights := PackedFloat32Array()
var roughness := PackedFloat32Array()
var variance := PackedFloat32Array()
var confidence := PackedFloat32Array()
var classes := PackedByteArray()
var flags := PackedByteArray()
var valid := PackedByteArray()
var dirty: Dictionary = {}
var mapped := 0
var class_counts := PackedInt32Array([0, 0, 0, 0, 0, 0])

func _init() -> void:
	reset()

func reset() -> void:
	heights.resize(COUNT)
	heights.fill(NAN)
	roughness.resize(COUNT)
	roughness.fill(NAN)
	variance.resize(COUNT)
	variance.fill(NAN)
	confidence.resize(COUNT)
	confidence.fill(NAN)
	classes.resize(COUNT)
	classes.fill(255)
	flags.resize(COUNT)
	flags.fill(0)
	valid.resize(COUNT)
	valid.fill(0)
	mapped = 0
	class_counts.fill(0)
	dirty.clear()

static func category(value: int) -> int:
	return value if value >= 0 and value < 5 else 5

static func is_number(value: Variant) -> bool:
	return (value is float or value is int) and is_finite(float(value))

func apply_delta(cell: Array) -> bool:
	if cell.size() < 5:
		return false
	for i in range(5):
		if not is_number(cell[i]):
			return false
	var gx := int(cell[0])
	var gy := int(cell[1])
	if gx != cell[0] or gy != cell[1] or gx < 0 or gy < 0 or gx >= DIM or gy >= DIM:
		return false
	var idx := gy * DIM + gx
	var cls := int(cell[3])
	cls = cls if cls >= 0 and cls < 5 else 255
	if valid[idx] == 0:
		valid[idx] = 1
		mapped += 1
	else:
		class_counts[category(classes[idx])] -= 1
	classes[idx] = cls
	class_counts[category(cls)] += 1
	heights[idx] = float(cell[2])
	roughness[idx] = float(cell[4])
	variance[idx] = float(cell[5]) if cell.size() > 5 and is_number(cell[5]) else NAN
	confidence[idx] = float(cell[6]) if cell.size() > 6 and is_number(cell[6]) else NAN
	flags[idx] = clampi(int(cell[7]), 0, 255) if cell.size() > 7 and is_number(cell[7]) else 0
	# Corners use adjacent cells: dirty the chunk and any touched neighbor.
	for y in range(maxi(0, gy - 1), mini(DIM, gy + 2)):
		for x in range(maxi(0, gx - 1), mini(DIM, gx + 2)):
			dirty[Vector2i(x / CHUNK, y / CHUNK)] = true
	return true

func corner_height(x: int, y: int) -> float:
	var sum_height := 0.0
	var n := 0
	for cy in range(maxi(0, y - 1), mini(DIM, y + 1)):
		for cx in range(maxi(0, x - 1), mini(DIM, x + 1)):
			var i := cy * DIM + cx
			if valid[i]:
				sum_height += heights[i]
				n += 1
	return sum_height / n if n else 0.0

static func world(gx: float, gy: float, height: float) -> Vector3:
	return Vector3((gx - ORIGIN) * CELL, height, -(gy - ORIGIN) * CELL)

func clear_dirty() -> void:
	dirty.clear()
