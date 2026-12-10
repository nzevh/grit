# NEUMA Mission Control · React dashboard

The dashboard uses **Vite, React 19, Tailwind CSS 4, Lucide React and locally owned shadcn-style components**. Three.js and the PLY parser are installed as npm dependencies and all three workers are bundled locally.

## Start
Install Node.js 20.19+ (Node 22 LTS recommended), then from this directory:

```bash
npm ci
npm run dev
```

Open the local URL shown by Vite (normally http://127.0.0.1:5173). The UI starts in simulation. To use real hardware, start the existing authenticated WebSocket bridge and configure the bridge URL and token in the connection dialog. A connection does not arm the rover.

## Production
```bash
npm run build
npm run preview
```

Optional: put your GLB in `models/rover.glb` before building, or set `VITE_DEFAULT_ROVER_URL` to a trusted GLB URL. Otherwise the built-in chassis is shown, and the Rover model button supports local imports.

Deploy the entire generated `dist/` directory using a static HTTP server. Do not open the source index.html directly or run Python's simple HTTP server against the source tree. For a local static production deployment:

```bash
python3 -m http.server 8080 --directory dist --bind 127.0.0.1
```

## Architecture
- `src/components/`: four React workspaces, shared mission header, live telemetry, dialogs and notifications.
- `src/components/ui/primitives.jsx`: shadcn-style Card, Button, Badge, Input, NativeSelect, Slider, Switch, Tabs, Dialog, Table, Toast and ButtonGroup primitives, using Tailwind, CVA and Radix Slot. `components.json` configures shadcn's registry tooling.
- `src/components/SensorWidgets.jsx`: React-rendered instrument cards and 64-zone grid driven by the existing real/simulated telemetry.
- `src/theme.css`: semantic green/white/black design tokens; `src/dashboard.css` adds dashboard-specific refinements.
- `script.js`: existing NEUMA mission engine, high-frequency rendering, telemetry, link and command state. The React shell mounts once before the engine loads; do not re-render the shell or use React StrictMode/Fast Refresh while this imperative engine is active. Native form controls and explicit DOM ids are intentional compatibility boundaries. Reload the browser after development edits.
- Three workers: terrain generation, PLY import, and PLY export.

The legacy HTML was replaced by JSX components, not IFRAME embedding. The original command protocol and physical-reset/rearm constraints remain authoritative. A future full React state migration should first define a typed store and test the command and firmware state machine against real hardware.

## Operational caution
The production build is not motor-safety certification. Use simulation first, then validate live telemetry and physical E-stop/rearm with the rover restrained and wheels off the ground. Do not expose the bridge to an untrusted network.
