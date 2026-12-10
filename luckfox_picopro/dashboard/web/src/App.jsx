import { MissionHeader } from "./components/MissionHeader.jsx";
import { LiveTelemetry } from "./components/LiveTelemetry.jsx";
import { MissionStatus } from "./components/MissionStatus.jsx";
import { MapWorkspace } from "./components/MapWorkspace.jsx";
import { SensorsWorkspace } from "./components/SensorsWorkspace.jsx";
import { InferenceWorkspace } from "./components/InferenceWorkspace.jsx";
import { ExperimentsWorkspace } from "./components/ExperimentsWorkspace.jsx";
import { ConnectionDialog } from "./components/ConnectionDialog.jsx";
import { OverviewDialog } from "./components/OverviewDialog.jsx";
import { Notifications } from "./components/Notifications.jsx";

export function App() {
  return <>
    <div className="boot-error" id="bootError" role="alert" hidden>
      <strong>Mission engine could not initialize.</strong> Reload the page after checking the browser console and WebGL support. No rover connection has been requested.
    </div>
    <div className="app-shell">
      <MissionHeader />
      <LiveTelemetry />
      <MissionStatus />
      <main className="main-stage">
        <MapWorkspace />
        <SensorsWorkspace />
        <InferenceWorkspace />
        <ExperimentsWorkspace />
      </main>
    </div>
    <ConnectionDialog />
    <OverviewDialog />
    <Notifications />
  </>;
}
