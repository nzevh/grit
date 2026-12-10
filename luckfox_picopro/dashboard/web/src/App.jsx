import { MissionProvider,useMission,useField } from "./missionContext";
import { Tabs } from "./components/ui/tabs";
import { TooltipProvider } from "./components/ui/tooltip";
import { MissionHeader, WorkspaceNavigation } from "./components/MissionHeader";
import { LiveTelemetry } from "./components/LiveTelemetry";
import { MissionStatus } from "./components/MissionStatus";
import { MapWorkspace } from "./components/MapWorkspace";
import { SensorsWorkspace } from "./components/SensorsWorkspace";
import { InferenceWorkspace } from "./components/InferenceWorkspace";
import { ExperimentsWorkspace } from "./components/ExperimentsWorkspace";
import { ConnectionDialog } from "./components/ConnectionDialog";
import { OverviewDialog } from "./components/OverviewDialog";
import { Notifications } from "./components/Notifications";
function MissionShell(){
 const store=useMission(),workspace=useField("workspace"),failed=useField("bootError",false);
 return <>
  <div className="boot-error" id="bootError" role="alert" hidden={!failed}><strong>Mission engine could not initialize.</strong> Reload after checking WebGL support and browser console. No rover connection has been requested.</div>
  <Tabs value={workspace} onValueChange={v=>store.dispatch("workspace",v)} className="app-shell">
   <MissionHeader/><WorkspaceNavigation/><LiveTelemetry/><MissionStatus/>
   <main className="main-stage"><MapWorkspace/><SensorsWorkspace/><InferenceWorkspace/><ExperimentsWorkspace/></main>
  </Tabs>
  <ConnectionDialog/><OverviewDialog/><Notifications/>
 </>;
}
export function App(){return <MissionProvider><TooltipProvider><MissionShell/></TooltipProvider></MissionProvider>;}
