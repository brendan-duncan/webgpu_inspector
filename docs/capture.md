# Capture
[Overview](../README.md) . [Inspect](inspect.md) . [Record](record.md)

* [Introduction](#introduction)
* [Capturing Frame Data](#capturing-frame-data)
* [Saving and Loading Captures](#saving-and-loading-captures)
* [Reopening a Capture in a New Tab or Window](#reopening-a-capture-in-a-new-tab-or-window)
* [Frame Commands](#frame-commands)
* [Render Pass Textures](#render-pass-textures)
* [Command Stacktrace](#command-stacktrace)
* [Command Inspection](#command-inspection)
* [Uniform and Storage Buffer Inspection](#uniform-and-storage-buffer-inspection)
    * [Formatting Buffer Data](formatting_buffer_data.md)
* [Vertex Buffer Data](#vertex-buffer-data)
* [Mesh View](#mesh-view)
* [Reports](#reports)
* [Pixel History](#pixel-history)
* [Debug Groups](#debug-groups)
* [Timing Capture](#timing-capture)
* [Pause and Step](#pause-and-step)
* [Frame Stats](#frame-stats)
* [Render Graph](#render-graph)
* [Frame Issues](#frame-issues)
* [GPU Bottlenecks](#gpu-bottlenecks)
* [Tile-Based GPUs](#tile-based-gpus)
    * [Diagnosing a Tile-Based GPU](tile_gpu.md)
* [Shader Debugger](#shader-debugger)

## Introduction
###### [Back to top](#capture)

Capture all rendering commands used to render a frame, letting you inspect each command, as well as providing information about the rendering state at each command. It also captures the image results of each render pass.

<a href="images/capture.png">
<img src="images/capture.png" style="width:800px">
</a>

## Capturing Frame Data
###### [Back to top](#capture)

Press the **Capture** button to capture a frame from the page.

### Capture Mode

Capture has three modes: **Immediate**, **After Delay** and **Specific Frame**.

#### Immediate Capture

![Capture Button](images/capture_button.png)

Immediate capture will record the current frame on the page.

**Frames** indicates how many frames to capture.

#### After Delay Capture

After Delay capture waits the given number of seconds after you press **Capture**, then captures like Immediate. Use it to put the page in the state you want to capture first, such as hovering a menu, holding a key or starting an animation, while focus is away from DevTools. The Capture button counts down; press it again to cancel.

#### Specific Frame Capture

![Capture Button](images/capture_specific_frame.png)

Specific frame capture will record a specific frame from the load of the page. Using this capture mode will cause the page to refresh, and start recording at the indicated frame.

A start frame of **0** will record all commands from the start of the page load, including those outside of a requestAnimationFrame frame. This allows you to capture commands for pages that do not use requestAnimationFrame.

**Frames** indicates how many frames to capture once it has started recording.

For pages that do not use requestAnimationFrame, the Frames value does not do anything. In that case, recording will continue until the GPU device has been destroyed or garbage collected, or you press the inspector overlay on the page to stop the recording.

### Capture Settings

Open **☰** at the left of the Capture bar and choose **Capture Settings**. The bar keeps only the controls used on every capture: Capture, the capture mode and frame count, [Pause and Step](#pause-and-step), and Timing Capture.

#### Readback budget and pass filter

The panel allows up to **256 MB** of buffer and texture readbacks per context across the requested frames. Set **Readback budget** to **0** for unlimited readbacks. The budget includes padded texture rows and counts identical buffer ranges once per pass. Commands, timestamps, preview resources and transfer overhead can use additional memory. The status line reports skipped or incomplete reads.

Enter a regular expression in **Pass label regex** to limit readbacks to matching render and compute passes. For example, `^Shadow` selects labels beginning with Shadow. Clear the field to include every pass. The command list includes all passes either way. Replaying a pass with missing inputs may produce incomplete output.

Each responding page, iframe or worker opens a separate capture tab. Close a tab to release its captured resources.

#### Max Buffer Size

The **Max Buffer Size** value specifies the maximum buffer size Capture will record, for Uniform and Storage buffers. Sending buffer data to the DevTools panel can be slow, so limiting the buffer size can help capture performance. Large buffers are typically used for storage buffers.

#### Max Texture Size

When checked, **Max Texture Size** skips capturing the pixel data of textures larger than the given size in MB. Full-resolution render targets are usually most of a capture's size, so this keeps captures small at the cost of those textures' images.

#### Stacktraces

The **Stacktraces** checkbox controls whether a stacktrace is recorded for each captured command. It is **off by default**, because recording a stacktrace per command can significantly increase the size of a capture for frames with many commands. Enable it when you need to know where in the page's code a command was issued. See [Command Stacktrace](#command-stacktrace).

#### Profile Passes

The **Profile Passes** checkbox injects GPU timestamp queries around each render and compute pass so the capture can report per-pass GPU duration. It is **on by default**.

This requires the page's adapter to support the `timestamp-query` feature. If the adapter doesn't grant it, the injection is silently skipped and no timing data is produced.

When timing data is available, it is presented in several places:

* A **GPU pass timeline** at the top of the frame's command list, showing each render/compute pass as a bar sized to the fraction of the frame it took. A dashed **frame-budget marker** shows where the display refresh interval falls, so you can see how much of the budget the GPU work fills — passes crossing the marker mean the GPU can't keep up with the refresh rate.
* Each pass header in the command list is annotated with its `Duration:<N>ms`.
* The [Frame Stats](#frame-stats) panel includes a **Frame Bound** card and a **Pass Timings** breakdown.

The **Frame Bound** card estimates whether the frame is **CPU-**, **GPU-**, or **vsync-bound** by comparing the main-thread submit time and the total GPU time against the frame budget (the display refresh interval), with bars showing each against the budget. The CPU submit time and frame budget come from the live page's frame metrics, so the verdict is most meaningful for captures taken from a running page; GPU time comes from the pass timestamps.

Because the timing data travels with the capture, the timeline, pass timings, and Frame Bound card also appear for [saved/loaded](#saving-and-loading-captures) captures.

#### Note

Frame capture works best when requestAnimationFrame is used, as Capture uses that to identify what commands to capture for a frame. Immediate capture will not work without requestAnimationFrame. In that case, use **Specific Frame** capture with frame 0, to start recording after page load.


## Saving and Loading Captures
###### [Back to top](#capture)

Captures can be saved to disk as a file and re-opened later in the panel. This is useful for sharing a frame capture in bug reports, comparing captures from different builds, or returning to a capture after closing the DevTools.

The Save / Load actions live in the hamburger (**☰**) menu on the left side of the Capture panel's toolbar, next to the **Capture** button.

### Save Capture

**Save Capture** is enabled whenever a capture tab is active. Selecting it downloads the active tab as a `webgpu_capture_frame_<N>.wgpuc` file, where `<N>` is the captured frame index.

The file is a binary container: an ASCII `WGPUCAP` header line and the capture metadata as JSON (both readable if you open the file in a text editor), followed by the raw buffer/texture payload bytes. Storing the payloads as raw binary instead of base64-encoded JSON keeps files ~25% smaller and lets even very large captures save without memory pressure. The file contains everything the panel needs to fully reconstruct the capture:

* The full GPU object graph (adapters, devices, buffers, textures, texture views, samplers, bind groups, bind group layouts, pipeline layouts, render and compute pipelines, render bundles, shader modules) with their descriptors and stacktraces.
* The recorded command list for the frame, with arguments, results, and captured stacktraces.
* The image data for each render pass color/depth attachment that was read back during capture, stored as per-mip payload data on the corresponding Texture record.
* The buffer data captured for `setVertexBuffer`, `setIndexBuffer`, indirect draws/dispatches, and any Uniform / Storage buffer bound for inspection, attached to the command record it belongs to.
* Validation errors raised during the capture.

The file is self-contained, so once saved it can be shared and opened on any machine without needing the original page.

### Load Capture

**Load Capture** opens a file picker; selecting a previously-saved capture file opens it as a new tab in the Capture panel alongside any live or already-loaded captures. Both the binary `.wgpuc` format and the older JSON / NDJSON capture files are accepted. The loaded tab supports all of the same inspection features (command list, render pass thumbnails, BindGroup / vertex buffer / pipeline inspection, frame stats), driven entirely off the data in the file.

Imported textures with serialized image data are uploaded back onto the inspector's WebGPU device when the tab is built, so render-pass thumbnails and BindGroup texture previews render the same way they did in the original live capture. Textures that didn't have image data captured (e.g. resources that weren't bound or written to as an attachment) show their descriptor without a preview.

Each imported capture lives in its own ID namespace, so loading multiple captures (or loading a capture while a live capture is also open) won't cause object ID collisions between them.

### Capturing Outside DevTools

A capture file also records where each captured frame starts in its command list (`frames`, one `{ frame, commandStart, commandCount }` entry per frame), so a capture of several frames can be analyzed one frame at a time. Files saved before this was recorded load as a single frame. Each canvas context's record carries the canvas's drawing-buffer size and, for a canvas in a document, its CSS size (`cssWidth`, `cssHeight`) and the page's `devicePixelRatio`; it is refreshed during a capture if the canvas was resized after `configure()`.

The same capture format can also be produced *without* the DevTools panel by loading `webgpu_inspector.js` directly via a `<script>` tag and using the page-side capture API (`initialize()` / `beginFrameCapture()` / `endFrameCapture()` / `saveCaptureData()`). Files produced that way are loadable here through **Load Capture** the same as panel-produced files. See the **[Local Capture API](manual_injection.md#local-capture-api)** for the script-side workflow.


## Reopening a Capture in a New Tab or Window
###### [Back to top](#capture)

Right-clicking on a capture tab handle opens a context menu with two actions for duplicating the capture without going through a file on disk:

* **Open in New Tab** — Serializes the active capture to the same data **Save Capture** would write, then immediately re-imports it as a fresh tab in the Capture panel. The new tab is fully independent of the original (its own ID namespace, its own selection state) and survives the original tab being closed.
* **Open in New Window** — Same serialization, but the result is handed off to a new browser window loading the inspector panel as a standalone page. Useful for putting two captures side-by-side across monitors, or keeping a reference capture visible while you continue capturing in DevTools.

Both actions operate purely in memory — nothing is written to the filesystem. The "Open in New Window" handoff goes through IndexedDB (rather than localStorage) so captures larger than a few megabytes — including ones with full mip data for render-pass attachments — transfer cleanly.

The standalone window opened by **Open in New Window** is a viewer: it loads the capture and provides the same inspection features as a loaded capture file, but it isn't attached to a DevTools-inspected page, so the **Inspect** and **Record** tabs won't show live data there. Use the original DevTools panel for live capture and inspection.


## Frame Commands
###### [Back to top](#capture)

Capture will record all GPU commands issued during a frame, including their arguments, and the stackrace of where it was called.

Selecting a command will display information about the command, including associated GPU objects.

<a href="images/frame_capture_commands.png">
<img src="images/frame_capture_commands.png" style="width:512px">
</a>

## Render Pass Textures
###### [Back to top](#capture)

The color and depth-stencil texture attachments of Render Passes will be captured and displayed in the capture panel.

Selecting a Render Pass image will select the associated beginRenderPass command.

![Capture Render passes](images/capture_render_passes.png)

## Command Stacktrace
###### [Back to top](#capture)

When the **Stacktraces** capture option is enabled, each command records the stacktrace of where it was executed. The stacktrace is shown in the command's inspection panel. Stacktraces are off by default — see [Stacktraces](#stacktraces) under Capturing Frame Data.

![Command Stacktrace](images/capture_stacktrace.png)

## Command Inspection
###### [Back to top](#capture)

Selecting a command will display information about the command, including its arguments and information about objects related to the command.

![Command Inspection](images/capture_command_state.png)

## Uniform and Storage Buffer Inspection
###### [Back to top](#capture)

If you select a Draw or Dispatch command, it will inspect the BindGroups and Pipeline active for the command. It will inspect the Buffer objects associated with the BindGroups, and parse their data based on the shaders associated the the Pipeline. This lets you inspect buffer data as the shader will see it during the Draw or Dispatch command.

**Affected By** lists the commands that have written to this particular buffer.

**Format** lets you customize the format of the buffer data. See [Formatting Buffer Data](formatting_buffer_data.md) for more information.

<a href="images/buffer_data_inspection.png">
<img src="images/buffer_data_inspection.png" style="width:512px">
</a>

### Array Data

Array data can be quite large. To improve performance and readability, if the array has more than 100 elements, only a subset of array data is viewed. 

**Offset** is the starting index of the array to view.

**Count** is the number of elements of the array to view.

<a href="images/buffer_array_inspection.png">
<img src="images/buffer_array_inspection.png" style="width:512px">
</a>

## Vertex Buffer Data
###### [Back to top](#capture)

If you select a Draw command, it will inspect any Vertex Buffers bound for the draw call. It will parse the data from the RenderPipeline descriptor, and the shader, to present the data as the shader will see it.

<a href="images/vertex_buffer_capture.png">
<img src="images/vertex_buffer_capture.png" style="width:512px">
</a>

## Mesh View
###### [Back to top](#capture)

Select a **draw** command (any draw, including indexed and indirect draws) and press **Mesh View** at the top of its details. This opens the draw's vertex shader inputs in a capture tab:

* The 3D preview shows the draw's input geometry: the positions before the vertex shader runs. Drag to orbit, right-drag (or shift-drag) to pan, and use the mouse wheel to zoom. **Mode** switches between Solid (flat-lit), Wireframe, Solid + Wireframe and Points. **Position** chooses which attribute to use as the position; the view guesses one from the shader's input names. **Color** colors the mesh by any attribute, normalized over the draw's range. **Reset camera** frames the whole mesh.
* The table lists every vertex the draw fetches, in draw order and 100 rows per page. It shows the vertex index (after `baseVertex`) and every attribute, named from the vertex shader's inputs. Strip restarts are marked.
* Click a row to mark that vertex in the preview, or click in the preview to select the nearest vertex's row.
* For instanced draws, **Instance** chooses which instance's per-instance attributes are shown.
* **Stage** switches between **VS In** (the vertex shader's inputs) and **VS Out** (its outputs).

**VS Out** runs the draw's vertex shader on the DevTools GPU device over the captured inputs, and lists every output: the `@builtin(position)` clip-space position, each `@location` output, and a derived **NDC (position / w)** column. The preview then shows the NDC positions inside a wire box marking the view volume (x and y from -1 to 1, z from 0 to 1). The notes count how many vertices lie outside the view volume, how many are behind the eye (w ≤ 0) and how many are NaN, plus how many triangles are entirely off-screen or have zero area. That answers questions like "why is my mesh invisible?" or "is it being clipped?".

WebGPU has no transform feedback, so VS Out converts the vertex shader into a compute shader. The vertex entry point becomes an ordinary function, and a generated compute entry point calls it once per vertex. The shader's uniforms, storage buffers and textures are re-created from the capture. Bindings with dynamic offsets are supported. Textures whose contents weren't captured in their original format (depth and multisampled textures) are bound with placeholder contents, and the notes say so.

The view decodes the captured vertex and index buffer bytes, and reads indirect draws' arguments from the captured indirect buffer. Vertices beyond the captured bytes (see [Max Buffer Size](#max-buffer-size)) are reported and left out of the preview.

## Reports
###### [Back to top](#capture)

The **☰ Reports** menu at the right of the capture's filter bar opens the frame-wide reports: [Frame Stats](#frame-stats), [Frame Issues](#frame-issues), [Render Graph](#render-graph), [GPU Bottlenecks](#gpu-bottlenecks), [Shader Flame Graph](shader_flame_graph.md) and Analyze Shaders. When the frame has [issues](#frame-issues), a badge on the menu button shows how many, in the color of the most severe.

### Exporting Reports

To share a report or attach it to a bug, right-click the tab of a report (Frame Issues, Render Graph, GPU Bottlenecks, Shader Flame Graph, Shader Analysis, Timing, Shader Edit, or a Mesh View) and choose **Export to HTML**. Frame Stats, which opens in the frame's details pane, has an **Export to HTML** button at its top. The report is saved as a single self-contained HTML file, as it currently appears: expanded sections, filters and selections included, with charts and images embedded as pictures. The exported file is a snapshot, so its links and buttons don't do anything.

## Pixel History
###### [Back to top](#capture)

Pixel History traces every draw in the captured frame that touched a single pixel of a render-pass attachment, similar to RenderDoc's pixel history. It answers questions like "why is this pixel the wrong color?", "which draw overwrote my geometry?", or "why did my object not render here?".

Select a **beginRenderPass**, **draw**, or **end** command and press the **Pixel History** button next to one of the pass's color or depth-stencil attachments. This opens the attachment in a capture texture viewer tab:

* The image shows the texture's most recently captured contents (a note is shown if a later pass in the frame also writes it). The viewer has the same display controls as the Inspector's texture viewer: **Zoom** (a percentage, also CTRL + mouse-wheel), **Exposure**, a channel selector (RGB / Red / Green / Blue / Alpha / Luminance), and **Auto Range** for HDR and depth content. Hovering the image shows a tooltip with the pixel coordinates and value.
* Click a pixel to select it — its history is computed automatically and shown in the panel on the right. Click other pixels to explore.
* The toolbar also has the Inspect texture viewer's **NaN/Inf**, **< 0** and **> 1** highlighting and **Histogram**, and **Copy PNG** copies the displayed image to the clipboard (or saves it as a file when the clipboard isn't available).

The history panel lists, in order, every event in the frame that touched the selected pixel of that texture:

* The pass's **clear** or **load** value, labeled with the render pass's `label` and the debug groups it is nested in, when present.
* Every **fragment** generated at the pixel — the draw command, its shader module's `label` (when set), the primitive (triangle) index and instance — together with what happened to it: the value it wrote (with the shader's output and blend result when blending is enabled), or the reason it didn't contribute: failed the depth or stencil test, outside the scissor or viewport, depth clipped, discarded by the fragment shader, or masked out by the target's write mask. Backface/frontface-culled fragments are counted in the summary but not listed (every pixel of a closed mesh sees its backfaces) — unless culled fragments are *all* that touched the pixel, where they are shown collapsed, since "it was culled" is then the answer to why nothing rendered.
* The value at the **end** of each pass.

Each fragment entry has a **Go to** button that jumps to the draw command in the command list, and a **Debug** button that opens the [fragment shader debugger](shader_debugger.md) pre-seeded with that pixel, instance and primitive — so you can step through exactly the fragment you're looking at, even if it was later overdrawn or failed a test.

### Overdraw

The viewer's **Overdraw** checkbox overlays a heatmap of how many fragments the frame rasterized at each pixel of the texture, from green (1×) through red to white (8× or more). Counts are fragments after face culling, viewport, scissor, and depth clipping, but before the depth/stencil tests and the fragment shader — the pixel's fragment-shading cost — so depth-test failures and `discard` do not reduce them. Hovering a pixel shows its exact count in the tooltip, and clicking it still opens its full pixel history.

The overlay is computed by **GPU replay**: the frame's draws are re-executed on the DevTools panel's own GPU device, re-creating the pipelines, buffers, and bind groups from the capture, with each draw's original vertex stage but a stub fragment shader that additively counts fragments. This makes it fast on heavy frames and counts indirect draws, whose argument buffers are captured. Because it replays the captured buffer bytes, large buffers truncated by [Max Buffer Size](#max-buffer-size) replay with incomplete contents — the overlay reports this; capture with a larger limit for faithful geometry. Draws that can't be re-created (e.g. render bundles, or resources that weren't captured) are excluded from the counts and reported. When GPU replay isn't possible, the overlay falls back to a CPU simulation using the pixel-history interpreter, which is slower on geometry-heavy frames and skips indirect draws; the status line shows which engine produced the counts. Either way the result is cached for the viewer tab.

### Draw Overlays

The viewer's **Draw** bar steps through every draw in the passes that render to the texture. Use **‹** and **›**, or type a draw number. The viewer opens on the last draw of the pass you opened it from. **Go to** selects the draw in the command list. The **Overlay** menu shows one of these for the selected draw:

* **Highlight Draw**: the pixels the draw rasterizes, after culling, viewport, scissor and depth clipping, with no depth test.
* **Wireframe**: the edges of the draw's primitives, built from its captured index buffer or vertex range. Indirect draws use their captured arguments.
* **Depth Test**: green where the draw's fragments pass the depth test and red where they fail. Before drawing, the overlay rebuilds the depth-stencil buffer by replaying every earlier draw that wrote it, including in earlier passes, and follows each pass's load ops.
* **Stencil Test**: the same for the stencil test, using the draw's stencil reference.
* **Backface Cull**: green for front-facing and red for back-facing pixels, whatever the draw's cull mode. The status line says which color the cull mode removes.
* **Viewport / Scissor**: the draw's viewport (blue) and scissor (yellow) rectangles. Pixels outside the scissor are dimmed.

Hovering a pixel adds the overlay's verdict to the tooltip. The status line gives pixel counts, for example how many fragments pass and fail the depth test.

The overlays use the same GPU replay as [Overdraw](#overdraw): each draw's original vertex stage runs with a stub fragment shader that writes a flat color. That has some consequences:

* Fragment-shader `discard` and `frag_depth` writes are not reproduced, so depth rebuilt from alpha-tested or depth-writing shaders can differ.
* Depth-stencil contents from before the captured frame are not available, so the rebuild starts from the far plane and stencil 0. The status line says when this happens.
* Multisampled targets are replayed at one sample per pixel.

Pixel history is computed by re-running the pass's vertex and fragment shaders on the inspector's CPU WGSL interpreter and re-doing the rasterizer's work (triangle coverage, perspective-correct interpolation, depth/stencil tests, blending) at the selected pixel. When a pass loads an attachment instead of clearing it, the earlier passes in the frame that wrote that texture (including depth pre-passes) are replayed at the pixel first, so the depth test and blending see the right prior state.

To keep this fast on geometry-heavy frames, the frame's draws are first **GPU-replayed** with a 1×1 scissor at the pixel and an occlusion query per draw (the same replay layer the [Overdraw](#overdraw) view uses, with culling disabled so culled-but-covering draws are still found) — the CPU interpreter then only simulates the draws that actually rasterized fragments at that pixel. When GPU replay isn't possible, every draw is simulated.

Because it is a CPU simulation of the frame capture, it has some limitations:

* All vertex/index buffers used by the pass need to have been captured (see [Max Buffer Size](#max-buffer-size)).
* Indirect draws and render bundles are reported in the history but not simulated.
* Multisampled attachments are simulated at pixel centers with a single sample.
* If an attachment is loaded and the frame never establishes its value (its content comes from a previous frame), values that depend on it are reported as unknown.
* Sampled textures use their most recently captured contents, which can differ from their contents at the time of an earlier draw.

## Debug Groups
###### [Back to top](#capture)

If the page pushes/pops Debug Groups, they will be used to group commands in the capture. This is useful for organizing rendering commands to make it easier to identify what the commands are contributing to the render.

<a href="images/capture_debug_groups.png">
<img src="images/capture_debug_groups.png" style="width:512px">
</a>

## Timing Capture
###### [Back to top](#capture)

A frame capture shows one frame in depth, but a hitch is usually the frame you weren't capturing. **Timing Capture** records the timing of every frame for as long as it runs. Press it to start, and press it again (**Stop Timing**) to open a **Timing** tab with the results. It records while the page is being inspected (see the [Inspect](inspect.md) panel's Start button).

* The chart shows each frame's time, the worst frame per pixel column, so a hitch never disappears into an average. The lighter part of each bar is the rAF callback's CPU time. Dashed lines mark the display's refresh budget and the median frame time. Drag across the chart to see the statistics of a range, and double-click to clear the selection.
* The statistics are FPS, median, average, 90th and 99th percentile, worst frame, average CPU time, hitches and dropped frames.
* A **hitch** is a frame that takes more than twice the rolling median frame time and at least 4 ms more than it. Consecutive hitch frames, such as a slowdown lasting several frames, are listed as one event. Each hitch lists its likely causes:
    * Pipelines compiled synchronously (`createRenderPipeline` / `createComputePipeline`), shader modules, and buffer, texture and bind group creation. The GPU objects the page creates between frames are recorded with the frames.
    * A long rAF callback: the frame's own JavaScript.
    * Otherwise, time spent outside the frame's callback: garbage collection, other work on the page's thread, or the GPU or compositor holding the frame back.

Check **Capture on hitch** (in the **☰** menu's Capture Settings) to capture a frame automatically when the first hitch is detected. The hitch itself has already happened by then, so the capture is of the frame after it, which usually repeats the same work. The Timing tab marks the hitch that triggered the capture.

## Pause and Step
###### [Back to top](#capture)

The Pause and Step buttons sit after the capture mode and frame count on the Capture bar. **Pause** freezes the inspected page's `requestAnimationFrame` loop. The canvas keeps its last presented frame, and **Step** runs one frame at a time. Pausing holds the page's rAF callbacks instead of running them; **Resume** releases them. This applies to the page and to any inspected workers that render with `requestAnimationFrame`.

The callbacks see a virtual timestamp that advances by one display refresh per frame. An animation driven by the rAF timestamp therefore moves one frame per step instead of jumping by the time spent paused, and it continues smoothly after Resume. Animations that read `performance.now()` or `Date.now()` directly still see real time.

Pressing **Capture** while paused (in Immediate mode) steps through the captured frames, so the capture shows the frames that come right after the one on screen. Loops driven by `setTimeout`, `setInterval` or `requestVideoFrameCallback` are not paused.

## Frame Stats
###### [Back to top](#capture)

The Capture tool can provide various statistics about the capture. Choose **Frame Stats** from the [Reports](#reports) menu to show the capture statistics. These include how many graphics commands were called; how many draw calls; and so on. When [Profile Passes](#profile-passes) is enabled, Frame Stats also includes a **Frame Bound** card (CPU-/GPU-/vsync-bound verdict with CPU/GPU-vs-budget bars) and a **Pass Timings** breakdown of per-pass GPU duration.

<a href="images/capture_frame_stats.png">
<img src="images/capture_frame_stats.png" style="width:512px">
</a>

## Render Graph
###### [Back to top](#capture)

Choose **Render Graph** from the [Reports](#reports) menu to see the frame's passes and the textures and buffers that connect them. Passes are shown in the order the GPU runs them, meaning command buffers in `submit()` order.

The main view is a resource lifetime chart. Passes run along the top, and when the capture was taken with [Profile Passes](#profile-passes), each pass header is filled in proportion to its GPU time. Each texture or buffer gets one row. A row shows where the resource is live and marks each pass that uses it: filled marks are writes, hollow marks are reads, and the color gives the usage (attachment, sampled, storage, copy or upload, geometry or uniform). Texture dependencies are tracked per mip level and array layer, so a bloom chain that reads one mip and writes the next shows as a chain of passes rather than a cycle.

Select a pass to see which passes feed it and which passes it feeds, along with what it reads and writes. Select a resource to see each version written during the frame and who read it. **Critical path** selects the longest chain of dependent passes by GPU time.

The **Bandwidth** line under the summary is a model of how many bytes the frame's render passes move between render-target memory and the GPU. A pass loads each attachment whose `loadOp` is `"load"` (and a read-only depth-stencil attachment) and stores each whose `storeOp` is `"store"`, plus a write for each resolve target. Each is counted as pixels x bytes per pixel of the format x samples. Texture copies are counted too. The line gives the totals in bytes and in *full-screen equivalents*: one is one load or one store of a target the size and format of the canvas, or of the frame's largest render target when the capture has no canvas. It also counts the frame's full-screen passes, those whose target has at least 90% of that reference's pixels. The numbers are computed from the capture, not measured, so they are the same wherever the capture is analyzed. Hover a pass in the chart to see its size, what it loads and stores, and each attachment's load and store op.

Suggestions above the chart come from the graph:

* **read-after-discard**: a pass reads an attachment whose producer ended with `storeOp: "discard"`, so it reads zeros.
* **overwritten-before-read**: a result is completely replaced before anything reads it.
* **msaa-store**: a multisampled attachment is both resolved and stored, and nothing reads the stored samples.
* **unread-store**: an attachment is stored, but no later pass in the capture reads it.
* **mergeable-passes**: a render pass loads what an earlier render pass stored, and the two could be recorded as one. One pass's attachments may be a subset of the other's, as long as they have the same size and sample count. Passes in between are allowed when they can be moved: before the first pass if they use nothing it writes, otherwise after the second on the same terms. The suggestion names the passes that would have to move and the bytes of load and store the merge saves. When the attachment lists differ, the pipelines of the pass with fewer attachments have to declare the others (with `writeMask: 0`).
* **reopened-target**: a render pass reloads an attachment an earlier pass stored, and the two can't simply be merged. The suggestion gives the bytes reloaded and the reason: a pass in between samples or writes the attachment, the later pass samples something the earlier pass renders to, or their attachment lists differ. A pair is reported by this rule or by mergeable-passes, never both.
* **copy-through-pass**: a render pass that is a single draw of 3, 4 or 6 vertices, without a depth test, sampling a texture of the same size and format as the new target it clears and writes. A blended draw into the source, or the same draw at the end of the pass that renders the source, avoids storing a whole new target. The draw is assumed to cover the target from its vertex count.

The graph only sees the captured frame. A result that the next frame reads, such as a history buffer, can look unread here.

When the capture was taken on a [tile-based GPU](#tile-based-gpus), unread-store, msaa-store, mergeable-passes, reopened-target and copy-through-pass are shown one severity level higher.

## Frame Issues
###### [Back to top](#capture)

When a capture is loaded, the inspector checks the frame's commands for performance and correctness problems. The badge on the [Reports](#reports) menu button shows how many it found, colored by the most severe. **Frame Issues** in that menu opens a report with the most severe issues first. You can filter the report by severity and by rule. **Go to command** selects the command an issue is about in the command list, and each further click moves to the next command with the same issue. Flagged commands also get a small colored badge in the command list, and hovering the badge lists the issues.

| Rule | What it flags |
|---|---|
| pipeline-created-in-frame | A synchronous `createRenderPipeline`/`createComputePipeline` during the frame |
| shader-created-in-frame | `createShaderModule` during the frame |
| resource-created-in-frame | `createBuffer`/`createTexture` during the frame |
| bind-group-created-in-frame | Many `createBindGroup` calls during the frame |
| fragmented-buffer-writes | Many separate `writeBuffer` calls to one buffer |
| many-submits | Many `queue.submit` calls in one frame |
| canvas-load | `loadOp: "load"` of a freshly acquired canvas texture, which is always zero |
| color-load | `loadOp: "load"` of an attachment before anything in the frame rendered to it |
| empty-pass | A pass that draws, dispatches and clears nothing |
| redundant-pipeline-bind, redundant-bind-group, redundant-buffer-bind, redundant-state | Setting state that is already in effect |
| tiny-draws | Many non-instanced draws of 12 vertices or fewer |
| small-dispatch | Dispatches with fewer than 64 invocations in total |
| opaque-after-alpha-test | In a depth-writing pass, an opaque draw that follows draws whose fragment shader can `discard` or write `frag_depth` |
| discard-in-opaque-pass | More than half the draws of a depth-writing pass use a fragment shader that can `discard` or write `frag_depth`, or a pipeline with alpha-to-coverage |
| bound-never-written | A color attachment that every draw in the pass masks out (`writeMask: 0`), yet is loaded or cleared, and stored |

The report also includes the [Render Graph](#render-graph) suggestions.

The last three rules are about hidden-surface removal; [GPU Bottlenecks](#gpu-bottlenecks) describes them. On a [tile-based GPU](#tile-based-gpus) they, and the render graph's bandwidth suggestions, are shown one severity level higher.

## GPU Bottlenecks
###### [Back to top](#capture)

Choose **GPU Bottlenecks** from the [Reports](#reports) menu to see what each pass spends its GPU time on. The report has one row per pass, in the order the GPU runs them:

* **GPU ms** and **Share**: the pass's GPU time and its share of the frame. These need a capture made with [Profile Passes](#profile-passes).
* **Draws** and **Primitives**: the pass's draw calls and the triangles, lines or points they submit. A **+** means some draws are indirect or in render bundles and couldn't be counted.
* **Rasterized**: every pixel the pass's draws cover, before any test.
* **Survived**: the pixels that then pass the depth and stencil tests.
* **Overdraw**: rasterized pixels divided by the target's pixels.
* **Px / prim**: rasterized pixels per primitive.
* **Rejected**: the fraction of rasterized pixels the depth and stencil tests throw away.
* **Targets**: the pass's size and sample count. Hover it to see the attachment formats. A multisampled pass is described by the texture it renders into, not its resolve target.
* **Verdict**: the pass's most important finding.

The fragment counts are measured when the report opens, by replaying each render pass with a shader that counts fragments: once with no depth test, and once with the draws' own depth and stencil state. Depth-stencil textures carry over from pass to pass during the replay, and start at the far plane. The counts are per pixel, so MSAA passes count one sample per pixel. The replay doesn't run the page's fragment shaders, so fragments that `discard` are counted as surviving.

**What to look at** lists the findings across the frame, most severe first:

* **Tiny triangles**: many primitives covering fewer than 4 pixels each. The GPU shades pixels in 2x2 quads, so tiny triangles waste most of their fragment work. Consider level of detail for distant meshes.
* **High overdraw**: each pixel is covered 3 or more times. Sort opaque draws front to back, or add a depth pre-pass.
* **Shaded, then rejected**: most fragments fail the depth test, and the pass's fragment shaders `discard` or write `frag_depth`. That turns off early depth testing, so the rejected fragments are shaded first.
* **Heavy render targets**: wide formats or MSAA make each pixel's writes and blending expensive.
* **Heavy compute**: a compute pass takes a large share of the frame.
* **Opaque after alpha-tested** (opaque-after-alpha-test): an opaque draw comes after draws that can discard, in a pass that writes depth. Draw opaque geometry first, then alpha-tested, then blended.
* **Most draws can discard** (discard-in-opaque-pass): more than half the draws of a depth-writing pass use a fragment shader that can `discard` or write `frag_depth`, or a pipeline with alpha-to-coverage. The finding gives the share of draws and, once the fragment counts are in, the share of the pass's rasterized fragments those draws produce. Such draws can't be skipped where they end up hidden, so every one of their fragments is shaded. Use a shader variant without `discard` for opaque materials.
* **Attachment never written** (bound-never-written): a color attachment that every draw in the pass masks out with `writeMask: 0`. It is still loaded or cleared, and stored.

Whether a shader can discard or write depth is read from its syntax tree, following calls from the fragment entry point. A `discard` in a function the entry point never calls, or in a comment, doesn't count. A shader that fails to parse is searched as text instead.

Per-pass timestamps are not always fit to rank passes by. On a tile-based GPU the work of consecutive passes interleaves, so their time spans overlap and their durations add up to more than the frame took. Browsers also quantize timestamp queries, which turns short passes into zeros. The report checks for both: overlapping spans, durations that sum to more than 1.5 times the span they cover or the frame interval, durations that are all multiples of one step of 50 µs or more, or more than 30% of them exactly zero. When it finds one, a note says so, **Share** is left empty, and the findings are ordered by each pass's share of the frame's modeled workload instead of its GPU time.

Click a pass name to select its begin command in the command list.

## Tile-Based GPUs
###### [Back to top](#capture)

Apple silicon and most phone and tablet GPUs (Arm Mali, Qualcomm Adreno, Imagination PowerVR) render in tiles. Each render pass loads its attachments into tile memory and stores them back, so pass boundaries on full-screen targets are expensive there, and their per-pass timestamps overlap. The inspector reads the capture's adapter to tell whether it was taken on one, and raises the severity of the findings that cost bandwidth or defeat hidden-surface removal when it was.

For such a GPU, read the reports in this order:

1. The [Render Graph](#render-graph)'s **Bandwidth** line: the frame's total loads and stores, in full-screen equivalents, and its count of full-screen passes.
2. Its mergeable-passes, reopened-target and copy-through-pass suggestions, then unread-store and msaa-store.
3. The hidden-surface-removal findings in [GPU Bottlenecks](#gpu-bottlenecks): discard-in-opaque-pass and opaque-after-alpha-test.
4. A measurement on the device. Do not rely on per-pass GPU times from **Profile Passes** on these GPUs.

**[Diagnosing a Tile-Based GPU](tile_gpu.md)** is a step-by-step guide with a worked example. It also covers the tools of the Claude Code plugin that have no panel equivalent: analyzing one frame of a multi-frame capture, each pass's resolution against the canvas, GPU latency measured without timestamp queries, and `ablate_passes`, which measures what a pass costs on the device by turning part of it off on the live page.

## Shader Debugger
###### [Back to top](#capture)

Frame captures include the ability to debug shaders. This is an experimental feature.

**[Shader Debugger](shader_debugger.md)**

<a href="shader_debugger.md">
<img src="images/shader_debugger.png" style="width:800px">
</a>
