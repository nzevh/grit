import { Layers3, ListFilter, Navigation, CircleDot, Radio, ShieldCheck } from "lucide-react";
import { Reading, Region, Surface, Legend, Joystick } from "../missionContext";
import { Button, Card, CardHeader, Badge, Slider, Switch, NativeSelect, Label, ButtonGroup,Meter } from "./ui/primitives.jsx";

export function MapWorkspace() {
  return (
    <Region as="section" className="workspace active" id="view-map" role="tabpanel" aria-labelledby="tab-map">
  <Region as="div" className="map-layout" id="mapLayout">
    <aside className="sidebar sidebar-left" id="leftSidebar">
      <div className="inspector-label"><ListFilter size={15}/> Terrain &amp; hardware</div>
      <Card className="card" as="div">
        <CardHeader className="card-header"><h3>Surface Classes</h3><Badge className="badge">5×5 cm</Badge></CardHeader>
        <Legend />
      </Card>
      <Card className="card" as="div">
        <CardHeader className="card-header"><h3>ESP32-S3</h3><Badge className="badge" id="e-drive-layout">4W2D MG310</Badge></CardHeader>
        <div className="kv-list">
          <div className="kv-item"><span>IMU rate</span><Reading as="strong" id="e-imu-rate">2000 Hz · 0 OVF</Reading></div>
          <div className="kv-item"><span>IMU temp</span><Reading as="strong" id="e-imu-temp">31.4 °C</Reading></div>
          <div className="kv-item"><span>Vibration RMS</span><Reading as="strong" id="e-dsp-rms">0.062 g</Reading></div>
        </div>
        <div className="wheel-grid">
          <Region as="div" className="wheel-card" id="wc-0">
            <div className="wheel-card-top"><span>FL / L</span><Reading as="span" id="wc-pwm-0">0%</Reading></div>
            <Reading as="div" className="wheel-metric" id="wc-i-0">0.00A · 0.00m/s</Reading>
            <Reading as="div" className="wheel-sub" id="wc-p-0">PCNT 0</Reading>
          </Region>
          <Region as="div" className="wheel-card" id="wc-1">
            <div className="wheel-card-top"><span>FR / R</span><Reading as="span" id="wc-pwm-1">0%</Reading></div>
            <Reading as="div" className="wheel-metric" id="wc-i-1">0.00A · 0.00m/s</Reading>
            <Reading as="div" className="wheel-sub" id="wc-p-1">PCNT 0</Reading>
          </Region>
          <Region as="div" className="wheel-card inactive" id="wc-2">
            <div className="wheel-card-top"><span>W3</span><Reading as="span" id="wc-pwm-2">--</Reading></div>
            <Reading as="div" className="wheel-metric" id="wc-i-2">Free wheel</Reading>
            <Reading as="div" className="wheel-sub" id="wc-p-2">Passive</Reading>
          </Region>
          <Region as="div" className="wheel-card inactive" id="wc-3">
            <div className="wheel-card-top"><span>W4</span><Reading as="span" id="wc-pwm-3">--</Reading></div>
            <Reading as="div" className="wheel-metric" id="wc-i-3">Free wheel</Reading>
            <Reading as="div" className="wheel-sub" id="wc-p-3">Passive</Reading>
          </Region>
        </div>
        <div className="kv-list">
          <div className="kv-item"><span>Magnetometer</span><Reading as="strong" id="e-mag">46.2 µT</Reading></div>
          <div className="kv-item"><span>I2C errors</span><Reading as="strong" id="e-i2c-err">0</Reading></div>
          <div className="kv-item"><span>SRAM / PSRAM</span><Reading as="strong" id="e-heap">214 KB / 7.8 MB</Reading></div>
        </div>
      </Card>
    </aside>
    <Region as="div" className="viewport-center" id="viewportContainer">
      <Surface id="webgl-canvas" />
      <div className="viewport-title"><Layers3 size={17}/><div><strong>Terrain map</strong><span>Local 3D view · 5 cm grid</span></div></div>
      <div className="viewport-toolbar-top">
        <ButtonGroup className="segmented" id="renderModeSeg" role="group" aria-label="Shader mode">
          <Button data-rmode="class" className="active" type="button">Classes</Button>
          <Button data-rmode="elev" type="button">Elevation</Button>
          <Button data-rmode="rough" type="button">Roughness</Button>
          <Button data-rmode="var" type="button">Variance</Button>
          <Button data-rmode="wire" type="button">Wire</Button>
        </ButtonGroup>
        <div className="cam-controls">
          <Button className="chip-btn active" id="surfaceViewBtn" title="Render a continuous smoothed terrain mesh" type="button">Surface</Button>
          <Button className="chip-btn" id="voxelViewBtn" title="Show the original 5 cm voxel columns" type="button">5 cm cubes</Button>
          <Button className="chip-btn active" id="followCamBtn" type="button">Follow</Button>
          <Button className="chip-btn" id="camTopBtn" type="button">Top</Button>
          <Button className="chip-btn" id="camIsoBtn" type="button">Iso</Button>
        </div>
      </div>
      <div className="viewport-hud-badge"><Reading as="span" id="hudCoord">X 0.00m · Y 0.00m · Z 0.00m</Reading><span className="sep">|</span><Reading as="span" id="hudSteer">STRAIGHT</Reading></div>
    </Region>
    <aside className="sidebar sidebar-right" id="rightSidebar">
      <div className="inspector-label"><Radio size={15}/> Live analysis</div>
      <Card className="card" as="div">
        <CardHeader className="card-header"><h3>RV1106 NPU</h3><Badge className="badge">RKNPU2</Badge></CardHeader>
        <div className="pred-banner">
          <div className="prediction-copy">
            <span className="pred-label">SURFACE PREDICTION</span>
            <div className="pred-main"><Reading as="strong" id="l-npu-pred">0: TILE</Reading></div>
            <span className="pred-caption">Model confidence</span>
          </div>
          <Region as="div" className="confidence-ring" id="confidenceRing" data-available="false"><Reading as="span" id="l-npu-conf">—</Reading></Region>
        </div>
        <div className="kv-list">
          <div className="kv-item"><span>Latency</span><Reading as="strong" id="l-npu-ms">0.86 ms / win</Reading></div>
          <div className="kv-item"><span>Window → class RTT</span><Reading as="strong" id="l-rtt">2,140 µs</Reading></div>
          <div className="kv-item"><span>COBS frames / drops</span><Reading as="strong" id="l-cobs">0 / 0</Reading></div>
          <div className="kv-item"><span>Cortex-A7</span><Reading as="strong" id="l-cpu">34% · 44 °C</Reading></div>
          <div className="kv-item"><span>RAM free</span><Reading as="strong" id="l-ram">96.4 MB</Reading></div>
        </div>
      </Card>
      <Card className="card" as="div">
        <CardHeader className="card-header"><h3>Pose &amp; Slip</h3><Badge className="badge" id="m-mode-tag">MODE 2</Badge></CardHeader>
        <div className="kv-list">
          <div className="kv-item"><span>Mapped / wheel cells</span><Reading as="strong" id="m-voxels-pair">0 / 0</Reading></div>
          <div className="kv-item"><span>Position</span><Reading as="strong" id="m-xyz">0.00, 0.00, 0.00 m</Reading></div>
          <div className="kv-item"><span>Roll / Pitch / Yaw</span><Reading as="strong" id="m-rpy">0° / 0° / 0°</Reading></div>
          <div className="kv-item"><span>Wheel speed L / R</span><Reading as="strong" id="m-speed">0.00 / 0.00 m/s</Reading></div>
          <div className="kv-item"><span>Steering ωz</span><Reading as="strong" id="m-steer">+0.00 rad/s</Reading></div>
          <div className="kv-item"><span>Z drift</span><Reading as="strong" id="m-zdrift">+0.000 m</Reading></div>
          <div className="kv-item"><span>Slip score</span><Reading as="strong" id="m-slip">0.03 (LOW)</Reading></div>
        </div>
        <div className="meter-group">
          <div className="meter-row">
            <div className="meter-head"><span>Yaw residual</span><Reading as="span" id="cue1-val">0.02</Reading></div>
            <Meter id="cue1-bar" label="Yaw residual"/>
          </div>
          <div className="meter-row">
            <div className="meter-head"><span>Current excess</span><Reading as="span" id="cue2-val">0.04</Reading></div>
            <Meter id="cue2-bar" label="Current excess"/>
          </div>
          <div className="meter-row">
            <div className="meter-head"><span>Vibration vs speed</span><Reading as="span" id="cue3-val">0.03</Reading></div>
            <Meter id="cue3-bar" label="Vibration vs speed"/>
          </div>
        </div>
      </Card>
    </aside>
    <section className="control-dock" id="controlDock" aria-label="Controls">
      <div className="dock-section">
        <div className="dock-header"><span><ShieldCheck size={15}/> Mission control</span><Reading as="span" className="mono" id="dockTimerLabel">T+00:00:00</Reading></div>
        <ButtonGroup className="btn-group">
          <Button className="ctrl-btn" id="btnMode1" type="button">Mode 1: Log</Button>
          <Button className="ctrl-btn active" id="btnMode2" type="button">Mode 2: Map</Button>
        </ButtonGroup>
        <ButtonGroup className="btn-group">
          <Button className="ctrl-btn" id="btnStateRun" type="button">Run</Button>
          <Button className="ctrl-btn" id="btnStatePause" type="button">Pause</Button>
          <Button className="ctrl-btn stop-on" id="btnStateStop" type="button">Stop</Button>
        </ButtonGroup>
        <ButtonGroup className="btn-group">
          <Button className="ctrl-btn danger" id="btnEstop" type="button">Software stop</Button>
          <Button className="ctrl-btn" id="btnClearEstop" type="button">Request arm</Button>
        </ButtonGroup>
      </div>
      <div className="dock-section dock-section-wide">
        <div className="dock-header"><span><CircleDot size={15}/> Recorder &amp; map settings</span><Reading as="span" className="mono" id="recStatusBadge">IDLE · 0.0k smp</Reading></div>
        <div className="recorder-row">
          <NativeSelect id="selLoc" className="field-select" aria-label="Location"><option value="locA">locA (train)</option><option value="locB">locB (held-out)</option><option value="bench">bench (lifted)</option></NativeSelect>
          <NativeSelect id="selDur" className="field-select" aria-label="Duration" defaultValue="120"><option value="120">120 s</option><option value="60">60 s</option><option value="0">Manual stop (max 1 h)</option></NativeSelect>
          <Button className="ctrl-btn rec-btn" id="btnRecToggle" type="button">REC .NPZ</Button>
        </div>
        <div className="surface-chips" id="surfChipGrid" role="group" aria-label="Surface label">
          <Button className="surf-chip active" data-surf="0" type="button">0 Tile</Button>
          <Button className="surf-chip" data-surf="1" type="button">1 Asphalt</Button>
          <Button className="surf-chip" data-surf="2" type="button">2 Gravel</Button>
          <Button className="surf-chip" data-surf="3" type="button">3 Grass</Button>
          <Button className="surf-chip" data-surf="4" type="button">4 Lifted</Button>
          <Button className="surf-chip" data-surf="5" type="button">5 Auto</Button>
        </div>
        <div className="speed-bar">
          <div className="speed-presets">
            <Button className="preset-btn" data-spd="0.20" type="button">0.20</Button>
            <Button className="preset-btn active" data-spd="0.35" type="button">0.35</Button>
            <Button className="preset-btn" data-spd="0.50" type="button">0.50</Button>
          </div>
          <Slider type="range" id="speedSetpointSlider" min="0.15" max="0.80" step="0.05" aria-label="Target speed" defaultValue="0.35" />
          <Reading as="span" className="speed-readout" id="speedSetpointVal">0.35 m/s</Reading>
        </div>
        <div className="map-smooth-row" role="group" aria-label="Live map smoothing">
          <Label className="smooth-toggle" htmlFor="autoSmoothToggle">
            <Switch type="checkbox" id="autoSmoothToggle" defaultChecked />

            <span className="smooth-toggle-label">Auto smooth</span>
          </Label>
          <div className="smooth-strength">
            <Label htmlFor="mapSmoothStrength">SMOOTH</Label>
            <Slider type="range" id="mapSmoothStrength" min="0" max="1" step="0.05" aria-label="Map smoothing strength" defaultValue="0.80" />
            <Reading as="output" id="mapSmoothValue" htmlFor="mapSmoothStrength">80%</Reading>
          </div>
          <Reading as="span" className="smooth-status mono" id="mapSmoothStatus">ON · BILATERAL + SURFACE</Reading>
        </div>
      </div>
      <div className="dock-section">
        <div className="dock-header"><span><Navigation size={15}/> Drive · 20 Hz</span><Reading as="span" className="mono" id="steerTelemetryLine">Δv +0.00</Reading></div>
        <ButtonGroup className="btn-group">
          <Button className="ctrl-btn" id="btnDriveManual" type="button">Manual</Button>
          <Button className="ctrl-btn" id="btnDriveCruise" type="button">Cruise</Button>
          <Button className="ctrl-btn active" id="btnDriveSim" type="button">Sim auto</Button>
        </ButtonGroup>
        <div className="teleop-body">
          <Joystick><div className="joy-ring" /><Region as="div" className="joy-stick" id="joy-stick" /></Joystick>
          <div className="wasd-wrap">
            <div className="wasd-grid">
              <div />
              <Button className="key-cap" data-key="w" type="button">W</Button>
              <div />
              <Button className="key-cap" data-key="a" type="button">A</Button>
              <Button className="key-cap" data-key="s" type="button">S</Button>
              <Button className="key-cap" data-key="d" type="button">D</Button>
            </div>
            <Button className="key-cap key-space" data-key="space" type="button">SPACE · PAUSE</Button>
          </div>
        </div>
      </div>
    </section>
  </Region>
</Region>
  );
}
