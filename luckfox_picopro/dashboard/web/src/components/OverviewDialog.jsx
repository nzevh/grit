import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription } from "./ui/dialog";
import { Button } from "./ui/primitives";
import { useMission,useField,Surface,Reading } from "../missionContext";
export function OverviewDialog(){
 const store=useMission(),open=useField("overviewOpen",false);
 return <Dialog open={open} onOpenChange={v=>{if(!v)store.dispatch("closeOverview");}}>
  <DialogContent id="overviewModal" className="mission-overview-dialog">
   <DialogHeader><DialogTitle>Long-distance mission overview</DialogTitle><DialogDescription><Reading id="overviewStats">Awaiting Luckfox map telemetry</Reading></DialogDescription></DialogHeader>
   <Surface id="overviewCanvas" width="640" height="360" aria-label="Observed map tiles and rover location"/>
   <p className="modal-desc">Received 1.6 m tiles, not every stored cell. The live 3D map is a bounded 10 m view. Load the complete mission PLY from Luckfox to inspect all recorded points.</p>
  <Button className="dialog-stop" onClick={()=>store.dispatch("globalStopBtn")}>STOP</Button>
  </DialogContent>
 </Dialog>;
}
