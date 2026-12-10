import { Button, Dialog, DialogContent, DialogHeader, DialogFooter, DialogDescription, Input, Label } from "./ui/primitives.jsx";
import { X } from "lucide-react";

export function ConnectionDialog() {
  return (
    <Dialog className="modal-backdrop" id="conn-modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
  <DialogContent className="modal-card">
    <DialogHeader className="modal-header">
      <h3 id="modalTitle">WebSocket bridge</h3>
      <Button className="icon-btn icon-light" id="closeConnModalBtn" aria-label="Close" type="button"><X className="action-icon" aria-hidden="true" /></Button>
    </DialogHeader>
    <DialogDescription className="modal-desc">Connect to <code>telemetry_websocket_bridge.py</code> for live teleop, .npz recording and voxel streaming.</DialogDescription>
    <div className="form-field"><Label htmlFor="inpWsUrl">Bridge URL</Label><Input type="url" id="inpWsUrl" defaultValue="ws://localhost:8765" /></div>
    <div className="form-field"><Label htmlFor="inpWsToken">Bridge token (if configured)</Label><Input type="password" id="inpWsToken" autoComplete="off" /></div>
    <DialogDescription className="modal-desc">
      Device IPs are configured on the bridge host using 
      <code>NEUMA_ESP32_IP</code>
       and 
      <code>NEUMA_LUCKFOX_IP</code>
      . Connect only to a trusted bridge. A connection never arms the rover.
    </DialogDescription>
    <DialogFooter className="modal-footer">
      <Button className="btn-ghost btn-light" id="disconnectBridgeBtn" type="button">Disconnect</Button>
      <Button className="btn-solid" id="connectBridgeBtn" type="button">Connect</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
  );
}
