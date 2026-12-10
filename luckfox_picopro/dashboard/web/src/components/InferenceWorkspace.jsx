import { Reading, Region, Surface, UartLog } from "../missionContext";
import { Button, Card, CardHeader, Badge } from "./ui/primitives.jsx";

export function InferenceWorkspace() {
  return (
    <Region as="section" className="workspace ws-page" id="view-npu" role="tabpanel" aria-labelledby="tab-npu">
  <header className="page-head"><span className="eyebrow">Inference</span><h2>Inference &amp; transport<span className="title-period">.</span></h2><p>Inspect inference windows, model outputs and serial transport diagnostics.</p></header>
  <div className="bento-grid bento-npu">
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Input tensor (1,6,1,256)</h3><Badge className="badge">Ch5 |ωz|</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotTensorHeatmap" /></div>
    </Card>
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Softmax output</h3><Badge className="badge" id="npuLatencySub">0.86 ms</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotNpuProbs" /></div>
    </Card>
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Thread load</h3><Badge className="badge">Core1 + A7</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotCpuThreads" /></div>
    </Card>
    <Card className="card plot-card uart-inspector span-2" as="article">
      <CardHeader className="card-header"><h3>UART1 COBS inspector (921,600 baud)</h3><Badge className="badge" id="uartBwSub">30.9 kB/s</Badge></CardHeader>
      <div className="log-toolbar">
        <Button className="btn-ghost" id="injectEmiBtn" type="button">Simulate EMI fault</Button>
        <Reading as="span" className="mono" id="cobsRecoveryStatus">0x00 delimiter sync: LOCKED</Reading>
      </div>
      <UartLog />
    </Card>
    <Card className="card plot-card" as="article">
      <CardHeader className="card-header"><h3>Kalman height</h3><Badge className="badge">5×5 cm cell</Badge></CardHeader>
      <div className="canvas-wrap"><Surface className="plot-canvas" id="plotKalmanCell" /></div>
    </Card>
  </div>
</Region>
  );
}
