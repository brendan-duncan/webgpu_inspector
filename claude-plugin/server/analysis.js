// Pure analysis helpers that operate on a WebGPU Inspector capture JSON
// object (the format produced by `saveCaptureData()` / the bridge upload, and
// by the DevTools "Save Capture" action).
//
// Everything here is read-only and must never echo raw base64 texture/buffer
// blobs back to the caller — captures are routinely multi-megabyte. Callers
// get summaries, counts, and decoded windows instead.

// The capture models shared with the inspector's own analyses (execution order,
// format sizes, GPU class, canvas, timing reliability, frames), built from
// src/devtools/capture_model.js by `npm run build`.
import {
  analyzeTimingReliability,
  captureCanvas,
  captureFrames,
  captureGpu,
  executionOrder,
  formatBytes as formatAspectBytes,
  hasFrameBoundaries,
  selectFrame,
  timedPassSpans
} from "./lib/capture_model.js";

const DRAW_METHODS = new Set([
  "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"
]);
const DISPATCH_METHODS = new Set([
  "dispatchWorkgroups", "dispatchWorkgroupsIndirect"
]);
const COPY_METHODS = new Set([
  "copyBufferToBuffer", "copyBufferToTexture",
  "copyTextureToBuffer", "copyTextureToTexture"
]);
const PIPELINE_CREATE_METHODS = new Set([
  "createRenderPipeline", "createComputePipeline",
  "createRenderPipelineAsync", "createComputePipelineAsync"
]);

// A payload reference is the lightweight stand-in (1.1 captures) for a byte blob
// that lives out-of-band, or the legacy (1.0) inline base64 marker.
function isPayloadRef(value) {
  return value && typeof value === "object" &&
    (typeof value.__payloadId === "number" || typeof value.__base64 === "string");
}

// Decode the bytes for a payload reference into a Buffer. `resolver` (optional)
// maps a payloadId to bytes (the capture store); inline base64 (legacy 1.0 or a
// raw payload line) is decoded directly. Returns null when unavailable.
export function resolvePayloadBytes(ref, resolver) {
  if (!ref) {
    return null;
  }
  if (typeof ref.__payloadId === "number" && typeof resolver === "function") {
    return resolver(ref.__payloadId);
  }
  const b64 = ref.base64 || ref.__base64;
  if (typeof b64 === "string") {
    return Buffer.from(b64, "base64");
  }
  return null;
}

// Compact, model-friendly view of a payload reference (no bytes).
function describePayloadRef(value, extra) {
  const out = Object.assign({
    __typedArray: value.__typedArray,
    __length: value.__length,
    byteLength: value.__byteLength ?? value.__length,
    __base64Omitted: true
  }, extra || {});
  if (typeof value.__payloadId === "number") {
    out.__payloadId = value.__payloadId;
  }
  if (value.__truncated) {
    out.truncated = value.__truncated;
  }
  return out;
}

// Recursively drop heavy byte payloads so analysis output stays small enough to
// hand back to the model. Buffer/texture bytes are replaced with a compact
// reference that still names the payload id (so accessors can fetch it lazily),
// its type, length, and any truncation.
export function stripHeavy(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stripHeavy);
  }
  if (isPayloadRef(value)) {
    return describePayloadRef(value);
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === "mipData" && Array.isArray(value[key])) {
      out.mipData = value[key].map((m) => describePayloadRef(m || {}, { mipLevel: m && m.mipLevel }));
      continue;
    }
    if (key === "passData" && Array.isArray(value[key])) {
      out.passData = value[key].map((m) => describePayloadRef(m || {}, { passId: m && m.passId, mipLevel: m && m.mipLevel }));
      continue;
    }
    if (key === "bufferData" && Array.isArray(value[key])) {
      out.bufferData = value[key].map((e) => describePayloadRef(e || {}, { entryIndex: e && e.entryIndex }));
      continue;
    }
    out[key] = stripHeavy(value[key]);
  }
  return out;
}

function objectsOf(capture) {
  return (capture && capture.objects) || {};
}

function commandsOf(capture) {
  return Array.isArray(capture && capture.commands) ? capture.commands : [];
}

function refId(value) {
  if (value && typeof value === "object" && typeof value.__id === "number") {
    return value.__id;
  }
  return null;
}

// A short, human-friendly label for an object id.
export function describeObject(capture, id) {
  const rec = objectsOf(capture)[String(id)];
  if (!rec) {
    return `#${id}`;
  }
  const label = rec.label ? ` "${rec.label}"` : "";
  return `${rec.type}#${id}${label}`;
}

// writeBuffer's data argument is serialized either as a `@id Ctor byteLength`
// string (large arrays) or an inline number array (small ones). Best-effort
// size extraction for statistics.
function writeBufferBytes(args) {
  if (!Array.isArray(args)) {
    return 0;
  }
  if (args.length > 4 && typeof args[4] === "number") {
    return args[4];
  }
  const data = args[2];
  if (typeof data === "string") {
    const parts = data.split(" ");
    const n = parseInt(parts[parts.length - 1], 10);
    return Number.isFinite(n) ? n : 0;
  }
  if (data && typeof data === "object" && typeof data.__length === "number") {
    return data.__length;
  }
  if (Array.isArray(data)) {
    return data.length;
  }
  return 0;
}

// --- Frames ----------------------------------------------------------------

// One captured frame of a capture, as a capture of its own: the same objects,
// and a command list of the same length in which every command outside the
// frame is null. Command indices therefore stay the capture's, so an index
// from a per-frame result works with get_commands / get_draw_state as it is.
// `frame` is the frame's position in the capture (0 = first captured);
// undefined returns the capture unchanged (all frames together).
export function frameView(capture, frame) {
  if (frame === undefined || frame === null) {
    return capture;
  }
  const range = selectFrame(capture, frame);
  const all = commandsOf(capture);
  const commands = new Array(all.length).fill(null);
  for (let i = range.commandStart; i < range.commandEnd; ++i) {
    commands[i] = all[i];
  }
  return Object.assign({}, capture, { commands, __frameRange: range });
}

// Whether a capture's (or one frame's) per-pass timestamps can be ranked; null
// when it has none. Judged frame by frame: passes of different frames don't
// share a frame interval.
export function captureTiming(capture) {
  const commands = commandsOf(capture);
  const frameIntervalMs = capture && capture.frameStats ? num(capture.frameStats.avgFrameMs) : 0;
  const ranges = capture && capture.__frameRange ? [capture.__frameRange] : captureFrames(capture);
  let verdict = null;
  for (const range of ranges) {
    const t = analyzeTimingReliability(
      timedPassSpans(commands.slice(range.commandStart, range.commandEnd)), { frameIntervalMs });
    if (t && !t.reliable) {
      return { reliable: false, reason: t.reason, checks: t.checks };
    }
    if (t && !verdict) {
      verdict = { reliable: true };
    }
  }
  return verdict;
}

// The frames of a capture, each with what it takes to see a change between
// them: pass and draw counts, total GPU time when timed, and the resolution of
// its main render target (the color target of the pass with the most draws).
export function summarizeFrames(capture) {
  const all = commandsOf(capture);
  return captureFrames(capture).map((range) => {
    let renderPasses = 0;
    let computePasses = 0;
    let draws = 0;
    let gpuMs = 0;
    let timed = 0;
    for (let i = range.commandStart; i < range.commandEnd; ++i) {
      const cmd = all[i];
      if (!cmd || !cmd.method) {
        continue;
      }
      if (cmd.method === "beginRenderPass" || cmd.method === "beginComputePass") {
        if (cmd.method === "beginRenderPass") {
          renderPasses++;
        } else {
          computePasses++;
        }
        if (typeof cmd.duration === "number") {
          gpuMs += cmd.duration;
          timed++;
        }
      } else if (DRAW_METHODS.has(cmd.method)) {
        draws++;
      }
    }
    const view = Object.assign({}, capture, { commands: all.map((c, i) => (i >= range.commandStart && i < range.commandEnd ? c : null)) });
    let main = null;
    let largest = null;
    for (const p of analyzeRenderPasses(view)) {
      if (!p.target) {
        continue;
      }
      if (!main || p.draws > main.draws || (p.draws === main.draws && p.target.width * p.target.height > main.target.width * main.target.height)) {
        main = p;
      }
      if (!largest || p.target.width * p.target.height > largest.target.width * largest.target.height) {
        largest = p;
      }
    }
    const entry = {
      frame: range.index,
      frameNumber: range.frame,
      commandRange: [range.commandStart, range.commandEnd - 1],
      renderPasses,
      computePasses,
      draws
    };
    if (timed) {
      entry.gpuMs = round3(gpuMs);
    }
    if (main) {
      entry.mainTarget = { width: main.target.width, height: main.target.height, pass: main.label || `#${main.pass}` };
    }
    if (largest && largest !== main) {
      entry.largestTarget = { width: largest.target.width, height: largest.target.height, pass: largest.label || `#${largest.pass}` };
    }
    return entry;
  });
}

// { vendor, architecture, tileBased } of the GPU a capture was taken on.
function gpuOf(capture) {
  return captureGpu(capture) || { vendor: "", architecture: "", tileBased: null, note: "The capture has no adapter info." };
}

// Build a compact summary of a capture: object/command counts, derived
// render statistics, validation errors, and heuristic issues. `options` can
// omit the heavier `methodCounts` map and `issues` list for a leaner result.
// Walk the command list and group work by render/compute pass, keyed on the
// pass label. This mirrors how an engine built on a render-graph names its
// passes (shadows, gbuffer, ocean, tonemap, ...), so a capture summary reads in
// the same terms the engine author thinks in — far faster than scanning raw
// command indices. Each entry carries the pass's command range and the counts
// that matter for spotting where the frame's cost and draws actually land.
export function summarizePasses(commands) {
  const passes = [];
  let current = null;
  let passIndex = -1;
  for (let i = 0; i < commands.length; ++i) {
    const cmd = commands[i];
    if (!cmd || !cmd.method) {
      continue;
    }
    const m = cmd.method;
    if (m === "beginRenderPass" || m === "beginComputePass") {
      passIndex++;
      current = {
        pass: passIndex,
        type: m === "beginRenderPass" ? "render" : "compute",
        label: (cmd.args && cmd.args[0] && cmd.args[0].label) || "",
        beginCommand: i,
        endCommand: null,
        draws: 0,
        dispatches: 0,
        setPipeline: 0,
        setBindGroup: 0,
        pipelines: new Set(),
        // Present only when the capture was taken with profilePasses/timestamps;
        // the page merges these (ms) onto the beginRenderPass/beginComputePass
        // command directly.
        durationMs: (typeof cmd.duration === "number") ? cmd.duration : null
      };
      passes.push(current);
      continue;
    }
    if (!current) {
      continue;
    }
    if (m === "end") {
      current.endCommand = i;
      current = null;
      continue;
    }
    if (DRAW_METHODS.has(m)) {
      current.draws++;
    } else if (DISPATCH_METHODS.has(m)) {
      current.dispatches++;
    } else if (m === "setPipeline") {
      current.setPipeline++;
      const id = refId(cmd.args && cmd.args[0]);
      if (id !== null) {
        current.pipelines.add(id);
      }
    } else if (m === "setBindGroup") {
      current.setBindGroup++;
    }
  }
  return passes.map((p) => {
    const entry = {
      pass: p.pass,
      type: p.type,
      label: p.label,
      commandRange: [p.beginCommand, p.endCommand],
      draws: p.draws,
      dispatches: p.dispatches,
      setPipeline: p.setPipeline,
      setBindGroup: p.setBindGroup,
      uniquePipelines: p.pipelines.size
    };
    if (p.durationMs !== null) {
      // Round to microseconds — sub-µs precision here is noise.
      entry.durationMs = Math.round(p.durationMs * 1000) / 1000;
    }
    return entry;
  });
}

export function summarize(capture, options) {
  options = options || {};
  // The whole capture, for what is not per frame (objects, the frame list).
  const whole = capture;
  capture = frameView(capture, options.frame);
  const objects = objectsOf(capture);
  const commands = commandsOf(capture);

  const objectCounts = {};
  let shaderModules = 0;
  let vertexShaders = 0;
  let fragmentShaders = 0;
  let computeShaders = 0;
  for (const id of Object.keys(objects)) {
    const rec = objects[id];
    if (!rec || !rec.type) {
      continue;
    }
    objectCounts[rec.type] = (objectCounts[rec.type] || 0) + 1;
    if (rec.type === "ShaderModule") {
      shaderModules++;
      if (rec.hasVertexEntries) vertexShaders++;
      if (rec.hasFragmentEntries) fragmentShaders++;
      if (rec.hasComputeEntries) computeShaders++;
    }
  }

  const methodCounts = {};
  let drawCalls = 0;
  let dispatches = 0;
  let renderPasses = 0;
  let computePasses = 0;
  let copies = 0;
  let writeBufferCalls = 0;
  let writeBufferBytesTotal = 0;
  let pipelineCreatesInFrame = 0;
  let shaderCreatesInFrame = 0;

  for (const cmd of commands) {
    if (!cmd || !cmd.method) {
      continue;
    }
    const m = cmd.method;
    methodCounts[m] = (methodCounts[m] || 0) + 1;
    if (DRAW_METHODS.has(m)) drawCalls++;
    else if (DISPATCH_METHODS.has(m)) dispatches++;
    else if (m === "beginRenderPass") renderPasses++;
    else if (m === "beginComputePass") computePasses++;
    else if (COPY_METHODS.has(m)) copies++;
    else if (m === "writeBuffer") {
      writeBufferCalls++;
      writeBufferBytesTotal += writeBufferBytes(cmd.args);
    }
    if (PIPELINE_CREATE_METHODS.has(m)) pipelineCreatesInFrame++;
    if (m === "createShaderModule") shaderCreatesInFrame++;
  }

  const validationErrors = Array.isArray(capture && capture.validationErrors)
    ? capture.validationErrors
    : [];

  const summary = {
    schemaVersion: capture && capture.schemaVersion,
    tool: capture && capture.tool,
    toolVersion: capture && capture.toolVersion,
    frame: (capture && capture.frame) || 0,
    exportedAt: capture && capture.exportedAt,
    totalCommands: capture.__frameRange
      ? capture.__frameRange.commandEnd - capture.__frameRange.commandStart
      : commands.length,
    totalObjects: Object.keys(objects).length,
    objectCounts,
    stats: {
      drawCalls,
      dispatches,
      renderPasses,
      computePasses,
      copyCommands: copies,
      writeBufferCalls,
      writeBufferBytesTotal,
      setPipeline: methodCounts.setPipeline || 0,
      setBindGroup: methodCounts.setBindGroup || 0,
      setVertexBuffer: methodCounts.setVertexBuffer || 0,
      setIndexBuffer: methodCounts.setIndexBuffer || 0,
      pipelineCreatesInFrame,
      shaderCreatesInFrame
    },
    shaders: { shaderModules, vertexShaders, fragmentShaders, computeShaders },
    validationErrorCount: validationErrors.length
  };
  // The GPU the capture was taken on, and whether it renders in tiles (where
  // loads, stores and pass count matter most and per-pass timestamps least).
  summary.gpu = gpuOf(whole);
  const canvas = captureCanvas(whole);
  if (canvas) {
    summary.canvas = canvas;
  }
  // Every captured frame, so a change between frames (a resolution change, a
  // pass that only runs sometimes) is visible. The counts above cover all of
  // them unless `frame` picked one.
  const frames = summarizeFrames(whole);
  summary.frameCount = frames.length;
  if (frames.length > 1 || hasFrameBoundaries(whole)) {
    summary.frames = frames;
  }
  if (capture.__frameRange) {
    summary.selectedFrame = capture.__frameRange.index;
  } else if (frames.length > 1) {
    summary.framesNote = `The capture has ${frames.length} frames and the counts cover all of them together; pass frame (0 to ${frames.length - 1}) for one.`;
  }
  const timing = captureTiming(capture);
  if (timing) {
    summary.timing = timing;
  }
  if (options.includeMethodCounts !== false) {
    summary.methodCounts = methodCounts;
  }
  if (options.includePasses !== false) {
    summary.passes = summarizePasses(commands);
    // When the capture carried per-pass GPU timings (profilePasses), roll them
    // up so the summary shows total frame GPU time and the costliest pass.
    const timed = summary.passes.filter((p) => typeof p.durationMs === "number");
    if (timed.length) {
      let total = 0;
      let slowest = timed[0];
      for (const p of timed) {
        total += p.durationMs;
        if (p.durationMs > slowest.durationMs) {
          slowest = p;
        }
      }
      summary.gpuTiming = {
        frameGpuTimeMs: Math.round(total * 1000) / 1000,
        timedPasses: timed.length
      };
      // Naming a slowest pass means ranking by per-pass GPU ms.
      if (!timing || timing.reliable) {
        summary.gpuTiming.slowestPass = { pass: slowest.pass, label: slowest.label, durationMs: slowest.durationMs };
      } else {
        summary.gpuTiming.note = "No slowest pass is named: the per-pass timestamps are not reliable (see timing).";
      }
      if (!capture.__frameRange && frames.length > 1) {
        summary.gpuTiming.note = `${summary.gpuTiming.note ? summary.gpuTiming.note + " " : ""}frameGpuTimeMs sums the passes of all ${frames.length} captured frames; frames[].gpuMs has each frame's.`;
      }
    }
  }
  // Frame budget + CPU/GPU/vsync bound verdict, when the capture carried live
  // frame-health context (frameStats). Present for bridge captures taken after the
  // frame-analysis feature; absent for older/file captures (bound reads "unknown").
  if (capture && capture.frameStats) {
    const fs = capture.frameStats;
    const gpu = summary.gpuTiming ? summary.gpuTiming.frameGpuTimeMs : null;
    const budget = num(fs.refreshMs) > 0 ? num(fs.refreshMs) : num(fs.avgFrameMs);
    summary.frameBudget = {
      avgFrameMs: round3(fs.avgFrameMs),
      cpuSubmitMs: round3(fs.cpuSubmitMs),
      gpuTimeMs: gpu,
      refreshMs: round3(fs.refreshMs),
      budgetMs: round3(budget),
      droppedTotal: fs.skippedTotal ?? null,
      bound: classifyBound(num(fs.cpuSubmitMs), gpu, budget)
    };
  }
  if (options.includeIssues !== false) {
    summary.issues = findIssues(capture);
  }
  return summary;
}

// Heuristic problem detection. Each issue has a severity, a short message, and
// (where possible) command indices the caller can drill into with get_commands.
export function findIssues(capture) {
  const issues = [];
  const commands = commandsOf(capture);

  // Pipeline / shader creation inside a captured frame is a classic hitch.
  const pipelineCreates = [];
  const shaderCreates = [];
  for (let i = 0; i < commands.length; ++i) {
    const cmd = commands[i];
    if (!cmd || !cmd.method) {
      continue;
    }
    if (PIPELINE_CREATE_METHODS.has(cmd.method)) {
      pipelineCreates.push(i);
    }
    if (cmd.method === "createShaderModule") {
      shaderCreates.push(i);
    }
  }
  if (pipelineCreates.length) {
    issues.push({
      severity: "warning",
      code: "pipeline-create-in-frame",
      message: `${pipelineCreates.length} pipeline(s) created during the captured frame. ` +
        "Pipeline creation is expensive and can cause hitching; create pipelines at load time.",
      commandIndices: pipelineCreates.slice(0, 20)
    });
  }
  if (shaderCreates.length) {
    issues.push({
      severity: "info",
      code: "shader-create-in-frame",
      message: `${shaderCreates.length} shader module(s) created during the captured frame.`,
      commandIndices: shaderCreates.slice(0, 20)
    });
  }

  // Redundant consecutive setPipeline with the same pipeline.
  const redundantPipeline = [];
  const redundantBindGroup = [];
  let lastPipeline = null;
  const lastBindGroup = {};
  for (let i = 0; i < commands.length; ++i) {
    const cmd = commands[i];
    if (!cmd || !cmd.method) {
      continue;
    }
    if (cmd.method === "beginRenderPass" || cmd.method === "beginComputePass" ||
        cmd.method === "end") {
      lastPipeline = null;
      for (const k of Object.keys(lastBindGroup)) {
        delete lastBindGroup[k];
      }
      continue;
    }
    if (cmd.method === "setPipeline") {
      const id = refId(cmd.args && cmd.args[0]);
      if (id !== null && id === lastPipeline) {
        redundantPipeline.push(i);
      }
      lastPipeline = id;
    } else if (cmd.method === "setBindGroup") {
      const slot = cmd.args && cmd.args[0];
      const id = refId(cmd.args && cmd.args[1]);
      if (id !== null && lastBindGroup[slot] === id) {
        redundantBindGroup.push(i);
      }
      lastBindGroup[slot] = id;
    }
  }
  if (redundantPipeline.length) {
    issues.push({
      severity: "info",
      code: "redundant-set-pipeline",
      message: `${redundantPipeline.length} setPipeline call(s) re-bind the pipeline that ` +
        "was already active. Skipping them reduces CPU overhead.",
      commandIndices: redundantPipeline.slice(0, 20)
    });
  }
  if (redundantBindGroup.length) {
    issues.push({
      severity: "info",
      code: "redundant-set-bind-group",
      message: `${redundantBindGroup.length} setBindGroup call(s) re-bind a bind group that ` +
        "was already bound to that slot.",
      commandIndices: redundantBindGroup.slice(0, 20)
    });
  }

  // GPU hotspot: when the capture has per-pass timings, flag a pass that dominates
  // frame GPU time and name its likely bottleneck (fillrate vs fragment-ALU).
  const passInfos = analyzeRenderPasses(capture);
  const timedPasses = passInfos.filter((p) => typeof p.durationMs === "number");
  const passTiming = captureTiming(capture);
  // Only when the timestamps can be ranked: on a tile-based GPU the spans of
  // different passes overlap, and a "hotspot" picked from them is noise.
  if (timedPasses.length && (!passTiming || passTiming.reliable)) {
    const frameGpu = timedPasses.reduce((s, p) => s + p.durationMs, 0);
    let top = timedPasses[0];
    for (const p of timedPasses) {
      if (p.durationMs > top.durationMs) top = p;
    }
    const share = frameGpu > 0 ? (top.durationMs / frameGpu) : 0;
    if (share >= 0.4) {
      const bottleneck = classifyPassBottleneck(top);
      let msg = `Pass "${top.label || `#${top.pass}`}" is ${Math.round(share * 100)}% of frame GPU ` +
        `time (${round3(top.durationMs)}ms).`;
      if (bottleneck && bottleneck.indexOf("fillrate") === 0) {
        msg += ` Likely fillrate-bound (${describeFill(top)}) — reduce resolution, overdraw, blending, ` +
          "MSAA, or target precision.";
      } else if (bottleneck === "fragment-ALU") {
        msg += " Heavy fragment shader — optimize the shader or shade fewer pixels.";
      }
      issues.push({
        severity: "info",
        code: "gpu-hotspot",
        message: msg,
        commandIndices: [top.beginCommand]
      });
    }
  }

  // Validation errors are always worth surfacing.
  const validationErrors = Array.isArray(capture && capture.validationErrors)
    ? capture.validationErrors
    : [];
  if (validationErrors.length) {
    issues.push({
      severity: "error",
      code: "validation-errors",
      message: `${validationErrors.length} WebGPU validation error(s) were raised during capture.`,
      detail: validationErrors.slice(0, 5).map((e) => e && e.message)
    });
  }

  return issues;
}

// --- Performance analysis --------------------------------------------------

function num(v) {
  return (typeof v === "number" && isFinite(v)) ? v : 0;
}
function round3(v) {
  return Math.round(num(v) * 1000) / 1000;
}

// Bytes per pixel of a render-target format — the ROP/bandwidth cost proxy for
// fillrate analysis — from the inspector's format table (every color, depth
// and stencil format). Unknown formats assume 4.
function formatBytes(fmt) {
  const bytes = fmt ? formatAspectBytes(fmt) : null;
  return bytes && bytes.known ? bytes.total : 4;
}

// The texture record behind an attachment's view (never its resolve target:
// the pass rasterizes into the view's texture).
function attachmentTexture(objects, at) {
  const viewId = at && at.view ? refId(at.view) : null;
  const view = viewId != null ? objects[String(viewId)] : null;
  const texId = view ? refId(view.texture) : null;
  const tex = texId != null ? objects[String(texId)] : null;
  if (!tex) {
    return null;
  }
  const desc = tex.descriptor || {};
  const size = desc.size;
  const mip = num(view.descriptor && view.descriptor.baseMipLevel);
  const w = num(tex.width) || num(Array.isArray(size) ? size[0] : size && size.width);
  const h = num(tex.height) || num(Array.isArray(size) ? size[1] : size && size.height) || (w ? 1 : 0);
  return {
    width: w ? Math.max(1, w >> mip) : null,
    height: h ? Math.max(1, h >> mip) : null,
    sampleCount: num(desc.sampleCount) || 1,
    format: tex.format || desc.format || ""
  };
}

// Resolve a beginRenderPass command's targets: pixel dimensions, MSAA sample
// count, color target count, and bytes-per-pixel across all attachments — the
// color targets and the depth-stencil attachment, which is written (and on a
// tiled GPU loaded and stored) like any other. Returns nulls for anything it
// can't resolve (pooled/undescribed textures); never throws.
function resolvePassTarget(objects, beginCmd) {
  const desc = beginCmd && beginCmd.args && beginCmd.args[0];
  const colorAttachments = (desc && desc.colorAttachments) || [];
  let width = null, height = null, sampleCount = 1, colorTargets = 0;
  let colorBytesPerPixel = 0, depthBytesPerPixel = 0;
  const formats = [];
  const note = (tex) => {
    if (width == null && tex.width) {
      width = tex.width;
      height = tex.height;
    }
    sampleCount = Math.max(sampleCount, tex.sampleCount);
    formats.push(tex.format);
  };
  for (const at of colorAttachments) {
    if (!at || !at.view) {
      continue;
    }
    colorTargets++;
    const tex = attachmentTexture(objects, at);
    if (!tex) {
      continue;
    }
    note(tex);
    colorBytesPerPixel += formatBytes(tex.format);
  }
  let depthFormat = null;
  const ds = desc && desc.depthStencilAttachment;
  if (ds && ds.view) {
    const tex = attachmentTexture(objects, ds);
    if (tex) {
      note(tex);
      depthFormat = tex.format;
      depthBytesPerPixel = formatBytes(tex.format);
    }
  }
  return {
    width, height, sampleCount, colorTargets,
    colorBytesPerPixel, depthBytesPerPixel, depthFormat,
    bytesPerPixel: colorBytesPerPixel + depthBytesPerPixel,
    formats
  };
}

const COMPLEXITY_RANK = { unknown: 0, trivial: 1, moderate: 2, heavy: 3 };

// Crude fragment-shader cost proxy from WGSL source: texture-sample count, loops,
// and length. Only meaningful bucketed as trivial/moderate/heavy — it distinguishes
// "cheap shader, must be fillrate" from "expensive shader, must be ALU".
function fragmentComplexity(code) {
  if (!code || typeof code !== "string") {
    return { bucket: "unknown", textureSamples: 0 };
  }
  const samples = (code.match(/textureSample|textureLoad|textureGather/g) || []).length;
  const loops = (code.match(/\b(for|while|loop)\b/g) || []).length;
  const lines = code.split("\n").length;
  const score = samples * 2 + loops * 3 + lines / 40;
  let bucket = "trivial";
  if (score > 12) {
    bucket = "heavy";
  } else if (score > 4) {
    bucket = "moderate";
  }
  return { bucket, textureSamples: samples };
}

// One 8bpp 1080p target's worth of fill — the reference for "high fill workload".
const FILL_REF = 1920 * 1080 * 8;

// Per-render-pass performance profile: resolved render-target size/format/MSAA,
// blend usage, fragment-shader complexity, a relative fill-workload number, and
// the measured GPU duration when the capture was taken with profilePasses.
//
// Passes are returned in the order the GPU executes them — command buffers in
// submit() order, which is not always the order they were recorded in (a frame
// can encode several command encoders and submit them differently). `pass` is
// still the pass's number among the render passes in recorded order, as it
// always was; `executionIndex` is its place in the returned order.
export function analyzeRenderPasses(capture) {
  const objects = objectsOf(capture);
  const commands = commandsOf(capture);
  const canvas = captureCanvas(capture);
  // Pass numbers follow recorded order, as everywhere else.
  const passNumber = new Map();
  for (let i = 0; i < commands.length; ++i) {
    const cmd = commands[i];
    if (cmd && cmd.method === "beginRenderPass") {
      passNumber.set(i, passNumber.size);
    }
  }
  const passes = [];
  let cur = null;
  for (const { command: cmd, index: i } of executionOrder(commands)) {
    if (!cmd || !cmd.method) {
      continue;
    }
    const m = cmd.method;
    if (m === "beginRenderPass") {
      const t = resolvePassTarget(objects, cmd);
      cur = {
        pass: passNumber.get(i),
        label: (cmd.args && cmd.args[0] && cmd.args[0].label) || "",
        beginCommand: i,
        draws: 0,
        durationMs: (typeof cmd.duration === "number") ? cmd.duration : null,
        target: t,
        blend: false,
        fragment: { bucket: "unknown", textureSamples: 0 },
        seen: new Set()
      };
      passes.push(cur);
      continue;
    }
    if (m === "beginComputePass") {
      cur = null;
      continue;
    }
    if (!cur) {
      continue;
    }
    if (m === "end") {
      cur = null;
      continue;
    }
    if (DRAW_METHODS.has(m)) {
      cur.draws++;
    } else if (m === "setPipeline") {
      const id = refId(cmd.args && cmd.args[0]);
      if (id != null && !cur.seen.has(id)) {
        cur.seen.add(id);
        const rec = objects[String(id)];
        const frag = rec && rec.descriptor && rec.descriptor.fragment;
        if (frag) {
          if ((frag.targets || []).some((tg) => tg && tg.blend)) {
            cur.blend = true;
          }
          const modId = refId(frag.module);
          const mod = modId != null ? objects[String(modId)] : null;
          const code = mod && mod.descriptor && mod.descriptor.code;
          if (code) {
            const fc = fragmentComplexity(code);
            if (COMPLEXITY_RANK[fc.bucket] > COMPLEXITY_RANK[cur.fragment.bucket]) {
              cur.fragment = fc;
            }
          }
        }
      }
    }
  }
  return passes.map((p, executionIndex) => {
    const t = p.target;
    const fillPixels = (t.width && t.height) ? t.width * t.height * t.sampleCount : null;
    const fillWorkload = (fillPixels != null) ? fillPixels * Math.max(1, t.bytesPerPixel) : null;
    const out = {
      pass: p.pass,
      executionIndex,
      label: p.label,
      beginCommand: p.beginCommand,
      draws: p.draws,
      target: (t.width && t.height)
        ? { width: t.width, height: t.height, sampleCount: t.sampleCount,
            colorTargets: t.colorTargets, bytesPerPixel: t.bytesPerPixel,
            colorBytesPerPixel: t.colorBytesPerPixel, depthBytesPerPixel: t.depthBytesPerPixel,
            depthFormat: t.depthFormat || undefined }
        : null,
      blend: p.blend,
      fragmentShader: p.fragment.bucket,
      textureSamples: p.fragment.textureSamples,
      fillWorkload
    };
    // The pass's resolution against the canvas's: 0.5 is a half-resolution pass.
    if (out.target && canvas && canvas.width > 0) {
      out.resolutionScale = Math.round(out.target.width / canvas.width * 1000) / 1000;
    }
    if (p.durationMs != null) {
      out.durationMs = round3(p.durationMs);
    }
    return out;
  });
}

// Which resource a pass is most likely limited by, from its static signals.
function classifyPassBottleneck(p) {
  if (p.fragmentShader === "heavy") {
    return "fragment-ALU";
  }
  if (p.fillWorkload && p.fillWorkload >= FILL_REF) {
    // Cheap/moderate shader + lots of pixels + blend/precision/MSAA = ROP/bandwidth.
    // Target precision is the color targets': every pass with depth carries those bytes.
    if (p.blend || (p.target && ((p.target.colorBytesPerPixel ?? p.target.bytesPerPixel) >= 8 || p.target.sampleCount > 1))) {
      return "fillrate/ROP";
    }
    return "fillrate";
  }
  return null;
}

// CPU- vs GPU- vs vsync-bound from CPU submit time and GPU frame time against the
// frame budget (display refresh). GPU time is null unless profilePasses was used.
function classifyBound(cpuMs, gpuMs, budgetMs) {
  if (!(budgetMs > 0)) {
    return { verdict: "unknown", reason: "no frame budget (frameStats) in this capture" };
  }
  const pct = (x) => Math.round((x / budgetMs) * 100);
  if (cpuMs > 0 && cpuMs / budgetMs > 0.8) {
    return { verdict: "CPU", reason: `CPU submit ${round3(cpuMs)}ms is ${pct(cpuMs)}% of the ${round3(budgetMs)}ms budget` };
  }
  if (gpuMs != null && gpuMs / budgetMs > 0.8) {
    return { verdict: "GPU", reason: `GPU work ${round3(gpuMs)}ms is ${pct(gpuMs)}% of the ${round3(budgetMs)}ms budget` };
  }
  if (gpuMs == null) {
    return { verdict: "GPU-or-vsync", reason: "main thread has headroom; re-capture with profilePasses to measure GPU time and confirm" };
  }
  return { verdict: "vsync", reason: "both CPU and GPU have headroom under the frame budget" };
}

function describeFill(p) {
  const bits = [];
  if (p.target) {
    bits.push(`${p.target.width}x${p.target.height}`);
    if (p.target.sampleCount > 1) bits.push(`${p.target.sampleCount}x MSAA`);
    if (p.target.colorTargets > 1) bits.push(`${p.target.colorTargets} targets`);
    if (p.target.bytesPerPixel >= 8) bits.push(`${p.target.bytesPerPixel}B/px${p.target.depthBytesPerPixel ? " incl. depth" : ""}`);
  }
  if (p.blend) bits.push("blend on");
  bits.push(`${p.fragmentShader} shader`);
  return bits.join(", ");
}

// Concrete, ranked improvement suggestions from the analysis.
function buildSuggestions(capture, ctx) {
  const out = [];
  const { ranked, bound, frameGpuTimeMs, timing, gpu } = ctx;
  const timingReliable = !timing || timing.reliable;

  if (bound && bound.verdict === "CPU") {
    out.push("CPU/main-thread bound: cut per-frame submission cost — batch draws, use render " +
      "bundles, remove redundant setPipeline/setBindGroup, and avoid creating GPU objects per frame.");
  }

  if (gpu && gpu.tileBased === true) {
    out.push(`Tile-based GPU (${gpu.family || gpu.vendor}): every render pass loads and stores its attachments ` +
      "through memory, so pass count and target size matter more than on a desktop GPU. Start from get_render_graph's " +
      "bandwidth totals and its mergeable-passes / reopened-target / copy-through-pass findings, then get_bottlenecks' " +
      "hiddenSurfaceRemoval, then ablate_passes on the device.");
  }
  if (!timingReliable) {
    out.push("Per-pass GPU timestamps are not reliable in this capture, so passes are ranked by modeled fill workload " +
      "(target pixels x bytes per pixel x samples), not GPU ms. To measure what a pass costs on the device, use " +
      "ablate_passes (no timestamps needed).");
  }

  const top = ranked[0];
  if (timingReliable && frameGpuTimeMs && top && typeof top.durationMs === "number") {
    const who = `"${top.label || `pass ${top.pass}`}"`;
    const share = top.gpuPercent != null ? `${top.gpuPercent}% of GPU time` : "the GPU hotspot";
    if (top.likelyBottleneck && top.likelyBottleneck.indexOf("fillrate") === 0) {
      out.push(`${who} is ${share} and looks fillrate-bound (${describeFill(top)}). Reduce render-target ` +
        "resolution, overdraw (depth pre-pass, front-to-back sort, cull), blending, MSAA, or target precision.");
    } else if (top.likelyBottleneck === "fragment-ALU") {
      out.push(`${who} is ${share} with a heavy fragment shader — optimize the shader (fewer texture ` +
        "samples, cheaper math, early-out) or shade fewer pixels.");
    } else {
      out.push(`${who} is ${share} — the main GPU hotspot; profile its draws and shaders first.`);
    }
  }

  const commands = commandsOf(capture);
  let pipelineCreates = 0;
  for (const c of commands) {
    if (c && c.method && PIPELINE_CREATE_METHODS.has(c.method)) pipelineCreates++;
  }
  if (pipelineCreates) {
    out.push(`${pipelineCreates} pipeline(s) created during the frame — move pipeline creation to load ` +
      "time to remove hitches.");
  }

  if (!frameGpuTimeMs) {
    out.push("Re-capture with profilePasses:true to measure per-pass GPU time and get a CPU-vs-GPU-bound verdict.");
  }
  return out;
}

// Full performance report for a capture: frame budget + bound verdict, GPU timing,
// passes ranked by cost with per-pass bottleneck classification, heuristic issues,
// and concrete suggestions. This is the one-call "diagnose performance" entry point.
export function analyzePerformance(capture, options) {
  options = options || {};
  const whole = capture;
  capture = frameView(capture, options.frame);
  const frames = captureFrames(whole);
  const timing = captureTiming(capture);
  const timingReliable = !timing || timing.reliable;
  const gpu = gpuOf(whole);
  const passInfos = analyzeRenderPasses(capture);
  const timed = passInfos.filter((p) => typeof p.durationMs === "number");
  const frameGpuTimeMs = timed.length
    ? round3(timed.reduce((s, p) => s + p.durationMs, 0))
    : null;

  const fs = capture && capture.frameStats;
  let frameBudget = null;
  let bound = null;
  if (fs) {
    const budget = num(fs.refreshMs) > 0 ? num(fs.refreshMs) : num(fs.avgFrameMs);
    frameBudget = {
      avgFrameMs: round3(fs.avgFrameMs),
      cpuSubmitMs: round3(fs.cpuSubmitMs),
      gpuTimeMs: frameGpuTimeMs,
      refreshMs: round3(fs.refreshMs),
      budgetMs: round3(budget),
      droppedTotal: fs.skippedTotal ?? null
    };
    bound = classifyBound(num(fs.cpuSubmitMs), frameGpuTimeMs, budget);
  } else if (frameGpuTimeMs != null) {
    bound = { verdict: "unknown", reason: "capture has GPU timing but no frameStats (CPU/refresh) context" };
  }

  // Ranked by measured GPU ms when the timestamps can be ranked; by modeled fill
  // workload when they can't (or there are none).
  const byWorkload = (a, b) => num(b.fillWorkload) - num(a.fillWorkload);
  const ranked = [...passInfos].sort(timingReliable
    ? (a, b) => (num(b.durationMs) - num(a.durationMs)) || byWorkload(a, b)
    : byWorkload);
  const totalWorkload = passInfos.reduce((sum, p) => sum + num(p.fillWorkload), 0);
  for (const p of ranked) {
    if (timingReliable && frameGpuTimeMs && typeof p.durationMs === "number") {
      p.gpuPercent = Math.round((p.durationMs / frameGpuTimeMs) * 1000) / 10;
    }
    if (totalWorkload > 0 && p.fillWorkload != null) {
      p.workloadPercent = Math.round((p.fillWorkload / totalWorkload) * 1000) / 10;
    }
    p.likelyBottleneck = classifyPassBottleneck(p);
  }

  const result = {
    gpu,
    frame: capture.__frameRange
      ? { frame: capture.__frameRange.index, of: frames.length }
      : (frames.length > 1
        ? { frame: "all", of: frames.length, note: `The capture has ${frames.length} frames and this covers all of them together; pass frame (0 to ${frames.length - 1}) for one.` }
        : undefined),
    frameBudget,
    bound,
    gpuTiming: frameGpuTimeMs != null ? { frameGpuTimeMs, timedPasses: timed.length } : null,
    timing: timing || undefined,
    rankedBy: !timed.length
      ? "modeled fill workload (the capture has no pass timings)"
      : (timingReliable
        ? "GPU ms"
        : "modeled fill workload (workloadPercent): the per-pass timestamps are not reliable, so durationMs is shown but not ranked"),
    passOrderNote: "pass is the render pass's number in recorded order; executionIndex its place in GPU execution (submit) order.",
    passes: ranked.slice(0, 20),
    issues: findIssues(capture),
    suggestions: buildSuggestions(capture, { ranked, bound, frameGpuTimeMs, timing, gpu })
  };
  return result;
}

// Paginated, base64-stripped command list, optionally filtered by method.
export function listCommands(capture, options) {
  options = options || {};
  const commands = commandsOf(capture);
  const method = options.method || null;
  const offset = Math.max(0, options.offset | 0);
  const limit = Math.min(500, Math.max(1, (options.limit | 0) || 50));
  let passLabelRegex = null;
  if (options.passLabel) {
    try {
      passLabelRegex = options.passLabel instanceof RegExp ? options.passLabel : new RegExp(options.passLabel);
    } catch (e) {
      passLabelRegex = null;
    }
  }

  let passDepth = 0;
  let passIndex = -1;
  let currentPassLabel = "";
  const filtered = [];
  for (let i = 0; i < commands.length; ++i) {
    const cmd = commands[i];
    if (!cmd) {
      continue;
    }
    if (cmd.method === "beginRenderPass" || cmd.method === "beginComputePass") {
      passIndex++;
      passDepth++;
      currentPassLabel = (cmd.args && cmd.args[0] && cmd.args[0].label) || "";
    }
    const entry = {
      index: i,
      method: cmd.method,
      pass: passDepth > 0 ? passIndex : null,
      object: cmd.object !== undefined ? stripHeavy(cmd.object) : undefined,
      args: cmd.args !== undefined ? stripHeavy(cmd.args) : undefined
    };
    if (cmd.result !== undefined) {
      entry.result = stripHeavy(cmd.result);
    }
    const labelForFilter = currentPassLabel;
    if (cmd.method === "end" && passDepth > 0) {
      passDepth--;
      if (passDepth === 0) {
        currentPassLabel = "";
      }
    }
    if (method && cmd.method !== method) {
      continue;
    }
    // Only commands inside a pass whose label matches survive the passLabel filter.
    if (passLabelRegex && !(entry.pass !== null && passLabelRegex.test(labelForFilter))) {
      continue;
    }
    filtered.push(entry);
  }

  return {
    total: filtered.length,
    offset,
    limit,
    commands: filtered.slice(offset, offset + limit)
  };
}

// One object record with descriptor, base64 stripped.
export function getObject(capture, id) {
  const rec = objectsOf(capture)[String(id)];
  if (!rec) {
    return null;
  }
  return stripHeavy(rec);
}

// WGSL source of a ShaderModule object, if present.
export function getShader(capture, id) {
  const rec = objectsOf(capture)[String(id)];
  if (!rec) {
    return { error: `No object #${id} in capture.` };
  }
  if (rec.type !== "ShaderModule") {
    return { error: `Object #${id} is a ${rec.type}, not a ShaderModule.` };
  }
  return {
    id: rec.id,
    label: rec.label || "",
    hasVertexEntries: !!rec.hasVertexEntries,
    hasFragmentEntries: !!rec.hasFragmentEntries,
    hasComputeEntries: !!rec.hasComputeEntries,
    code: (rec.descriptor && rec.descriptor.code) || ""
  };
}

// --- Per-draw resolved state (highest debugging value) ---------------------

const RENDER_STATE_METHODS = new Set([
  "setPipeline", "setBindGroup", "setVertexBuffer", "setIndexBuffer"
]);

// Resolve the GPU state in effect for the draw/dispatch at `commandIndex`: the
// bound pipeline (and its vertex layout), bind groups per slot, vertex buffers
// per slot (with the command index that captured each buffer's bytes), the
// index buffer, and the draw parameters. Built by walking the command list
// backward within the draw's enclosing pass — exactly the information needed to
// diagnose "this draw read a vertex attribute as 0".
export function getDrawState(capture, commandIndex) {
  const commands = commandsOf(capture);
  const draw = commands[commandIndex];
  if (!draw || !draw.method) {
    return { error: `No command at index ${commandIndex}.` };
  }
  const isDraw = DRAW_METHODS.has(draw.method);
  const isDispatch = DISPATCH_METHODS.has(draw.method);
  if (!isDraw && !isDispatch) {
    return { error: `Command #${commandIndex} is "${draw.method}", not a draw or dispatch. ` +
      "Pass the index of a draw*/dispatch* command (see get_commands)." };
  }

  const encoderId = draw.object;
  let pipeline = null;
  const bindGroups = {};
  const vertexBuffers = {};
  let indexBuffer = null;

  for (let i = commandIndex - 1; i >= 0; --i) {
    const c = commands[i];
    if (!c || !c.method) {
      continue;
    }
    if ((c.method === "beginRenderPass" || c.method === "beginComputePass") && c.result === encoderId) {
      break; // reached the start of this pass
    }
    if (c.object !== encoderId || !RENDER_STATE_METHODS.has(c.method)) {
      continue;
    }
    const a = c.args || [];
    if (c.method === "setPipeline") {
      if (pipeline === null) {
        pipeline = { commandIndex: i, id: refId(a[0]) };
      }
    } else if (c.method === "setBindGroup") {
      const slot = a[0];
      if (bindGroups[slot] === undefined) {
        bindGroups[slot] = {
          commandIndex: i,
          group: slot,
          bindGroupId: refId(a[1]),
          dynamicOffsets: a.length > 2 ? stripHeavy(a[2]) : undefined
        };
      }
    } else if (c.method === "setVertexBuffer") {
      const slot = a[0];
      if (vertexBuffers[slot] === undefined) {
        vertexBuffers[slot] = {
          slot,
          bufferDataCommandIndex: i,
          bufferId: refId(a[1]),
          offset: a[2] ?? 0,
          size: a[3] ?? null
        };
      }
    } else if (c.method === "setIndexBuffer") {
      if (indexBuffer === null) {
        indexBuffer = {
          commandIndex: i,
          bufferId: refId(a[0]),
          format: a[1],
          offset: a[2] ?? 0,
          size: a[3] ?? null
        };
      }
    }
  }

  const result = {
    commandIndex,
    method: draw.method,
    drawArgs: stripHeavy(draw.args),
    pipeline: null,
    bindGroups: Object.values(bindGroups).sort((x, y) => x.group - y.group),
    vertexBuffers: Object.values(vertexBuffers).sort((x, y) => x.slot - y.slot),
    indexBuffer
  };

  // Resolve the pipeline record + vertex layout, and attach the per-slot layout
  // to each bound vertex buffer so the layout travels with the binding.
  if (pipeline && pipeline.id != null) {
    const rec = objectsOf(capture)[String(pipeline.id)];
    const vbLayouts = (rec && rec.descriptor && rec.descriptor.vertex && rec.descriptor.vertex.buffers) || [];
    result.pipeline = {
      id: pipeline.id,
      label: (rec && rec.label) || "",
      setPipelineCommandIndex: pipeline.commandIndex,
      vertexBufferLayouts: vbLayouts
    };
    for (const vb of result.vertexBuffers) {
      const layout = vbLayouts[vb.slot];
      if (layout) {
        vb.layout = {
          arrayStride: layout.arrayStride,
          stepMode: layout.stepMode || "vertex",
          attributes: (layout.attributes || []).map((at) => ({
            shaderLocation: at.shaderLocation,
            format: at.format,
            offset: at.offset
          }))
        };
      }
    }
  }

  // Attach the bind group's descriptor entries (resource ids) for each binding.
  for (const bg of result.bindGroups) {
    if (bg.bindGroupId == null) {
      continue;
    }
    const rec = objectsOf(capture)[String(bg.bindGroupId)];
    if (rec && rec.descriptor) {
      bg.label = rec.label || "";
      bg.entries = stripHeavy(rec.descriptor.entries);
    }
  }

  return result;
}

// --- Vertex buffer decode --------------------------------------------------

// componentType drives how each scalar is read; size is bytes per component.
const VERTEX_FORMATS = {
  uint8: { t: "uint", n: 1, s: 1 }, sint8: { t: "sint", n: 1, s: 1 },
  unorm8: { t: "unorm", n: 1, s: 1 }, snorm8: { t: "snorm", n: 1, s: 1 },
  uint8x2: { t: "uint", n: 2, s: 1 }, uint8x4: { t: "uint", n: 4, s: 1 },
  sint8x2: { t: "sint", n: 2, s: 1 }, sint8x4: { t: "sint", n: 4, s: 1 },
  unorm8x2: { t: "unorm", n: 2, s: 1 }, unorm8x4: { t: "unorm", n: 4, s: 1 },
  snorm8x2: { t: "snorm", n: 2, s: 1 }, snorm8x4: { t: "snorm", n: 4, s: 1 },
  uint16: { t: "uint", n: 1, s: 2 }, sint16: { t: "sint", n: 1, s: 2 },
  unorm16: { t: "unorm", n: 1, s: 2 }, snorm16: { t: "snorm", n: 1, s: 2 },
  float16: { t: "float16", n: 1, s: 2 },
  uint16x2: { t: "uint", n: 2, s: 2 }, uint16x4: { t: "uint", n: 4, s: 2 },
  sint16x2: { t: "sint", n: 2, s: 2 }, sint16x4: { t: "sint", n: 4, s: 2 },
  unorm16x2: { t: "unorm", n: 2, s: 2 }, unorm16x4: { t: "unorm", n: 4, s: 2 },
  snorm16x2: { t: "snorm", n: 2, s: 2 }, snorm16x4: { t: "snorm", n: 4, s: 2 },
  float16x2: { t: "float16", n: 2, s: 2 }, float16x4: { t: "float16", n: 4, s: 2 },
  float32: { t: "float32", n: 1, s: 4 }, float32x2: { t: "float32", n: 2, s: 4 },
  float32x3: { t: "float32", n: 3, s: 4 }, float32x4: { t: "float32", n: 4, s: 4 },
  uint32: { t: "uint", n: 1, s: 4 }, uint32x2: { t: "uint", n: 2, s: 4 },
  uint32x3: { t: "uint", n: 3, s: 4 }, uint32x4: { t: "uint", n: 4, s: 4 },
  sint32: { t: "sint", n: 1, s: 4 }, sint32x2: { t: "sint", n: 2, s: 4 },
  sint32x3: { t: "sint", n: 3, s: 4 }, sint32x4: { t: "sint", n: 4, s: 4 },
  "unorm10-10-10-2": { t: "unorm10_10_10_2", n: 4, s: 4 }
};

function halfToFloat(h) {
  const sign = (h & 0x8000) ? -1 : 1;
  const exp = (h & 0x7c00) >> 10;
  const frac = h & 0x03ff;
  if (exp === 0) {
    return sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac ? NaN : sign * Infinity;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function readScalar(view, offset, type, size) {
  if (type === "float32") {
    return view.getFloat32(offset, true);
  }
  if (type === "float16") {
    return halfToFloat(view.getUint16(offset, true));
  }
  let raw;
  const signed = type === "sint" || type === "snorm";
  if (size === 1) {
    raw = signed ? view.getInt8(offset) : view.getUint8(offset);
  } else if (size === 2) {
    raw = signed ? view.getInt16(offset, true) : view.getUint16(offset, true);
  } else {
    raw = signed ? view.getInt32(offset, true) : view.getUint32(offset, true);
  }
  if (type === "unorm") {
    return raw / (Math.pow(2, size * 8) - 1);
  }
  if (type === "snorm") {
    return Math.max(raw / (Math.pow(2, size * 8 - 1) - 1), -1);
  }
  return raw; // uint / sint
}

// Decode `firstN` vertices of one vertex buffer into per-attribute numbers.
// `bytes` is the captured buffer slice (a Buffer/Uint8Array). `layout` is a
// GPUVertexBufferLayout ({ arrayStride, attributes:[{shaderLocation, format,
// offset}] }). The captured bytes begin at the setVertexBuffer offset, so
// indexing uses arrayStride from byte 0; `baseVertex` shifts the start.
export function decodeVertexBufferBytes(bytes, layout, firstN, baseVertex) {
  if (!bytes || !bytes.length) {
    return { error: "No captured bytes for this vertex buffer (it may have been outside the capture scope or dropped by the size cap)." };
  }
  if (!layout || !Array.isArray(layout.attributes)) {
    return { error: "A vertex buffer layout with attributes is required. Get it from get_draw_state (vertexBuffers[].layout)." };
  }
  const stride = layout.arrayStride || 0;
  if (!stride) {
    return { error: "Vertex layout arrayStride is 0; cannot index vertices." };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = (baseVertex | 0) * stride;
  const count = Math.max(0, firstN | 0) || 8;
  const vertices = [];
  let truncatedAt = null;
  for (let v = 0; v < count; ++v) {
    const vStart = base + v * stride;
    if (vStart + stride > bytes.length) {
      truncatedAt = v;
      break;
    }
    const attributes = {};
    for (const at of layout.attributes) {
      const fmt = VERTEX_FORMATS[at.format];
      if (!fmt) {
        attributes[at.shaderLocation] = { format: at.format, error: "unknown format" };
        continue;
      }
      const comps = [];
      let ok = true;
      for (let c = 0; c < fmt.n; ++c) {
        const off = vStart + (at.offset || 0) + c * fmt.s;
        if (off + fmt.s > bytes.length) {
          ok = false;
          break;
        }
        comps.push(readScalar(view, off, fmt.t, fmt.s));
      }
      attributes[at.shaderLocation] = ok
        ? { format: at.format, value: comps }
        : { format: at.format, error: "out of captured range" };
    }
    vertices.push({ vertex: (baseVertex | 0) + v, attributes });
  }
  return {
    arrayStride: stride,
    vertexCount: vertices.length,
    vertices,
    truncatedAt
  };
}

// Orchestrate a vertex-buffer decode from a setVertexBuffer command: locate the
// captured bytes (via `resolver`, which maps a payloadId to bytes), determine
// the vertex layout (explicit `params.layout`, or `params.pipelineId`, or by
// finding the next draw on the same encoder), and decode. This is what the
// `decode_vertex_buffer` MCP tool calls.
export function decodeVertexBuffer(capture, params, resolver) {
  const commands = commandsOf(capture);
  const commandIndex = params.commandIndex;
  const cmd = commands[commandIndex];
  if (!cmd) {
    return { error: `No command at index ${commandIndex}.` };
  }
  if (cmd.method !== "setVertexBuffer") {
    return { error: `Command #${commandIndex} is "${cmd.method}", not setVertexBuffer. ` +
      "Use get_draw_state and pass a vertex buffer's bufferDataCommandIndex." };
  }
  const slot = (cmd.args && cmd.args[0]) ?? 0;
  const entries = Array.isArray(cmd.bufferData) ? cmd.bufferData : [];
  const entry = entries.find((e) => e && e.entryIndex === slot) || entries[0];
  if (!entry) {
    return { error: "This setVertexBuffer command has no captured bytes (it was outside the " +
      "capture scope, or its buffer was dropped by the size cap)." };
  }
  const bytes = resolvePayloadBytes(entry, resolver);
  if (!bytes) {
    return { error: "Could not resolve the captured vertex bytes for this command." };
  }

  let layout = params.layout || null;
  if (!layout && params.pipelineId != null) {
    const rec = objectsOf(capture)[String(params.pipelineId)];
    const l = rec && rec.descriptor && rec.descriptor.vertex && rec.descriptor.vertex.buffers &&
      rec.descriptor.vertex.buffers[slot];
    if (l) {
      layout = { arrayStride: l.arrayStride, attributes: l.attributes };
    }
  }
  if (!layout) {
    // Find the next draw on the same encoder and borrow its resolved layout.
    const encoderId = cmd.object;
    for (let i = commandIndex + 1; i < commands.length; ++i) {
      const c = commands[i];
      if (!c) {
        continue;
      }
      if (c.object === encoderId && DRAW_METHODS.has(c.method)) {
        const ds = getDrawState(capture, i);
        const vb = ds.vertexBuffers && ds.vertexBuffers.find((v) => v.slot === slot);
        if (vb && vb.layout) {
          layout = vb.layout;
        }
        break;
      }
      if (c.method === "end" && c.object === encoderId) {
        break;
      }
    }
  }
  if (!layout) {
    return { error: "Could not determine the vertex layout. Pass `layout` (from get_draw_state) or `pipelineId`." };
  }

  const decoded = decodeVertexBufferBytes(bytes, layout, params.firstN, params.baseVertex);
  decoded.slot = slot;
  decoded.bufferId = refId(cmd.args && cmd.args[1]);
  const truncated = entry.__truncated || entry.truncated;
  if (truncated) {
    decoded.bufferTruncated = truncated;
  }
  return decoded;
}

// --- Diff two draws --------------------------------------------------------

// Structural diff of the resolved state of two draws (built on getDrawState).
export function diffDraws(capture, cmdA, cmdB) {
  const a = getDrawState(capture, cmdA);
  const b = getDrawState(capture, cmdB);
  if (a.error) {
    return { error: `Draw A: ${a.error}` };
  }
  if (b.error) {
    return { error: `Draw B: ${b.error}` };
  }

  const differences = [];
  const compare = (path, va, vb) => {
    const ja = JSON.stringify(va ?? null);
    const jb = JSON.stringify(vb ?? null);
    if (ja !== jb) {
      differences.push({ field: path, a: va ?? null, b: vb ?? null });
    }
  };

  compare("method", a.method, b.method);
  compare("pipeline.id", a.pipeline && a.pipeline.id, b.pipeline && b.pipeline.id);
  compare("drawArgs", a.drawArgs, b.drawArgs);
  compare("indexBuffer", a.indexBuffer, b.indexBuffer);

  const slots = new Set();
  const byGroup = (arr) => {
    const m = {};
    for (const bg of arr) { m[bg.group] = bg; slots.add(bg.group); }
    return m;
  };
  const aBG = byGroup(a.bindGroups);
  const bBG = byGroup(b.bindGroups);
  for (const g of [...slots].sort((x, y) => x - y)) {
    compare(`bindGroup[${g}].bindGroupId`, aBG[g] && aBG[g].bindGroupId, bBG[g] && bBG[g].bindGroupId);
    compare(`bindGroup[${g}].dynamicOffsets`, aBG[g] && aBG[g].dynamicOffsets, bBG[g] && bBG[g].dynamicOffsets);
  }

  const vbSlots = new Set();
  const bySlot = (arr) => {
    const m = {};
    for (const vb of arr) { m[vb.slot] = vb; vbSlots.add(vb.slot); }
    return m;
  };
  const aVB = bySlot(a.vertexBuffers);
  const bVB = bySlot(b.vertexBuffers);
  for (const s of [...vbSlots].sort((x, y) => x - y)) {
    compare(`vertexBuffer[${s}].bufferId`, aVB[s] && aVB[s].bufferId, bVB[s] && bVB[s].bufferId);
    compare(`vertexBuffer[${s}].offset`, aVB[s] && aVB[s].offset, bVB[s] && bVB[s].offset);
  }

  return { cmdA, cmdB, identical: differences.length === 0, differences };
}
