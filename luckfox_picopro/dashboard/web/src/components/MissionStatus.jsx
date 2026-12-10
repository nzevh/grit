import { Reading, Region } from "../missionContext";
import { Button } from "./ui/primitives.jsx";
import { Map, Activity } from "lucide-react";

export function MissionStatus() {
  return (
    <section className="mission-status" aria-label="Mission status">
  <Region as="div" className="mission-state" data-tone="demo" id="missionSafety"><span className="mission-dot" /><Reading as="strong" id="missionSafetyText">SIMULATION ONLY</Reading></Region>
  <div className="mission-stat"><span>Requested</span><Reading as="strong" id="missionRequested">Stopped</Reading></div>
  <div className="mission-stat"><span>ESP32 reported</span><Reading as="strong" id="missionReported">Not connected</Reading></div>
  <div className="mission-stat"><span>Telemetry age</span><Reading as="strong" id="missionAge">—</Reading></div>
  <div className="mission-stat"><span>UDP gaps / reorder</span><Reading as="strong" id="missionUdp">—</Reading></div>
  <div className="mission-stat"><span>Map coverage</span><Reading as="strong" id="missionCoverage">0 m²</Reading></div>
  <Button className="btn-ghost mission-action" id="missionOverview" type="button"><Map className="action-icon" aria-hidden="true" />Mission overview</Button>
  <Button className="btn-ghost" id="missionDiagnostics" type="button"><Activity className="action-icon" aria-hidden="true" />Diagnostics</Button>
</section>
  );
}
