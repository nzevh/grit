class_name NeumaRoverReplay
extends RefCounted
## Local packet capture/playback; never transmits to a rover.
const MAX_BYTES := 32*1024*1024
const MAX_PACKETS := 100000
const MAX_LINE := 128*1024
const TYPES := ["esp32_pose","esp32_sys_diag","esp32_tof","neuma_dual_telemetry","rec_status","rec_saved"]
var writer: FileAccess
var start_ms := 0
var packet_count := 0
var events: Array[Dictionary] = []
var cursor := 0
var playback_start := 0
var playing := false
var error := ""

func start_capture(path: String,now: int) -> bool:
	stop_capture()
	writer=FileAccess.open(path,FileAccess.WRITE)
	if writer==null:
		error=error_string(FileAccess.get_open_error())
		return false
	writer.store_line(JSON.stringify({"format":"neuma-telemetry-jsonl","version":1,"clock":"receive-relative-ms"}))
	start_ms=now
	packet_count=0
	error=""
	return true

func stop_capture() -> void:
	if writer!=null:
		writer.flush()
		writer.close()
		writer=null

func capture(packet: Dictionary,now: int) -> void:
	if writer==null or packet.get("type") not in TYPES: return
	var line:=JSON.stringify({"ms":maxi(0,now-start_ms),"packet":packet})
	if line.length()>MAX_LINE or writer.get_position()+line.to_utf8_buffer().size()+1>MAX_BYTES or packet_count>=MAX_PACKETS:
		error="Capture limit reached"
		stop_capture()
		return
	writer.store_line(line)
	packet_count+=1
	if writer.get_error()!=OK:
		error="Capture write failed"
		stop_capture()

func load_file(path: String) -> bool:
	var f:=FileAccess.open(path,FileAccess.READ)
	if f==null or f.get_length()>MAX_BYTES:
		error="Replay file unavailable or too large"
		return false
	var header: Variant=JSON.parse_string(f.get_line())
	if not header is Dictionary or header.get("format")!="neuma-telemetry-jsonl" or header.get("version")!=1:
		error="Unsupported replay header"
		return false
	var parsed: Array[Dictionary]=[]
	var last: int=-1
	while not f.eof_reached():
		var line:=f.get_line()
		if line.is_empty(): continue
		if line.length()>MAX_LINE or parsed.size()>=MAX_PACKETS:
			error="Replay packet limit exceeded"
			return false
		var event: Variant=JSON.parse_string(line)
		if not event is Dictionary or not NeumaGrid.is_number(event.get("ms")) or not event.get("packet") is Dictionary:
			error="Invalid event"
			return false
		var ms:=int(event.ms)
		if ms!=event.ms or ms<0 or ms<last or ms>86400000 or event.packet.get("type") not in TYPES:
			error="Invalid timestamp or packet type"
			return false
		last=ms
		parsed.append(event)
	if parsed.is_empty():
		error="Empty replay"
		return false
	events=parsed
	error=""
	return true

func start_playback(now: int) -> void:
	cursor=0
	playback_start=now
	playing=not events.is_empty()

func drain(now: int,budget: int=128) -> Array[Dictionary]:
	var due: Array[Dictionary]=[]
	if not playing: return due
	while cursor<events.size() and due.size()<budget and int(events[cursor].ms)<=now-playback_start:
		due.append(events[cursor])
		cursor+=1
	if cursor>=events.size(): playing=false
	return due

func stop_playback() -> void:
	playing=false
	events.clear()
	cursor=0
