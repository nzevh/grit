import { createRoot } from "react-dom/client";
import { Activity, Battery, CircuitBoard, Compass, Gauge, Radar, Radio, ScanLine } from "lucide-react";
import { Badge, Button, Card } from "./ui/primitives.jsx";

const icons = { imu: Activity, mag: Compass, sonar: Radio, tof: Radar, battery: Battery, pose: ScanLine };
function InstrumentCard({ row }) {
  const Icon = icons[row.id] || (row.id.startsWith("ina") ? CircuitBoard : Gauge);
  return <Card as="article" className="instrument" data-instrument={row.id}>
    <div className="instrument-head">
      <div className="instrument-identity">
        <div className="instrument-icon"><Icon size={18} aria-hidden="true" /></div>
        <div><h4>{row.name}</h4><div className="instrument-meta">{row.meta}</div></div>
      </div>
      <Badge className="instrument-status" data-tone={row.status[1]}>{row.status[0]}</Badge>
    </div>
    <div className="instrument-values">
      {row.vals.map(([label, value]) => <div className="instrument-value" key={label}>
        <span>{label}</span><strong>{row.status[2] ? value : "—"}</strong>
      </div>)}
    </div>
    <div className="instrument-note">{row.note}</div>
  </Card>;
}
function ZoneGrid({ zones, selected, onSelect }) {
  return zones.map(({ index, valid, available, status, distance }) =>
    <Button key={index} className="sensor-zone" data-valid={String(valid)}
      aria-pressed={index === selected}
      aria-label={"Zone " + (index + 1) + (available ? ", status " + status + ", " + (valid ? distance + " mm" : "invalid") : ", unavailable")}
      onClick={() => onSelect(index)}>
      <strong>{valid ? distance : "—"}</strong>
      <span>{"Z" + String(index + 1).padStart(2, "0") + (available ? " · S" + status : "")}</span>
    </Button>);
}

// These two empty host nodes are dedicated React islands. Unlike the legacy
// engine-owned shell, React reconciles their real telemetry props every update.
let inventoryRoot;
let zoneRoot;
export function renderSensorWidgets(rows, zones, selected, onSelect) {
  inventoryRoot ??= createRoot(document.getElementById("sensorInventory"));
  zoneRoot ??= createRoot(document.getElementById("sensorZones"));
  inventoryRoot.render(rows.map(row => <InstrumentCard key={row.id} row={row} />));
  zoneRoot.render(<ZoneGrid zones={zones} selected={selected} onSelect={onSelect} />);
}
