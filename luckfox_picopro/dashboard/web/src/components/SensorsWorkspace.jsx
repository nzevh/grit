import { Reading, Region, Surface } from "../missionContext";
import { SensorInventory,SensorZones } from "./SensorWidgets";
import { Button, Card, CardHeader, Badge } from "./ui/primitives.jsx";
import { Download } from "lucide-react";

export function SensorsWorkspace() {
  return (
    <Region as="section" className="workspace ws-page" id="view-sensors" role="tabpanel" aria-labelledby="tab-sensors">
  <header className="page-head sensor-page-head">
    <div>
      <span className="eyebrow">Telemetry / Device inventory</span>
      <h2>Sensor observatory<span className="title-period">.</span></h2>
      <p>Inspect individual instruments, raw measurements and signal health.</p>
    </div>
    <div className="sensor-page-actions">
      <Badge className="sensor-source" id="sensorSource">SIMULATED</Badge>
      <Button className="btn-ghost" id="sensorExportBtn" type="button"><Download className="action-icon" aria-hidden="true" />Export snapshot .CSV</Button>
    </div>
  </header>
  <div className="sensor-scroll">
    <section className="sensor-summary" aria-label="Sensor status">
      <div><span>Data source</span><Reading as="strong" id="sensorFeed">Hardware twin</Reading></div>
      <div><span>Diagnostics age</span><Reading as="strong" id="sensorDiagAge">—</Reading></div>
      <div><span>Sensor detail age</span><Reading as="strong" id="sensorDetailAge">—</Reading></div>
      <div><span>ToF frame age</span><Reading as="strong" id="sensorTofAge">—</Reading></div>
    </section>
    <div className="sensor-section-heading"><h3>Instruments <span className="section-index">01</span></h3><span>Live availability and engineering units</span></div>
    <SensorInventory />
    <div className="sensor-section-heading"><h3>Range array <span className="section-index">02 / 64 zones</span></h3><span>Distance in millimetres / raw target status</span></div>
    <Card className="card sensor-zone-card" as="article">
      <div className="sensor-zone-toolbar"><Reading as="span" id="sensorTofSummary">Awaiting frame</Reading><span>Click a zone to inspect its status</span></div>
      <SensorZones />
      <Reading as="div" className="sensor-zone-detail" id="sensorZoneDetail">Select a zone</Reading>
    </Card>
    <div className="sensor-section-heading"><h3>Signal analysis <span className="section-index">03</span></h3><span>Existing plots and additional instrument traces</span></div>
    <div className="bento-grid bento-3x2 sensor-plots">
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Acceleration · XYZ</h3><Badge className="badge" id="imuRmsSub">RMS 0.062 g</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotImuTime" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Vibration FFT · raw capture</h3><Badge className="badge" id="fftPeakSub">Peak ~45 Hz</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotImuFft" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>ToF 8×8 depth (mm)</h3><Badge className="badge" id="tofValidSub">64/64 valid</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotTofGrid" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Current &amp; power</h3><Badge className="badge" id="inaSub">0.36 A</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotCurrent" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>PID velocity tracking</h3><Badge className="badge" id="pidSub">vL 0.35 vR 0.35</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotPid" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Heading, ωz &amp; US-100</h3><Badge className="badge" id="magSub">ψ 0°</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotCompassSlip" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Gyroscope · XYZ</h3><Badge className="badge">rad/s</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotGyroAxes" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Magnetometer · XYZ</h3><Badge className="badge">µT</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotMagAxes" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>US-100 range</h3><Badge className="badge">mm</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotSonarRange" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>INA226 current · per channel</h3><Badge className="badge">A</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotInaChannels" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Encoder velocities</h3><Badge className="badge">m/s</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotEncoderChannels" /></div>
      </Card>
      <Card className="card plot-card" as="article">
        <CardHeader className="card-header"><h3>Bus voltage · per channel</h3><Badge className="badge">V</Badge></CardHeader>
        <div className="canvas-wrap"><Surface className="plot-canvas" id="plotInaVoltage" /></div>
      </Card>
    </div>
  </div>
</Region>
  );
}
