class_name NeumaControl
extends RefCounted
var bridge: NeumaBridge
var available := false
var hardware := false
var token := ""
var run_requested := false
var released := false
var seq := 0
var last_send := 0
var mode := -1
var surface := 0
var location := "locA"
var duration := 30
var status := "Monitor only"
var fresh := false
var stopped := false
var pending := false

func send(packet: Dictionary) -> void:
	if available and bridge != null and bridge.connected:
		bridge.socket.send_text(JSON.stringify(packet))

func reset() -> void:
	available=false
	token=""
	run_requested=false
	released=false
	status="Monitor only"
	fresh=false
	stopped=false
	pending=false
	mode=-1

func ingest(packet: Dictionary) -> bool:
	match packet.get("type",""):
		"guard_hello":
			# Only the local guarded service may receive control messages.
			var local_url:=RegEx.new()
			local_url.compile("^ws://127[.]0[.]0[.]1:[0-9]+/?$")
			available=packet.get("protocol",0)==1 and local_url.search(bridge.address)!=null
			hardware=packet.get("hardware",false)==true
			status="Guarded hardware" if hardware else "Guarded dry run"
			return true
		"guard_armed":
			if available:
				token=str(packet.get("token","")) if packet.get("granted",false) else ""
				run_requested=false
				released=false
				seq=0
				status="Arm granted" if token!="" else "Arm denied"
			return true
		"control_status":
			if available:
				if not packet.get("armed",false) and packet.has("armed"):
					token=""
					run_requested=false
				fresh=packet.get("fresh",fresh)==true
				stopped=packet.get("soft_stop",stopped)==true
				pending=packet.get("mode_pending",pending)==true
				if packet.get("mode")!=null: mode=int(packet.mode)
				status=("%s · %s · %s" % ["HARDWARE" if hardware else "DRY RUN", "SOFT STOP" if stopped else ("ARMED" if token!="" else "DISARMED"), "Mode pending" if packet.get("mode_pending",false) else ("Mode %d"%(mode+1) if mode>=0 else "No mode")])
				if packet.has("message"): status=str(packet.message)
			return true
	return false

func arm() -> void:
	if available and token=="" and not stopped:
		send({"type":"guard_arm"})

func disarm() -> void:
	if token!="": send({"type":"guard_disarm","token":token})
	token=""
	run_requested=false
	released=false

func stop() -> void:
	send({"type":"guard_stop"})
	disarm()

func pause() -> void:
	run_requested=false
	released=false
	if token!="":
		seq+=1
		send({"type":"guard_drive","token":token,"seq":seq,"deadman":false,"run":false,"surface":surface,"left":0.0,"right":0.0})

func select_mode(value: int) -> void:
	if token=="" : return
	pause()
	send({"type":"guard_mode","token":token,"mode":value})

func record(start: bool) -> void:
	if token=="": return
	pause()
	send({"type":"guard_rec_start" if start else "guard_rec_stop","token":token,"surface":surface,"location":location,"duration":duration})

func step(now: int, safe: bool, held: bool, forward: float, turn: float) -> void:
	if bridge==null or not bridge.connected:
		reset()
		return
	if token=="": return
	if not safe:
		disarm()
		return
	if not held: released=true
	if now-last_send<50: return
	last_send=now
	seq+=1
	var active := held and released and run_requested and not pending
	var l := clampf(forward-turn,-1,1)*0.30 if active else 0.0
	var r := clampf(forward+turn,-1,1)*0.30 if active else 0.0
	send({"type":"guard_drive","token":token,"seq":seq,"deadman":active,"run":run_requested,"surface":surface,"left":l,"right":r})
