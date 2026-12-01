---
name: webgpu-capture-analysis
description: >-
  Interpret WebGPU Inspector frame captures — the GPU object graph, the command
  list, render/compute passes, buffers, textures, shaders, validation errors,
  and common performance problems. Use when analyzing captures produced by the
  webgpu-inspector plugin's MCP tools or by saveCaptureData() / DevTools "Save
  Capture" files (.wgpuc binary, or legacy .json).
---

# WebGPU capture analysis

A WebGPU Inspector capture is a record of one or more rendered frames: the
full GPU object graph plus the ordered list of WebGPU API calls. This skill
explains how to read one and what to flag.

## Capture files

Saved captures are `.wgpuc` binary files: an ASCII header line
(`WGPUCAP <version> <jsonByteLength>\n`), then `<jsonByteLength>` bytes of
metadata JSON (the object described under "Capture shape" below, so the front
of the file is readable text), then raw buffer/texture payload bytes located
by the metadata's `payloadTable`. Don't parse one by hand — pass the path to
`load_capture_file` and use the MCP tools. Legacy captures (single-object
`.json`, or NDJSON with base64 payload lines) load the same way.

## Capture shape

- `objects` — map of numeric id to a record: `{ id, type, label, descriptor,
  stacktrace, ... }`. Types: `Adapter`, `Device`, `Buffer`, `Texture`,
  `TextureView`, `Sampler`, `BindGroup`, `BindGroupLayout`, `PipelineLayout`,
  `RenderPipeline`, `ComputePipeline`, `ShaderModule`, `RenderBundle`,
  `CanvasContext` (its descriptor has the canvas `width`/`height` and, for a
  canvas in a document, `cssWidth`/`cssHeight`/`devicePixelRatio`). The
  `Adapter` descriptor has `vendor` and `architecture`.
- `commands` — ordered array of `{ index, method, object, args, result, ... }`.
  `object` is the GPU object the method was called on; `args` are its
  arguments. References to GPU objects appear as `{ "__id": N, "__class": ...,
  "__label": ... }`.
- `frames` — where each captured frame starts: `[{ frame, commandStart,
  commandCount }]`. Absent in older captures, which are read as one frame.
- `validationErrors` — WebGPU validation errors raised during the capture.
- Large buffer/texture payloads live out-of-band (referenced by
  `__payloadId`); the MCP tools strip them, so you see `__base64Omitted`
  markers and byte lengths instead of bytes.

## Workflow

Always start with `get_capture_summary` — it carries object/command counts,
derived stats, and a heuristic `issues` list. Then drill in:

- `get_commands` with a `method` filter, a `passLabel` regex, or an
  `offset`/`limit` window — never fetch the whole list at once for a large capture.
- `get_object` for a pipeline, bind group, or texture descriptor.
- `get_shader` for a ShaderModule's WGSL.
- `get_validation_errors` for correctness problems.

To debug a specific draw (e.g. "this draw read a vertex attribute as 0"):

- `get_draw_state(commandIndex)` resolves the bound pipeline (+ vertex layout),
  bind groups, vertex/index buffers, and draw params for a draw command. Each
  vertex buffer reports a `bufferDataCommandIndex`.
- `decode_vertex_buffer(commandIndex)` — pass a vertex buffer's
  `bufferDataCommandIndex` to decode its first N vertices into per-attribute
  numbers (the layout is taken from the pipeline automatically).
- `diff_draws(cmdA, cmdB)` compares a working vs. a broken draw's resolved state.
- `get_pixel_history(textureId, x, y)` lists every fragment that touched a pixel
  and why it was kept or dropped (depth-failed, stencil-failed, discarded,
  scissored, ...). Use it for "why is this pixel black / wrong / missing".
- `debug_shader(commandIndex, ...)` runs one invocation on the CPU with the
  captured resources: `vertexIndex` for a vertex, `x`/`y` for a fragment,
  `invocation` for compute. Pass `watch: ["name", ...]` for a line-by-line trace
  of variables. Its `missingData` field says when the capture lacks the bound
  buffers' bytes; recapture with `payloads: "all"` then.
- `get_frame_issues` runs the Frame Issues rules and `get_render_graph` shows
  the pass dependencies (results nothing reads, overwritten before read, reads
  of discarded attachments). In a pass's `writes`, `dropped` means the pass
  ended with storeOp "discard", `discards` that the write kept nothing of what
  was there (a clear), and `overwrittenBeforeRead` that a later pass replaced
  the result before anything read it.

A capture can hold several frames. `get_capture_summary` lists them in
`summary.frames` (`frame`, `commandRange`, pass and draw counts, `gpuMs`,
`mainTarget`). By default every tool covers all frames together;
`get_capture_summary`, `analyze_performance`, `get_render_graph`,
`get_frame_issues` and `get_bottlenecks` take `frame` (0 = first) for one.
Command indices are the capture's either way.

To try a shader fix on the live page, `replace_shader(shaderId, code)` swaps the
module's WGSL (it reports validation errors), then check with `screenshot_page`
or a new capture; `restore_shader` undoes it. Capture ids and live ids match.

For very large frames, capture only what you need: `capture_frames` accepts
`passLabel` / `passType` (capture heavy payloads for matching passes only) and
`maxBufferSize` (per-buffer byte cap; truncated buffers are marked). To inspect a
live buffer without a full capture, use `read_buffer`.

Cite `index` (command) and `id` (object) values in findings so the user can
locate them in the WebGPU Inspector DevTools Capture panel.

## Performance analysis

When the goal is performance — the frame is slow, janky, dropping frames, or the
user asks where the time goes / whether it's CPU- or GPU-bound / about fillrate —
take the GPU-timed path **by default, without being asked to enable it**:

1. Capture with per-pass GPU timing:
   `capture_frames({ profilePasses: true, payloads: "none" })`. `profilePasses`
   injects per-pass GPU timestamp queries so each render/compute pass carries a
   measured `durationMs` (and the frame a total GPU time); `payloads: "none"` keeps
   the capture light — profiling needs the command list and object graph, not the
   buffer/texture bytes. **Treat "analyze the performance of a frame" as implying
   `profilePasses: true`.**
2. Call `analyze_performance` (not just `get_capture_summary`). It returns the frame
   budget and a CPU-/GPU-/vsync-bound verdict, passes ranked by GPU time each
   annotated with render-target size/format/MSAA, blend usage, fragment-shader
   complexity, and a likely bottleneck (fillrate/ROP vs fragment-ALU), plus
   heuristic issues and ranked improvement suggestions.
3. For a live page, `get_frame_stats` samples fps / dropped frames / CPU submit time
   / bound verdict over a short window without a capture — use it to confirm the page
   is actually dropping frames or is CPU-bound before drilling in.
4. `get_bottlenecks` gives each pass a verdict from its GPU time, primitives and
   fragment counts (tiny triangles, overdraw, fragments shaded then rejected,
   heavy targets). `get_overdraw(textureId)` shows where the overdraw is.
5. To find the expensive shader code: `get_shader_flame_graph` ranks the frame's
   cost by pass, pipeline, stage and statement (`measureDrawTimes: true` measures
   each draw), and `measure_shader_cost(commandIndex)` measures each statement of
   one draw's shader on the GPU.
6. After a change, recapture and `compare_captures(captureA, captureB)` to show
   what moved.

Before trusting per-pass GPU times, read `timing` (in `get_capture_summary`'s
summary and in the results of `analyze_performance`, `get_render_graph`,
`get_frame_issues` and `get_bottlenecks`). `{ reliable: false, reason }` means
the pass timestamps overlap, sum to more than the frame, or are quantized.
`analyze_performance` and `get_bottlenecks` then rank by modeled workload
(`rankedBy` says which; `workloadPercent` / `workloadShare` replace
`gpuPercent` / `share`): report that, and don't quote per-pass ms as costs.

The GPU-replay tools (`get_bottlenecks`' counts, `get_overdraw`,
`measure_shader_cost`, `measureDrawTimes`) need a browser from `launch_browser`
or `attach_browser`; they replay the capture in a tab of their own.

Notes:
- GPU timing needs the adapter's `timestamp-query` feature; the inspector enables it
  automatically when available and it is a no-op otherwise. Without it,
  `analyze_performance` still ranks passes by fill workload and says GPU time is
  unavailable — re-run once the feature is present for real timings.
- The fillrate-vs-fragment-ALU verdict is a static heuristic (render-target bytes ×
  MSAA × area × blend, plus a WGSL fragment-complexity scan). To *confirm* fillrate,
  reduce the render-target resolution and re-measure: GPU time scaling ~linearly with
  pixel count ⇒ per-pixel (fillrate/fragment) bound; flat ⇒ vertex/geometry/CPU bound.

## Tile-based GPUs

Apple silicon and mobile GPUs (Arm Mali, Qualcomm Adreno, PowerVR) render in
tiles: every render pass loads its attachments into tile memory and stores them
back, and the work of consecutive passes interleaves. Two consequences decide
how to analyze them. Pass boundaries on full-screen targets are the cost to
look for first. And **per-pass timestamps are not trustworthy there** (on
Apple GPUs they overlap), so never rank passes by `durationMs` / `gpuMs` on
such a GPU, even if `timing` happens to read reliable.

`gpu: { vendor, architecture, tileBased }` is in `get_capture_summary`'s
summary and in the results of `get_render_graph`, `get_frame_issues`,
`get_bottlenecks` and `analyze_performance`. `tileBased` is `true`, `false`,
or `null` when the adapter info doesn't say. When it is `true`, `unread-store`,
`msaa-store`, `mergeable-passes`, `reopened-target`, `copy-through-pass` and
the hidden-surface-removal rules are raised one severity level.

Look at these in order:

1. **Bandwidth total** — `get_render_graph`'s `bandwidth`: `loadBytes`,
   `storeBytes`, `copyBytes`, `totalBytes`, `fullScreenEquivalents` (one = one
   load or store of the canvas-sized `reference` target) and
   `fullScreenPasses.count`. `bandwidth.largestPasses` and each pass's
   `loadBytes` / `storeBytes` / `attachments[]` (raw `loadOp` / `storeOp`,
   `format`, size, `sampleCount`, `resolve`) show where it goes. This is a
   model computed from the capture (pixels x bytes per pixel x samples), so it
   is deterministic and valid whatever machine analyzes the capture. Pass
   `frame` for a multi-frame capture.
2. **Passes that should not be separate** — the findings `mergeable-passes`
   (`details[]`: `earlier`, `later`, `bytesSaved`, and `moved`, the passes in
   between that must run before the first or after the second),
   `reopened-target` (`details[]`: `reloadBytes`, `reason`, `reasonText`,
   `blockedBy`; reasons `intervening-pass`, `samples-earlier-attachment`,
   `different-attachments`, `clears-shared-attachment`, `shared-resource`) and
   `copy-through-pass`; then `unread-store`, `msaa-store` and
   `bound-never-written`.
3. **Hidden-surface removal** — `get_bottlenecks`' per-pass
   `hiddenSurfaceRemoval` (`unskippableDraws`, `unskippableDrawShare`,
   `byFeature`, and `unskippableFragmentShare` when fragments were measured)
   and the findings `discard-in-opaque-pass` and `opaque-after-alpha-test`. A
   draw whose fragment shader can `discard` or write `frag_depth` (found in the
   shader's syntax tree from the entry point), or whose pipeline uses
   alpha-to-coverage, is shaded even where hidden.
4. **Resolution** — each pass's `resolutionScale` (target width / canvas
   width) and `summary.frames[].mainTarget` across frames: an app may be
   holding its frame rate by rendering fewer pixels.
5. **Measure on the device** — `get_frame_stats` for `gpuLatencyMs` (last
   submit to `onSubmittedWorkDone`; no timestamp queries, not capped by vsync),
   then `ablate_passes` (optionally `pass: "<label or regex>"`). Per pass it
   reports what a 1x1 scissor (`scissor`) and dropping the draws
   (`skip-draws`) save in `frameIntervalMs` and `gpuLatencyMs`, and a
   `classification`: `fragment-bound`, `geometry-bound`, `mixed`, or
   `bandwidth/fixed` (neither helps: the cost is the pass's loads and stores,
   or the pass is cheap). The frame interval is capped by vsync (`vsyncCapped`),
   which is why GPU latency is reported too; `basis` says which was used. The
   page renders wrong images during the run and is restored afterwards; tell
   the user before running it on a page they are watching. Passes need labels.
6. **After a fix** — `compare_captures` reports the change in `bandwidth`
   (`loadBytes`, `storeBytes`, `totalBytes`, `fullScreenEquivalents`) and per
   pass (`bandwidthBytes`), with no timings needed.

`docs/tile_gpu.md` in the repository is the user-facing version of this, with a
worked example.

## What to look for

**Correctness**
- Any `validationErrors` — always report these first; they are real bugs.
- A canvas texture used after its frame expired, or destroyed objects still
  referenced (the inspector reports these as validation errors).

**Per-frame cost / hitching**
- `createRenderPipeline` / `createComputePipeline` inside the captured frame —
  pipeline creation is expensive; move it to load time.
- `createShaderModule` inside the frame — same idea.
- Large or numerous `writeBuffer` / `writeTexture` calls every frame — consider
  persistent buffers, mapped writes, or uploading less.

**CPU submission overhead**
- High `setPipeline` / `setBindGroup` / `setVertexBuffer` counts relative to
  draw calls — sort draws by pipeline and bind group to cut state changes.
- Redundant consecutive `setPipeline` / `setBindGroup` (the summary flags
  these) — the bind is a no-op and can be skipped.
- Many small draw calls with the same pipeline — candidates for instancing,
  batching, or render bundles.

**Pass structure**
- Excess `beginRenderPass` calls — each pass has fixed cost; merge where the
  attachments allow (`mergeable-passes` finds them, `reopened-target` says why
  a pair can't merge).
- `loadOp: "load"` where `"clear"` would do (forces an attachment read), or
  `storeOp: "store"` on attachments whose result is never used.
- Depth/stencil attachment configuration vs. what the draws need.

**Shaders** (via `get_shader`)
- Work in the fragment stage that could move to the vertex stage.
- Dynamically uniform branching, heavy loops, or texture sampling in loops.
- Bind group layout mismatches across entry points.

## Reporting

Give a prioritized list. For each finding: severity (error > warning > info),
a one-line description, why it matters for this capture, and a concrete fix.
Reference command indices and object ids. Distinguish confirmed bugs
(validation errors) from heuristics (a flagged pattern that may be intentional)
— say which is which rather than overstating.
