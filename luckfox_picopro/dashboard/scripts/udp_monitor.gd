class_name NeumaUdpMonitor
extends Node
# Receives the Luckfox daemon's JSON datagrams. Never sends rover commands.
signal message(data: Dictionary)
signal status_changed(status: String)
var socket := PacketPeerUDP.new()
var active := false

func start(port: int = 9998) -> Error:
	stop()
	var err := socket.bind(port)
	active = err == OK
	status_changed.emit("UDP :%d · receive only" % port if active else "UDP bind failed: %s" % error_string(err))
	return err

func stop() -> void:
	socket.close()
	active = false

func _process(_dt: float) -> void:
	if not active:
		return
	for i in range(mini(socket.get_available_packet_count(),128)):
		var parsed: Variant = JSON.parse_string(socket.get_packet().get_string_from_utf8())
		if parsed is Dictionary and parsed.get("type") == "neuma_dual_telemetry":
			message.emit(parsed)
