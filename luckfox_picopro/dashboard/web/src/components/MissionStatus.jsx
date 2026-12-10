import { Button } from "./ui/primitives.jsx";
import { Map, Activity } from "lucide-react";

export function MissionStatus() {
  return (
    <section className="mission-status" aria-label="Mission status">
  <div className="mission-state" data-tone="demo" id="missionSafety"><span className="mission-dot" /><strong id="missionSafetyText">SIMULATION ONLY</strong></div>
  <div className="mission-stat"><span>Requested</span><strong id="missionRequested">Stopped</strong></div>
  <div className="mission-stat"><span>ESP32 reported</span><strong id="missionReported">Not connected</strong></div>
  <div className="mission-stat"><span>Telemetry age</span><strong id="missionAge">—</strong></div>
  <div className="mission-stat"><span>UDP gaps / reorder</span><strong id="missionUdp">—</strong></div>
  <div className="mission-stat"><span>Map coverage</span><strong id="missionCoverage">0 m²</strong></div>
  <Button className="btn-ghost mission-action" id="missionOverview" type="button"><Map className="action-icon" aria-hidden="true" />Mission overview</Button>
  <Button className="btn-ghost" id="missionDiagnostics" type="button"><Activity className="action-icon" aria-hidden="true" />Diagnostics</Button>
</section>
  );
}
