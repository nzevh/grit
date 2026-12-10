import { Reading } from "../missionContext";
import { MetricCard } from "./ui/primitives.jsx";
import { Activity, Layers3, Cpu, CircuitBoard, ArrowLeftRight, Zap, Battery, Radar } from "lucide-react";

export function LiveTelemetry() {
  return (
    <section className="kpi-strip" aria-label="Live telemetry">
  <MetricCard className="kpi-item">
    <span className="kpi-label"><CircuitBoard className="metric-icon" aria-hidden="true" />Drive &amp; Buses</span>
    <Reading as="span" className="kpi-value" id="kpi-esp-cores">4W2D MG310</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Activity className="metric-icon" aria-hidden="true" />IMU 2 kHz</span>
    <Reading as="span" className="kpi-value" id="kpi-imu-fifo">2000 Hz · 0 OVF</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Cpu className="metric-icon" aria-hidden="true" />NPU (6-ch)</span>
    <Reading as="span" className="kpi-value" id="kpi-npu-lat">0.86 ms · INT8</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><ArrowLeftRight className="metric-icon" aria-hidden="true" />UART1 COBS</span>
    <Reading as="span" className="kpi-value" id="kpi-uart-bw">30.9 kB/s · 2.1 ms</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Zap className="metric-icon" aria-hidden="true" />INA226 Power</span>
    <Reading as="span" className="kpi-value" id="kpi-power">0.36 A · 4.21 W</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Battery className="metric-icon" aria-hidden="true" />4S LiHV</span>
    <Reading as="span" className="kpi-value" id="kpi-batt">15.40 V</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Radar className="metric-icon" aria-hidden="true" />ToF + US-100</span>
    <Reading as="span" className="kpi-value" id="kpi-range">ToF 64/64 · 185 cm</Reading>
  </MetricCard>
  <MetricCard className="kpi-item">
    <span className="kpi-label"><Layers3 className="metric-icon" aria-hidden="true" />5 cm · view</span>
    <Reading as="span" className="kpi-value" id="kpi-voxels">0 / 40,000</Reading>
  </MetricCard>
</section>
  );
}
