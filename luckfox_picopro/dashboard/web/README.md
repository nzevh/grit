# NEUMA Mission Control · React dashboard

The dashboard uses **Vite, React 19, Tailwind CSS 4, Lucide React and official shadcn New York v4 registry components with local mission adapters**. Three.js and the PLY parser are installed as npm dependencies and all three workers are bundled locally.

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

- **React ownership:** MissionProvider creates and disposes the mission engine, owns its subscription store, and supplies it via context. All dashboard readings, active controls, selected tabs, dialogs, notification state, sensor cards and zone selection are declarative React components.
- **Synchronous command authority:** script.js exports createMissionEngine(store). Private safety, authenticated bridge state, 20 Hz simulation/drive calculations, geometry, telemetry buffers and timers are not dependent on React renders. Commands execute synchronously through registered handlers and publish immutable presentation snapshots. React does not authorize motor movement.
- **Canvas boundaries:** React supplies registered refs for Three.js and the existing 2D chart canvases. The numerical renderer writes pixels, not React-managed DOM. No document.querySelector, innerHTML, textContent, classList, or native button event attachment remains in the mission engine.
- **UI system:** src/components/ui contains the vendored official shadcn New York v4 TSX registry sources and local JSX adapters. See the registry provenance and MIT license there. The theme is neutral charcoal/white with green for active information and red for stop/warnings.
- **Workers:** terrain generation, PLY import, and PLY export remain separate bundled workers. Explicit engine cleanup stops, closes the socket, cancels timers/animation, disconnects resize observer, terminates workers, and disposes the renderer.
- Vite hot refresh remains disabled to avoid replacing an active mission during development. Reload the browser after development edits.

The original versioned protocol and firmware's physical-reset/rearm requirements remain authoritative. The UI is not a substitute for the physical E-stop.

## Operational caution
The production build is not motor-safety certification. Use simulation first, then validate live telemetry and physical E-stop/rearm with the rover restrained and wheels off the ground. Do not expose the bridge to an untrusted network.
