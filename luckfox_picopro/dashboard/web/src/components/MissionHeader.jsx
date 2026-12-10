import { Reading, Region, FileInput } from "../missionContext";
import { Button, TabsList, TabsTrigger, ButtonGroup } from "./ui/primitives.jsx";
import { Box, ChevronDown, PanelLeft, PanelRight, PanelBottom, Trash2, Download, Square, Upload, Activity, Layers3, Cpu, FlaskConical } from "lucide-react";

export function MissionHeader() {
  return (
    <header className="topbar">
  <div className="topbar-left">
    <div className="brand">
      <div className="brand-mark" aria-hidden="true"><Box className="action-icon" aria-hidden="true" /></div>
      <div className="brand-text"><span className="brand-name">NEUMA</span><span className="brand-sub">MISSION CONTROL</span></div>
    </div>
    <Button className="status-pill" id="openConnModalBtn" title="Configure WebSocket bridge" type="button">
      <Region as="span" className="status-dot" id="connDot" />
      <Reading as="span" id="connText">HARDWARE TWIN · SIMULATED</Reading>
      <ChevronDown className="connection-chevron" aria-hidden="true" />
    </Button>
  </div>
  <div className="topbar-right">
    <span className="header-command-label">Map tools</span>
    <ButtonGroup className="panel-toggles" id="mapPanelToggles">
      <Button className="icon-btn active" id="toggleLeftBtn" aria-pressed="true" title="Left panel [L]" aria-label="Toggle left panel" type="button"><PanelLeft className="action-icon" aria-hidden="true" /></Button>
      <Button className="icon-btn active" id="toggleRightBtn" aria-pressed="true" title="Right panel [R]" aria-label="Toggle right panel" type="button"><PanelRight className="action-icon" aria-hidden="true" /></Button>
      <Button className="icon-btn active" id="toggleDockBtn" aria-pressed="true" title="Control dock [B]" aria-label="Toggle control dock" type="button"><PanelBottom className="action-icon" aria-hidden="true" /></Button>
    </ButtonGroup>
    <div className="topbar-map-actions" aria-label="Map files">
      <Button className="btn-ghost" id="clearMapBtn" title="Clear displayed map" type="button"><Trash2 className="action-icon" aria-hidden="true" />Clear map</Button>
      <Button className="btn-ghost" id="exportPlyBtn" type="button"><Download className="action-icon" aria-hidden="true" />Export PLY</Button>
      <Button className="btn-ghost" id="openModelFileBtn" type="button" title="Load rover model (.glb, .obj, .stl)"><Box className="action-icon" aria-hidden="true" />Rover model</Button>
      <FileInput type="file" id="modelInput" accept=".glb,.gltf,.obj,.stl" hidden />
      <Button className="btn-solid" id="openPlyFileBtn" type="button"><Upload className="action-icon" aria-hidden="true" />Import PLY</Button>
      <FileInput type="file" id="plyInput" accept=".ply" hidden />
    </div>
    <Button className="global-stop" id="globalStopBtn" title="Request software stop — physical E-stop remains independent" type="button"><Square className="action-icon" aria-hidden="true" /> STOP</Button>
  </div>
</header>
  );
}

export function WorkspaceNavigation() {
 return <nav className="workspace-nav" aria-label="Mission workspaces">
 <span className="rail-label">Workspace</span>
  <TabsList className="nav-tabs" role="tablist" aria-label="Workspaces">
    <TabsTrigger className="nav-tab" id="tab-map" data-ws="view-map" role="tab" aria-controls="view-map" type="button"><Layers3 className="nav-icon" aria-hidden="true" /><span>3D Map</span><kbd>1</kbd></TabsTrigger>
    <TabsTrigger className="nav-tab" id="tab-sensors" data-ws="view-sensors" role="tab" aria-controls="view-sensors" type="button"><Activity className="nav-icon" aria-hidden="true" /><span>Sensors</span><kbd>2</kbd></TabsTrigger>
    <TabsTrigger className="nav-tab" id="tab-npu" data-ws="view-npu" role="tab" aria-controls="view-npu" type="button"><Cpu className="nav-icon" aria-hidden="true" /><span>NPU &amp; UART</span><kbd>3</kbd></TabsTrigger>
    <TabsTrigger className="nav-tab" id="tab-eval" data-ws="view-eval" role="tab" aria-controls="view-eval" type="button"><FlaskConical className="nav-icon" aria-hidden="true" /><span>Experiments</span><kbd>4</kbd></TabsTrigger>
  </TabsList>
 <div className="rail-footer"><span className="rail-dot"/>NEUMA</div>
 </nav>;
}
