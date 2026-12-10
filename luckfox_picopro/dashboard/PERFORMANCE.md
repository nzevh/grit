# Milestone 3 — native terrain performance

## Design and invariants

- Grid: 400×400 observed-cell slots, 5 cm cells, 20×20 cells per chunk,
  up to 400 chunks. A missing observation produces no geometry.
- Measured heights and analytical modes are retained independently of the
  display smoothing and procedural material detail.
- Surface: 5 vertices, 12 indices, 4 triangles per observed cell.
  Cell boundaries have coincident world positions, but vertices are
  deliberately duplicated between cells so class IDs/colors cannot blend.
  Normals are computed within each cell; lighting may differ across class/cell
  boundaries. The fallback retains the earlier SurfaceTool implementation.
- Wire: 8 vertices per cell, 4 edges; voxel: one colored column per observed cell.
- Detail: deterministic class/variant/rotation, one model instance per known
  class cell. The worker packs 12 floats per detail transform and 16 per
  color-enabled voxel transform. No per-instance Godot API calls in native
  upload. See Godot 4.4 RenderingServer multimesh_set_buffer documentation:
  https://docs.godotengine.org/en/4.4/classes/class_renderingserver.html
- The shader samples repeatable, mipmapped 96×96 albedo-detail, normal and
  roughness layers in world coordinates. These materials and model details
  are synthetic. They do not alter exported measurements.

## Thread and queue ownership

1. Main thread ingests validated deltas, marks affected chunks dirty.
2. Dispatch up to 8 chunk keys and a copy-on-write snapshot of the five
   relevant packed grid arrays to a worker thread.
3. C++ numeric code generates mesh arrays and packed instance transforms.
   No scene nodes, resources or GPU calls on the worker.
4. Main thread receives the finished batch; only publish if its rendering
   generation is still current. Upload up to 4 chunks per frame and stop
   after a soft 3.5 ms time budget. A single upload is not interruptible.
5. Swap the new chunk into the scene after constructing it. A measurement
   arriving during a build leaves its key dirty, so an older coherent snapshot
   may display briefly but cannot erase the newer update.
6. Settings changes invalidate/requeue pending and ready keys; reset discards
   the previous generation entirely. Shutdown waits for the worker.

The batch uses full packed-array snapshots, not chunk-local halos. A write
while a snapshot is shared may copy the array. The relevant raw arrays total
about 2.24 MB (3 float32 + 2 byte arrays × 160,000). At maximum density the
indexed surface has 800,000 vertices, 1,920,000 indices and 640,000 triangles,
before decorative geometry. This reduces vertex entries from 12 to 5 per cell,
but GPU memory and draw-call overhead depend on Godot's actual resource
format, class mix, scene and renderer. Only bounded batches are queued.

## Reproducible benchmark

Linux, Godot 4.7.2, headless, OpenGL Compatibility project settings, synthetic
20×20 m map, five equal-width class bands, 160,000 observations.
Three independent process runs per backend after material creation. Timing
starts after map ingestion and ends when the render queue drains. No camera
or actual GPU rendering in headless mode. Results include worker scheduling
and main-thread scene construction. They are not desktop FPS measurements.

| Metric | C++ indexed | GDScript fallback |
|---|---:|---:|
| Scene build run 1 (ms) | 718.527 | 2049.059 |
| Scene build run 2 (ms) | 698.013 | 1703.112 |
| Scene build run 3 (ms) | 705.183 | 2733.759 |
| Median (ms) | 705.183 | 2049.059 |
| Approximate median speedup | 2.90× | baseline |
| Chunk count (all runs) | 400 | 400 |
| Detail instances (all runs) | 160,000 | 160,000 |

The standalone C++ core (GCC C++20, -O2) built the same number of cells in
13.875 ms median (seven runs), min 13.302 ms, max 15.569 ms. This excludes
Godot packing, scene construction, rendering and telemetry ingestion.
The measured headless backend speedup does not imply the same FPS improvement.

## Commands

From the dashboard folder, build/activate the optional native extension
as documented in README.md, then:

```sh
g++ -std=c++20 -O2 -Wall -Wextra -Inative/include native/test_mesh.cpp -o /tmp/neuma-mesh
/tmp/neuma-mesh
godot --headless --path . --script tests/smoke.gd -- --require-native
godot --headless --path . --script tests/mesh_pipeline.gd
godot --headless --path . --script tests/benchmark.gd
godot --headless --path . --script tests/benchmark.gd -- --fallback
```

On a real graphical display, run a six-second camera orbit after warm-up
to obtain mean FPS and p50/p95 wall-clock frame time at 1280×800:

```sh
godot --path . --script tests/benchmark.gd -- --gpu
godot --path . --script tests/benchmark.gd -- --gpu --fallback
```

Record GPU, CPU, operating system, graphics driver, renderer and vsync
settings alongside results. Compare with the original web dashboard on
the same hardware, resolution, camera/load and telemetry replay. The
graphical benchmark script is provided but has not been executed here.

## Validation and limits

Tests cover empty/boundary cells, shared corner heights, smoothing, winding
and normals on a flat surface, valid indices, unknown classes, voxel/wire data,
packed transform layout, in-flight mode change, reset, new session, full-grid
counts, smoke-test telemetry and exports. The C++ backend was compiled and
tested on Linux; Windows native build and real graphical shader/visual
inspection remain unverified. No changes to hardware control safety.
