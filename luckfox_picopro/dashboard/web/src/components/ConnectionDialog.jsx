import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter } from "./ui/dialog";
import { Button,Input,Label } from "./ui/primitives";
import { useMission,useField } from "../missionContext";
export function ConnectionDialog(){
 const store=useMission(),open=useField("connectionOpen",false);
 return <Dialog open={open} onOpenChange={v=>{if(!v)store.dispatch("closeConnModalBtn");}}>
  <DialogContent id="conn-modal" className="connection-dialog">
   <DialogHeader><DialogTitle>WebSocket bridge</DialogTitle><DialogDescription>Connect to the authenticated NEUMA telemetry bridge. A connection never arms the rover.</DialogDescription></DialogHeader>
   <div className="form-field"><Label htmlFor="inpWsUrl">Bridge URL</Label><Input id="inpWsUrl" type="url"/></div>
   <div className="form-field"><Label htmlFor="inpWsToken">Bridge token (if configured)</Label><Input id="inpWsToken" type="password" autoComplete="off"/></div>
   <p className="modal-desc">Device IPs are configured on the bridge using <code>NEUMA_ESP32_IP</code> and <code>NEUMA_LUCKFOX_IP</code>. Connect only to a trusted bridge. Physical reset and explicit rearm remain required.</p>
   <DialogFooter><Button id="globalStopBtnDialog" className="dialog-stop" onClick={()=>store.dispatch("globalStopBtn")}>STOP</Button><Button className="btn-ghost" id="disconnectBridgeBtn">Disconnect</Button><Button className="btn-solid" id="connectBridgeBtn">Connect</Button></DialogFooter>
  </DialogContent>
 </Dialog>;
}
