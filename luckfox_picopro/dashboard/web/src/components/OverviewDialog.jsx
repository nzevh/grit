import { Button, Dialog, DialogContent, DialogHeader, DialogDescription } from "./ui/primitives.jsx";
import { X } from "lucide-react";

export function OverviewDialog() {
  return (
    <Dialog className="modal-backdrop" id="overviewModal" role="dialog" aria-modal="true" aria-labelledby="overviewTitle">
  <DialogContent className="modal-card overview-card">
    <DialogHeader className="modal-header">
      <h3 id="overviewTitle">Long-distance mission overview</h3>
      <Button className="icon-btn" id="closeOverview" aria-label="Close overview" type="button"><X className="action-icon" aria-hidden="true" /></Button>
    </DialogHeader>
    <DialogDescription className="modal-desc" id="overviewStats">Awaiting Luckfox map telemetry</DialogDescription>
    <canvas id="overviewCanvas" width="640" height="360" aria-label="Observed map tiles and rover location" />
    <DialogDescription className="modal-desc">This overview shows received 1.6 m tiles, not every stored cell. The 3D live view remains a bounded 10 m window. Load the complete mission PLY from Luckfox to inspect all recorded points.</DialogDescription>
  </DialogContent>
</Dialog>
  );
}
