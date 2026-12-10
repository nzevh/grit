import { Region, Surface } from "../missionContext";
import { Button, Card, CardHeader, Badge, Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "./ui/primitives.jsx";

export function ExperimentsWorkspace() {
  return (
    <Region as="section" className="workspace ws-page" id="view-eval" role="tabpanel" aria-labelledby="tab-eval">
  <header className="page-head"><span className="eyebrow">Validation</span><h2>Validation lab<span className="title-period">.</span></h2><p>Validation protocols, experimental results and mission exports.</p></header>
  <div className="bento-grid bento-eval">
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Exp 1: confusion matrix (Loc B)</h3><Badge className="badge">6-ch CNN</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotConfMatrix" /></div>
    </Card>
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Exp 2: channel ablation</h3><Badge className="badge">Macro-F1</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotAblation" /></div>
    </Card>
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header">
        <h3>Exp 5 &amp; 8: loop closure</h3>
        <Button className="chip-btn chip-light" id="applyLoopClosureBtn" disabled type="button">Awaiting measurement</Button>
      </CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotLoopClosure" /></div>
    </Card>
    <Card className="card table-card validation-matrix span-2" as="article">
      <CardHeader className="card-header"><h3>Ten-experiment validation matrix</h3><Badge className="badge">Project NEUMA</Badge></CardHeader>
      <div className="table-scroll">
        <Table className="data-table">
          <TableHeader>
            <TableRow>
              <TableHead>Experiment</TableHead>
              <TableHead>Protocol</TableHead>
              <TableHead>Metric</TableHead>
              <TableHead>Target</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>1. Terrain classification</TableCell>
              <TableCell>Train Loc A, test held-out Loc B</TableCell>
              <TableCell>Macro-F1</TableCell>
              <TableCell>Held-out Loc B</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>2. Input ablation</TableCell>
              <TableCell>3-ch → 4-ch → 5-ch → 6-ch</TableCell>
              <TableCell>Δ Macro-F1</TableCell>
              <TableCell>Steering robustness</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>3. Speed robustness</TableCell>
              <TableCell>Train 0.20 &amp; 0.35, test 0.50 m/s</TableCell>
              <TableCell>ΔF1</TableCell>
              <TableCell>Speed-conditioned</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>4. Quantization &amp; latency</TableCell>
              <TableCell>FP32 ONNX vs INT8 .rknn</TableCell>
              <TableCell>ΔF1 / cos / ms</TableCell>
              <TableCell>Measure latency and cosine similarity</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>5. Odometry loop drift</TableCell>
              <TableCell>4 m square, 5 CW + 5 CCW</TableCell>
              <TableCell>Return-to-start error</TableCell>
              <TableCell>Calibrated Dw &amp; b</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>6. Slip detection</TableCell>
              <TableCell>Tape vs loose gravel/sand</TableCell>
              <TableCell>Slip-flag hit rate</TableCell>
              <TableCell>3-cue + differential drive</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>7. Height accuracy</TableCell>
              <TableCell>15% ramp, 3.5 cm step vs laser</TableCell>
              <TableCell>Height RMSE (mm)</TableCell>
              <TableCell>1D Kalman ToF</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>8. Whole-map quality</TableCell>
              <TableCell>Multi-surface raw vs loop-closed</TableCell>
              <TableCell>Height RMSE / cell acc</TableCell>
              <TableCell>5×5 cm grid</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>9. Split arch &amp; glass</TableCell>
              <TableCell>ESP32 + Luckfox vs single board</TableCell>
              <TableCell>IMU OVF / glass flag</TableCell>
              <TableCell>0 OVF · sonar hit</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
            <TableRow>
              <TableCell>10. Lights-off run</TableCell>
              <TableCell>Multi-surface course at 0 lux</TableCell>
              <TableCell>Δ vs lit baseline</TableCell>
              <TableCell>Camera-free parity</TableCell>
              <TableCell><Badge className="pill-ok">NOT RUN</Badge></TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </Card>
    <Card className="card" as="article">
      <CardHeader className="card-header"><h3>Export</h3><Badge className="badge">PLY / CSV</Badge></CardHeader>
      <div className="export-stack">
        <Button className="btn-solid full" id="expPlyBtn2" type="button">Download smooth terrain .PLY</Button>
        <Button className="btn-ghost full" id="expCsvBtn" type="button">Download 5 cm grid .CSV</Button>
        <p className="helper-copy">
          Mode 1 recordings save to 
          <code>ml_suite/dataset_npz/&lt;loc&gt;/&lt;surface&gt;/</code>
           with 2 kHz accel, gyro ωz, wheel speeds, INA226 current and steering targets.
        </p>
      </div>
    </Card>
  </div>
</Region>
  );
}
