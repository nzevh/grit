class_name NeumaBridge
extends Node

signal message(data: Dictionary)
signal status_changed(status: String)
var socket := WebSocketPeer.new()
var active := false
var connected := false
var deadline := 0
var address := ""

func connect_bridge(url: String) -> void:
	disconnect_bridge()
	if not (url.begins_with("ws://") or url.begins_with("wss://")):
		status_changed.emit("Invalid WebSocket URL")
		return
	address = url
	socket = WebSocketPeer.new()
	var error := socket.connect_to_url(url)
	if error != OK:
		status_changed.emit("Connection failed: %s" % error_string(error))
		return
	active = true
	deadline = Time.get_ticks_msec() + 8000
	status_changed.emit("Connecting…")

func disconnect_bridge() -> void:
	if active:
		socket.close()
	active = false
	connected = false
	status_changed.emit("Disconnected")

func _process(_delta: float) -> void:
	if not active:
		return
	socket.poll()
	match socket.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not connected:
				connected = true
				status_changed.emit("LIVE · read-only")
			# Bounded processing prevents telemetry bursts starving rendering.
			for i in range(mini(socket.get_available_packet_count(), 128)):
				var data: Variant = JSON.parse_string(socket.get_packet().get_string_from_utf8())
				if data is Dictionary:
					message.emit(data)
		WebSocketPeer.STATE_CLOSED:
			active = false
			connected = false
			status_changed.emit("Disconnected")
		WebSocketPeer.STATE_CONNECTING:
			if Time.get_ticks_msec() > deadline:
				disconnect_bridge()
				status_changed.emit("Connection timed out")
