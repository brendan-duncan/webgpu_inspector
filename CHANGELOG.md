# Changelog

## Unreleased

* Added a bandwidth model of the frame: the bytes each render pass loads and stores (pixels x bytes per pixel of the format x samples, color and depth-stencil apart, plus resolves) and the bytes texture copies move, with frame totals in bytes and in full-screen equivalents of the canvas, and a count of full-screen passes. The Render Graph report shows it, and the plugin's get_render_graph returns it per pass and per frame; compare_captures reports its change.
* The render graph's mergeable-passes rule now also finds passes whose attachments are a subset of the other's, and looks past passes in between that can be moved out of the way. It names the passes that would have to move and the bytes saved.
* Added the render graph rules reopened-target (an attachment reloaded by a later pass that can't be merged with the pass that stored it, with the reason) and copy-through-pass (a single full-target draw that copies one target into a new one of the same size and format).
* Added a hidden-surface-removal report to GPU Bottlenecks and Frame Issues: the share of a pass's draws that can discard, write frag_depth or use alpha-to-coverage, with the rules opaque-after-alpha-test, discard-in-opaque-pass and bound-never-written. Discard and frag_depth are now found in the shader's syntax tree from the entry point rather than by searching its text.
* Captures now identify tile-based GPUs (Apple, Arm Mali, Qualcomm Adreno, PowerVR) from the adapter. On one, the findings that cost render-target bandwidth or defeat hidden-surface removal are raised one severity level.
* Per-pass GPU timestamps are checked before they are used to rank passes. When pass time spans overlap, sum to more than the frame, or are quantized, GPU Bottlenecks and the plugin's analyze_performance say so and rank by modeled workload instead.
* Captures record the canvas's CSS size and the device pixel ratio, and where each captured frame starts. The plugin's analysis tools take a frame parameter to analyze one frame of a multi-frame capture, list the frames with their main render-target resolution, and report each pass's resolution against the canvas.
* Added ablate_passes to the Claude Code plugin: it measures what a render pass costs on the device, without timestamp queries, by scissoring it or dropping its draws on the live page, and classifies it as fragment-bound, geometry-bound or bandwidth/fixed. get_frame_stats now also reports GPU latency, measured from the frame's last submit to onSubmittedWorkDone.
* Added a guide, [Diagnosing a Tile-Based GPU](docs/tile_gpu.md).
* Fixed GPU Bottlenecks reading a multisampled pass's sample count, format and size from its resolve target, so the MSAA part of "Heavy render targets" never applied. The command summary shows a multisampled attachment's own format and sample count too.
* Fixed the plugin's get_render_graph reporting an attachment ended with storeOp "discard" as overwrittenBeforeRead. It is now reported as dropped, and overwrittenBeforeRead marks a result a later pass replaced unread.
* Fixed the plugin's analyze_performance leaving the depth-stencil attachment out of a pass's bytes per pixel, and listing passes in recorded order rather than the order the GPU runs them.
* Fixed captures loaded from a file losing the order command buffers were submitted in, so the render graph showed their passes in recorded order.
* Fixed the status display's frame-time graph being stretched over the whole page on pages whose styles size every canvas, such as Unity's web player. The status display is no longer affected by the page's styles.

## v1.9.0

* Fixed captured GPU pass timings being shifted or missing, including captures with several queue submits.
* Fixed saving a capture before its GPU timestamp readbacks finish, leaving passes untimed on a busy GPU.
* Fixed passes with their own timestampWrites missing GPU timings in a capture. The page's timestamp writes are preserved.
* Fixed the Inspect panel's Object Stacktraces setting slowing pages down far more than it should: it captured a stacktrace on every WebGPU call, including every setBindGroup and draw, instead of only where objects are created. On a page issuing a few thousand of those per frame it halved the frame rate. Per-command stacktraces are now only captured for a frame capture that asks for them.
* setBindGroup no longer walks every entry of the bind group's descriptor on each call to find expired canvas texture views; which entries are canvas views is decided once when the bind group is created.
* Fixed pages that create textures with TRANSIENT_ATTACHMENT usage failing validation when the inspector is active. Those textures are no longer given extra usages and are skipped when capturing texture contents (#47).
* Fixed a pass with an unwritten or invalid GPU timestamp (seen in Firefox on macOS) showing a huge negative duration and breaking the Pass Timings total. Such passes are now left untimed and show "Duration: n/a".
* Fixed the shader debugger reading the wrong data for bound storage and uniform buffers in a capture loaded from a file. Buffer reads returned garbage and arrayLength() returned the wrong count (#49).
* Fixed the inspector not working on pages loaded from a blob: URL, such as blob:https://example.com/... The extension's scripts now run in blob:, data: and about: documents created by an http(s) or file page.
* Fixed nested Web Workers (a worker that creates its own workers) failing to start when Inspect Workers is on, and relative worker URLs with a query or hash resolving incorrectly.
* Fixed inspector messages reaching the page's worker.onmessage handler and the worker's own self.onmessage handler.
* Fixed inspected workers created from a blob: URL failing to load when the page revokes the URL right after creating the worker, as bundlers' inline workers do.
* Fixed objects from the page and its workers colliding because they shared ids. The Inspect panel now shows which worker created an object.
* Fixed frame capture never completing in workers or pages that render from setTimeout or on messages instead of requestAnimationFrame.
* Fixed self.location in inspected workers reporting a blob: URL instead of the worker's script URL.
* Workers on pages whose Content Security Policy blocks blob: workers now run uninspected with a console warning, instead of failing.
* A worker's objects are removed from the Inspect panel when the worker is terminated or closes itself.
* Workers now share one copy of the inspector source instead of each getting its own, and the Object Stacktraces setting now applies inside workers.
* Draws, copies, pass state changes and queue writes now go straight to WebGPU when no capture is recording, cutting the inspector's per-call overhead.
* The canvas texture is no longer re-reported to the panel every frame, and frame-time updates are batched with other notifications.
* The page stops building inspector messages while the DevTools panel is closed.
* Fixed rejected mapAsync, requestDevice and create*PipelineAsync calls hanging forever instead of rejecting. A failed async pipeline is now reported as an error and removed from the pending list.
* Worker frame times no longer mix into the main thread's frame rate.
* The Inspect panel applies object list and frame-stat updates once per animation frame, and skips that work while hidden.
* Fixed setBindGroup(index, null) throwing during a capture.
* Frame captures send much less data: a buffer range bound by many draws in a pass is captured and saved once, and each pass's buffers arrive as one message instead of one per binding.
* Fixed render pass thumbnails, attachment views, pixel values and saved captures showing a render target's final contents for every pass. Each pass now keeps its own contents, including depth.
* A sampled texture is no longer read back again when an earlier pass already captured the same contents.
* Added a Lazy Load Sampled Textures capture setting, on by default. Textures the frame only samples are loaded when first viewed instead of during the capture.
* Large frame captures open much faster: a pass's or debug group's commands are built when it is expanded, and big passes start collapsed in large frames.
* Captures from workers transfer raw bytes to the page instead of base64-encoding them in the worker, and large readbacks are sent across several tasks so the page doesn't stall.
* Fixed buffer data that arrived before its commands being attached to the wrong command, or building up across captures.
* Fixed saving a capture hanging for 30 seconds after a failed readback.
* Fixed the Record panel replaying Float32Array and other non-byte data with the wrong size, and empty data slots being allocated with the wrong size.

## v1.8.0

* Added a Render Graph view to Capture. It shows the frame's passes in GPU execution order and the textures and buffers that connect them as a resource lifetime chart. It also shows the critical path and suggestions based on dependencies, such as unread stores, results overwritten before they are read, reads of discarded attachments, MSAA stores and mergeable passes.
* Added a Frame Issues report to Capture. It checks the frame for performance and correctness problems, such as pipelines created mid-frame, per-frame resource and bind group creation, fragmented writeBuffer calls, redundant state, tiny draws, small dispatches, empty passes and loads of fresh canvas textures, and includes the Render Graph suggestions. Flagged commands are marked in the command list.
* Added draw stepping and per-draw overlays to the capture texture viewer (the Pixel History tab). Step through the draws that render to a texture, and overlay Highlight Draw, Wireframe, Depth Test and Stencil Test pass/fail, Backface Cull or Viewport / Scissor for the selected draw. The overlays are computed by GPU replay, and the depth and stencil tests replay the earlier draws first.
* Added a Mesh View for draw commands. It shows every vertex the draw fetches in a table, next to a 3D preview of the input geometry (solid, wireframe or points, colored by any attribute) with an orbit camera and vertex picking.
* Added VS Out to the Mesh View. It runs the draw's vertex shader by GPU replay (as a generated compute shader) and shows its outputs, a preview of the positions in normalized device coordinates inside the view volume, and counts of vertices that are off-screen, behind the eye or NaN, and of triangles with zero area.
* Added Compile & Replay to the shader editor. It replays a captured frame that uses the shader, once as captured and once with the edited shader, without changing the page, and opens a Shader Edit tab. For each render target the edit changes, the tab shows the target before and after the edit, with the changed texels highlighted.
* Added Timing Capture to the Capture panel. It records every frame's timing until stopped and shows a frame-time chart with range selection, percentiles and dropped frames, plus the hitches with their likely causes (synchronous pipeline compiles, shader and resource creation, long rAF callbacks, or time spent outside the frame). Capture on hitch captures the frame after the first hitch.
* Added Pause, Resume and Step to the Capture panel. They pause the page's requestAnimationFrame loop and step it one frame at a time, with rAF timestamps that advance one refresh per step. A Capture while paused steps through the captured frames.
* Fixed the Inspect panel's object list cutting off its last entries: it now fills the panel instead of using a fixed height.
* Texture viewers highlight special values: NaN and infinity by default, and optionally values below 0 or above 1. They also have a per-channel histogram with counts of special values. The capture texture viewer can copy its image as a PNG.
* The shader debugger has Inputs and Outputs panes for vertex and fragment shaders. Outputs shows what the debugger computes next to what the GPU produces for the same invocation (by GPU replay), and marks where they disagree.
* The status display on the inspected page is now a frame-health HUD: fps, average and min-max frame time, dropped frames, the paused state and a sparkline of recent frame times.
* Reports can be exported as standalone HTML snapshots: right-click a report tab (Frame Issues, Render Graph, GPU Bottlenecks, Shader Flame Graph, Shader Analysis, Timing, Shader Edit, Mesh View) and choose Export to HTML, or use Frame Stats' Export to HTML button.
* Added an After Delay capture mode: Capture counts down the given number of seconds, then captures, so the page can be set up first. Press Capture again to cancel.
* Added an Allocations tab to the Inspect panel for finding leaks. It groups live GPU objects by the code that created them, with counts and memory, has a baseline to show only objects created since a mark, and lists buffers, textures and devices garbage collected without destroy() by where they were created.
* The Inspect panel's GPU Objects plot can also plot GPU Memory, Texture Memory and Buffer Memory over time.
* Fixed the Inspect panel's frame-time and GPU object plots going blank after switching to another panel (for example after a capture) and back.
* Fixed 32-bit float textures (r32float, rgba32float, ...) displaying black in the texture viewers.
* The Capture bar's settings (Max Buffer Size, Max Texture Size, Stacktraces, Profile Passes, Capture on hitch) moved to the ☰ menu under Capture Settings, which leaves the bar with Capture, capture mode and frames, Pause and Step, and Timing Capture. Help buttons are now icons.
* Hovering an object in the Inspect panel's list shows its details, such as a texture's format, size, mip levels, samples, usage and memory, or a buffer's size and usage, plus where it was created.
* The Claude Code plugin has new MCP tools that run the Capture panel's analyses: get_render_graph, get_frame_issues, get_bottlenecks, get_overdraw, get_pixel_history, get_shader_flame_graph, measure_shader_cost, debug_shader and compare_captures. The GPU replays run in a tab of the browser the plugin controls. replace_shader and restore_shader edit a live page's shaders.
* Added a GPU Bottlenecks report to Capture. For each pass it shows GPU time and share, primitives, rasterized and depth-surviving fragments (counted by GPU replay), overdraw, pixels per primitive and rejection rate, with a verdict, plus a ranked list of findings such as tiny triangles, high overdraw, fragments shaded then rejected, and heavy render targets.
* The capture's report buttons (Frame Stats, Frame Issues, Render Graph, Shader Flame Graph, Analyze Shaders) are now in a Reports menu, with a badge showing the frame's issue count.

## v1.7.0

* Inspection optimizations to reduce overhead of inspecting a page.
* Various Inspector panel UI updates.

## v1.6.1

* Fix issue with pipelines inccorectly being flagged as invalid.

## v1.6.0

### Inspector Panel

* **CPU / GPU time.** Estimate how much of the frame time is spent in the CPU vs the GPU. The Frame
  Time meter overlays frame-interval, CPU-submit and (last-captured) GPU lines on a shared scale with
  a dashed refresh-rate line, and a live CPU-/GPU-/vsync-bound badge sits next to the frame time.
* **Skip frame detection.** Identify and count skip frames, indicating how often the frame render is
  stalling. Dropped frames are counted across the page and its workers, and the refresh interval is
  estimated robustly (percentile over a sliding window) so a single fast frame can't inflate the count.

### Capture Panel

* **CPU / GPU bound detection.** Use frame timings to estimate if the captured frame is CPU or GPU
  bound. A **Frame Bound** card shows the verdict with CPU/GPU-vs-budget bars, and the pass timeline
  draws a frame-budget marker so you can see how much of the budget the GPU work fills.

### Claude Code Plugin (MCP)

* **`analyze_performance` tool.** One-call performance diagnosis of a capture: frame budget and a
  CPU-/GPU-/vsync-bound verdict, render passes ranked by GPU time and each annotated with
  render-target size/format/MSAA, blend usage, fragment-shader complexity, and a likely bottleneck
  (fillrate/ROP vs fragment-ALU), plus heuristic issues and ranked improvement suggestions.
* **`get_frame_stats` tool.** Sample a live page's frame health over a short window without a
  capture — fps, average/worst frame time, dropped frames, CPU submit time, refresh interval, and a
  bound verdict.
* **Frame budget in captures.** Captures now carry live frame-health context (CPU submit / interval /
  refresh / dropped), so `get_capture_summary` reports a `frameBudget` with a bound verdict and flags
  a dominant GPU pass as a fillrate or fragment-ALU hotspot.

## v1.5.0

### Capture Panel

* **Pixel history.** Render-pass attachments now have a **Pixel History** button (on the
  beginRenderPass / draw / end command info) that opens the attachment in a capture-side texture
  viewer: zoom, hover for pixel values, and click any pixel to trace every draw in the frame that
  touched it. Each event reports what happened to the fragment — the value it wrote (with shader output and
  blend result), or why it didn't contribute (failed depth/stencil test, backface culled, scissored,
  depth clipped, discarded, or write-masked). Passes that load their attachments chain the replay
  through the earlier passes in the frame that wrote them (including depth pre-passes), so depth
  tests and blending see the right prior state. Every fragment event can jump to its draw command or
  open the fragment shader debugger pre-seeded with that pixel, instance, and primitive. The replay
  runs the frame's vertex/fragment shaders on the CPU WGSL interpreter and simulates the rasterizer
  at the one pixel; indirect draws and render bundles are reported but not simulated, and MSAA is
  simulated at pixel centers.

* **Overdraw view.** The pixel-history texture viewer has an **Overdraw** checkbox that overlays a
  heatmap of how many fragments the frame rasterized at each pixel (green 1× through red to white
  8×+), with the exact count in the hover tooltip. Counts are taken after culling, viewport, scissor,
  and depth clipping but before the depth/stencil tests and the fragment shader — the pixel's
  fragment-shading cost. Counts come from GPU replay: the frame's draws are re-executed on the
  DevTools panel's own GPU device (pipelines, buffers, and bind groups re-created from the capture's
  descriptors and captured bytes) with each draw's original vertex stage and a stub fragment shader
  that additively counts fragments — fast on heavy frames, and indirect draws are counted since
  their argument buffers are captured. Draws that can't be re-created (render bundles, uncaptured
  resources, buffers truncated by Max Buffer Size) are reported. Falls back to a CPU software
  rasterizer driven by the WGSL interpreter when GPU replay isn't possible. The replay layer
  (capture_replay.js) is the seed for broader capture replay features.

* **GPU-accelerated pixel history.** Before the CPU simulation runs, the frame's draws are
  GPU-replayed with a 1×1 scissor at the picked pixel and an occlusion query per draw (reusing the
  overdraw replay layer, with culling disabled), so the WGSL interpreter only simulates the draws
  that actually rasterize fragments at that pixel — heavy frames drop from minutes to seconds.
  Draws the replay can't answer for are conservatively simulated. Backface/frontface-culled
  fragments are no longer listed in the history (the summary shows their count) unless they are the
  only fragments at the pixel, where they appear collapsed to explain why nothing rendered.

* **Near-plane clipping in the CPU replay.** The pixel-history / fragment-debugger / CPU-overdraw
  software rasterizer now clips triangles crossing the w=0 plane (interpolating varyings in clip
  space, as the GPU's clipper does) instead of skipping them — previously a large ground plane
  extending behind the camera was silently missing from pixel history, which also corrupted
  downstream blending. Pixel history also collapses consecutive culled/degenerate fragments from a
  draw into one summary row, since every pixel of a closed mesh sees its backfaces.

* **Vertex shader debugging.** You can now debug vertex shaders from a frame capture. Select a draw
command, select the vertex shader from the command information, and press the Debug button. This works
much the same way as the compute shader debugger, but instead of selecting a workgroup id to debug, you
can select the vertex index to debug.

* **Fragment shader debugging.** You can now debug fragment shaders from a frame capture. When debugging a fragment shader, you can select the pixel coordinate to debug. You can also access the fragment shader debugger from the Pixel history panel for a renderpass output, by selecting a specific pixel to debug.

### Shader Debugger

* **Variables panel overhaul.** Module scope is now split into **Globals**, **Constants** (dimmed,
  collapsed), and **Resources** — textures show their format and dimensions and samplers their
  filter/address modes instead of `<texture_2d<f32>>`. Floats display at ~5 significant digits with
  full precision on hover; structs get an inline member preview; matrices display and expand as
  column vectors (previously just `[...]`); color-like vec3/vec4 values get a swatch; and the entry
  point's inputs auto-expand. Right-clicking a row offers **Copy Name** (full path), **Copy Value**
  (full precision), and **Pin to Watch** — pinned paths live in a Watch group at the top and survive
  session restarts. The name filter also matches struct member names, expanding the tree to the
  matches. Hovering `material.alphaCutoff` in the editor now shows that member's value instead of
  the whole struct.

## v1.4.3

### Shader Analysis

* **Static shader performance analysis.** WGSL shaders are now run through `wgsl_reflect`'s static
  performance analyzer, which flags well-known GPU cost patterns (expensive builtins, division/modulo,
  loop-invariant work, barriers, and atomics inside loops) with a severity, confidence, and the
  source line. Findings appear as an inline "Performance Analysis" section in three places: the Shader
  Module inspector (line numbers link to the editor), the per-command shader info in a frame capture
  (collapsed by default), and a frame-wide "Analyze Shaders" report (a button in the command-list
  filter bar) covering every shader used in the frame. Each findings list has a Low/Med/High severity
  filter, and the frame-wide report labels each shader (using its WebGPU label when set) with how many
  draw calls / dispatches used it in the frame.

### Record Panel

* **The recorder fully detaches when a recording finishes.** Once the recording data has been
  generated, streamed to the inspector, and downloaded, the recorder restores the native WebGPU
  prototype methods and the globals it patched (`requestAnimationFrame`, `document.createElement`,
  per-canvas `getContext`), so it imposes no further per-call overhead on the page. The page overlay
  is removed entirely instead of leaving a red "idle" dot, and while the recording data is being
  generated the overlay shows a spinning busy indicator labelled "Generating recording data…". In
  continuous/multi-frame stateful mode the recorder stays attached between captures as before.

* **Binary recordings no longer drop bind groups (and other objects).** A texture view used only by
  a bind group was left in the recorder's "unused views" set, so removing unused resources stripped
  the `createView`/`createBindGroup` commands from the `.wgpu` binary export — leaving `setBindGroup`
  pointing at an object that was never created ("missing object" errors on playback). The HTML export
  was unaffected because it strips by each command's own object rather than its arguments. Views used
  by bind groups are now marked used, and a creation command whose result is still used is never
  stripped on an argument reference, so the binary and HTML exports stay in sync.

## v1.4.2

### Record Panel

* **HTML export is JavaScript again.** Saving a recording as HTML now emits every command as plain
  JavaScript (matching webgpu_recorder's generated pages), carrying only the raw buffer/texture bytes
  as base64 data blobs — instead of embedding the whole recording as one binary blob replayed by an
  inlined interpreter. The result is a readable, self-contained page; the `.wgpu` binary export is
  unchanged. Disabled commands and any data they alone referenced are still dropped on save.

### Claude Code plugin / live capture

* **New `read_texture` tool.** Reads a region of a live GPU texture / render target (G-buffer
  attachment, depth, canvas) on a connected page without taking a full capture, mirroring
  `read_buffer`. The inspector copies the requested mip level / array layer region to a `MAP_READ`
  buffer via `copyTextureToBuffer` (256-byte row alignment, region capped at 1024×1024 to keep the
  readback light) and returns the raw bytes plus the layout needed to decode them. All textures are
  given `COPY_SRC` while a capture is armed, so render targets are readable; a render-pass attachment
  is a `TextureView`, so resolve its texture via `get_object` on the view first. Depth/stencil
  aspects are selected automatically; compressed/unknown formats are rejected.
* **Decoded, model-friendly results.** Rather than echoing raw pixels, the tool decodes the payload
  per its format (8-bit unorm, 16-bit float, 32-bit float, with BGRA swizzle handled) and returns
  per-channel min/max/mean over a sampled subset, the fraction of "hole" texels (RGB all ~0 — e.g. a
  G-buffer's clear value showing through where nothing rasterised), and a small ASCII luminance view
  so the model can see the spatial pattern.
* **A busy bridge port no longer disables live capture.** Each Claude session spawns its own bridge,
  and they all want the default port 9690. Previously the first session won and every other session's
  live capture was silently disabled. On `EADDRINUSE` the bridge now falls back to an OS-assigned free
  port (`listen(0)`), tearing down the failed attempt first so nothing leaks. The actually-bound port
  is recorded and read back by the server, so the pages it instruments connect to *this* session's
  bridge instead of another's. A non-`EADDRINUSE` error (or a failure even on the OS-assigned port) is
  still non-fatal — file-based tools keep working.

## v1.4.1

### Claude Code plugin / live capture

* **A busy bridge port no longer crashes the server.** A stale, duplicate, or otherwise lingering
  process holding port 9690 used to take down the whole MCP server on startup: the `ws` library
  re-emits the HTTP server's `EADDRINUSE` on the `WebSocketServer`, which had no `error` handler, so
  the "port busy is non-fatal" path was silently defeated and the process threw on an unhandled
  `error` event. The bridge now handles that event, so a busy port only disables live capture —
  file-based MCP tools keep working.
* **Clean shutdown releases the port.** The shutdown handler now closes the bridge (WebSocket + HTTP
  servers, including lingering keep-alive sockets) before exiting, instead of leaking the port. This
  is what was stranding an orphaned process that squatted on 9690 and broke the next launch's bind.
  Shutdown is now idempotent, and closing stdin (how the plugin host stops the child on Windows) also
  triggers it.

## v1.4.0

### Inspector

* Added canvas context configuration data to the inspectable objects.

### Claude Code plugin / live capture

* **Captures no longer fail on size.** Large frames used to throw `Invalid string length` (V8's
  ~512MB string cap) and persist nothing. Captures are now streamed as NDJSON — small metadata plus
  out-of-band payload byte blobs — so no single huge string is ever built on the page, in the bridge,
  or on disk. Capture files are loadable in DevTools and via `load_capture_file`; older
  single-object `.json` captures still load.
* **The buffer size cap applies to every buffer.** `maxBufferSize` (default 64KB) now truncates
  vertex/index/storage/uniform/indirect buffer payloads consistently — previously only bind-group
  buffers were capped, so mesh-heavy frames still overflowed. Truncated payloads record their true
  length. The live bridge now honors `maxBufferSize` (it was previously ignored).
* **Texture size cap.** Captured textures larger than `maxTextureSize` (default 16MB) are skipped
  (descriptor still recorded) on the programmatic/bridge capture path, so a frame with full-res
  render targets stays light. DevTools-panel captures keep full-resolution textures by default for
  the texture viewer. Set `-1` to capture all texture data.
* **DevTools "Save Capture" no longer crashes on large frames.** A texture-heavy capture (hundreds
  of MB) used to crash the panel renderer while building the download. Save now streams NDJSON
  straight to disk via the File System Access API when available, and otherwise falls back to a
  memory-budgeted download (oversized payloads omitted, and reported) so the panel can't run out of
  memory.
* The bridge's single-upload limit was raised (default 2GB, configurable via
  `WEBGPU_INSPECTOR_MAX_UPLOAD_MB`) so texture-heavy captures aren't rejected; the capture is
  streamed to disk as it's received.
* **Scoped capture.** `capture_frames` gains `passLabel` (regex) and `passType` (`render`/`compute`)
  to capture heavy payloads only for matching passes, shrinking captures of large frames. `get_commands`
  gains a matching `passLabel` read-time filter.
* **New debugging tools:**
  * `get_draw_state` — resolves the full pipeline / bind groups / vertex+index bindings / draw params
    for a draw command, with the vertex layout and the command that captured each vertex buffer.
  * `decode_vertex_buffer` — decodes a captured vertex buffer's first N vertices into per-attribute
    numbers (all `GPUVertexFormat`s), so you can read e.g. `@location(2) (uv) = (0, 0)` directly.
  * `diff_draws` — structural diff of two draws' resolved state.
  * `read_buffer` — reads a live GPU buffer's current contents without taking a full capture.
* **MCP result hygiene.** Tool results are size-clamped (long strings/arrays truncated with a marker),
  `get_shader` truncates very large WGSL, and `get_capture_summary` can omit heavier fields.

## v1.3.0

### Record Panel

* **Save / Load menu**: a hamburger menu next to **Record** with **Save Binary** (`.wgpu`), **Save HTML** (a self-contained playback page), and **Load Binary**. A recording loaded in the panel — captured live or opened from a `.wgpu` — can be re-saved to either format, using a native "Save As" dialog where supported.
* **Edit recordings before saving**:
  * **Disable / enable commands**: a per-command checkbox (revealed on hover), plus a checkbox on each render/compute pass group header that toggles the whole pass. Disabled commands are dimmed, skipped in the preview, and dropped from the saved recording.
  * **Multi-select**: click, `Ctrl`/`Cmd`-click, and `Shift`-click to select commands (ranges may span frames), then right-click for bulk **Disable** / **Enable**.
  * **Hide Disabled** toggle to collapse disabled commands out of the list.
  * **Edit arguments**: each command argument is editable in the details pane — scalars inline, objects/arrays as JSON.
  * **Undo / Redo / Revert** with a **● Modified** indicator.
* **Implicit disabling**: disabling a command also disables what depends on it — every use of a disabled resource (cascading), both halves of a begin/end pass/debug-group/error-scope, and the draws that rely on disabled draw state. Conversely, a resource, draw-state command, or `createBuffer`/`writeBuffer`/`createTexture` left unused by any enabled command is disabled too. Foundational commands (`requestAdapter`, `requestDevice`, `getQueue`, `configure`) can't be disabled.
* **Compact saves**: disabled commands, and any buffer/texture data no longer referenced by an enabled command, are removed from the saved recording.
* The default record format is now **Binary** (`.wgpu`).
* Pass collapsible group headers now include the pass label when one is set.
* **Help** button linking to the Record documentation.
* The default preview mode is now **Full Frame**, and the Frame selector no longer stretches across the toolbar.
* Fixed an extra empty frame appearing for single-frame captures, and added a clear message when a captured frame contains no WebGPU commands.
* Fixed a crash (`Cannot read properties of null`) when capturing frames in **On Demand** / Continuous mode.

## v1.2.0

### Capture Panel

* **Profiling (Profile Passes)**: injects timestamp queries around render and compute passes. The data is presented in the frame capture as a timeline, to help identify what percentage of the frame the different passes are taking.

### Record Panel

* **Recording modes**: choose what to capture from the Mode dropdown — **Single Frame** (a specific frame by index), **Frame Range** (a contiguous range), **Multi-Frame** (an explicit list like `5,10`), or **On Demand** (run the page and capture frames with a **Capture Frame** button, with a **Continuous** option to keep capturing in the same session).
* **Output format**: record as a self-contained **HTML** file, a compact **Binary** (`.wgpu`) file with no base64 inflation, or **Both**.
* **Load Binary**: load a saved `.wgpu` binary recording back into the panel for playback.
* **Recording view**: redesigned into a three-column layout — preview canvas, command list (grouped by render/compute pass with pass labels and debug groups, plus a filter), and a command-details pane (method, arguments, result), reusing the Capture panel's command display. The preview can show either the selected command or the full frame, with a Frame selector for multi-frame recordings.
* Fixed command-selection and full-frame previews not rendering, and large recordings failing to stream to the panel.

### Inspect Panel

* Fixed the texture viewer's texel info tooltip adding extra page scrollbars near the window edges; it now stays within the viewport, repositioning when it would run off the bottom or right edge.

## v1.1.2

### Bug Fix

* Fix WebWorkers using modules erroring when trying to inspect them, saying 'fetch' had an invalid URL. Module WebWorkers should be inspectable now.

## v1.1.1

### Inspector Panel

* Add "Inspect Workers" option for Start inspection. When not checked, WebGPU Inspector will not try to inject into web workers. This can sometimes cause issues due to how this process happens. When checked, WebGPU Inspector will try to connect to web workers.

* WebGPU running from a web worker, inside of an iframe, is able to be inspected more reliably now.

### Manual Inspection

* Adding webgpu_inspector.js directly to a page will no longer try to inject itself into web workers, resolving issues where the worker injection mechanism caused other problems.

## v1.1.0

### Manual Inspection

* Added API to enable webgpu_inspector.js to be added to a html, with an API to start capture frames and save capture data from Javascript.

### Inspector Panel

* Filter displayed objects, making it easier to find objects of interest.

### Capture Panel

* Save and Load captures
* Open capture in new tab (right click on capture tab)
* Open capture in new window  (right click on capture tab)
* Misc fixes for compute shader debugging.

### Shader Debugger

* Variables panel: filter variables by name, and values that changed since the last step are highlighted.
* Callstack panel: shows each call frame with its current line, highlights the active frame, and clicking a frame jumps the editor to that line.
* Added a Detect Races button that runs the wgsl_reflect data-race detector, reporting data races and barrier issues caused by missing workgroup/storage barriers.

## v1.0.2 - April 04, 2026

* Optimize performance issues with the frame and object count plot widget.
* Fix error when inspecting a page that destructs the canvas texture.

## v1.0.1 - March 01, 2026

* Version updated to 1.0 to improve the version naming scheme.
* Refreshed styling for a cleaner look.
* Index Buffers view is now paginated to improve performance of viewing them.
* Fix null errors with texture views
* Version label is clickable and takes you to the github.

## v0.19.0 - January 19, 2026

* Fix requestAnimationFrame inspection breaking threejs pages.
* Shader Edtior: Compile button will stay visible when scrolling large shaders.
* Texture Viewer: Fix display of 1 channel textures.
* Texture Viewer: Fix display of u32 and i32 textures.
* Texture Viewer: Add Auto Range option, to normalize auto texture values for display.
* Texture Viewer: Display texture min and max values
* Texture Viewer: Left-click on texture will display pixel value on the texture info bar.

## v0.18.0 - December 28, 2025

* Improve connection from page to devtools panel.
* Fix capturing frames from multithreaded Wasm and iframes.

## v0.17.0 - December 17, 2025

* Zoomable texture views.
* Stacktrace lines link to source files.
* Fix text color for light color mode.
* Validation error text is now selectable.
* Improvements to capturing specific frames.

## v0.16.0

* Fix shader recompile on Firefox.
* Add back/forward inspection history navigation.

## v0.15.0

* Various fixes from wgsl_reflect for shader reflection and debugging.
* Fix issues with sites that have Workers.

## v0.14.0

* Fix shader debugger for shaders that have multiple entry points with differing sets of bindings. [33](https://github.com/brendan-duncan/webgpu_inspector/issues/33)
* UI improvements for frame captures:
  [29](https://github.com/brendan-duncan/webgpu_inspector/issues/29)
  [31](https://github.com/brendan-duncan/webgpu_inspector/issues/31)
* Fix setBindGroup being displayed multiple times in capture. [30](https://github.com/brendan-duncan/webgpu_inspector/issues/30)    
* Inspector shows all info from Adapter.

## v0.13.0

* Fix frame capture for content running in a worker thread.

## v0.12.0

* Various shader reflection library fixes.

## v0.11.0

* Compute shader debugger (experimental)
* Fix worker inspection error from importScripts, causing some pages to fail when inspected.

## v0.10.0

* Fix shader parse issue with literal values like "-1f".
* Capture can now record commands for compute-only programs, and for programs that do not use requestAnimationFrame.

## v0.9.0

* Fix issue with capturing dynamic offset uniform buffers.

## v0.8.0

* Inspect 3D textures.

## v0.5.0

* Automatically inject into WebWorkers.
* Inspect and capture RenderBundles.
* Improve capture display of vertex buffers.

## v0.4.0

* Fix Record for pages that use no buffer or texture data.
* Display depth texture min and max range values in Inspector.
* Recorder updates.

## v0.3.0

* Normalized depth texture preview, so depth textures can be visualized even if they are in compressed ranges.

## v0.2.0

* Use colors to improve readability of nested debug groups in a capture.
* Fix issue with capturing buffer data.
* Limit captured array buffer data view to improve UI performance and readability, with an Offset and Count to control the view of the array.

## v0.1.0

* Add ability to change radix of number views for buffer data.

## v0.0.9

* Make buffer data view more compact for basic types.
* Report memory leaks as a validation error (buffer/texture/device garbage collected without explicit destroy).
* You can edit the format used for viewing uniform and storage buffer data.

## v0.0.8

* Report an error if a canvas texture is used after it has expired.
* Ability to capture a specific frame.
* Inspect indirect buffers for draw*Indirect calls.
* Add filter for capture command list.

## v0.0.7

* Fix error when capturing frames when a BindGroup buffer uses a static offset.

## v0.0.6

* Improve Capture render and compute pass organization when passes use different command encoders.
* Inspect RG11B10 texture pixel values
* Preview depth textures

## v0.0.5

* Expand Inspector Descriptor display size
* Capture buffers when BindGroup doesn't have an explicit BindGroupLayout

## v0.0.4

* Fix multisampled texture preview
* Mark objects with errors as red in Object List
* Fix inspecting async render and compute pipelines
* Auto load textures in inspector
* Add channel select to texture viewer
* Refactor extension code, add Firefox support
    * Move extension code to src
    * Build **extensions/chrome** and **extensions/firefox**
        * Firefox only supports manifest v2, and Chrome supports manifest v3

