// MCP server: the tools Claude calls to drive captures and inspect them.
//
// Output discipline: tools return summaries, paginated slices, and decoded
// windows — never raw base64 texture/buffer blobs. Captures are multi-MB and
// would blow out the model's context.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

import {
  summarize,
  analyzePerformance,
  listCommands,
  getObject,
  getShader,
  getDrawState,
  decodeVertexBuffer,
  diffDraws
} from "./analysis.js";
import { REPLAY_PATH } from "./bridge.js";

// The Capture panel's analyses (render graph, frame issues, pixel history,
// overdraw, shader cost, debugger, bottlenecks), bundled from the inspector's
// src/devtools by `npm run build`. Loaded on first use: it's large.
let analysisLib = null;
function loadAnalysis() {
  if (!analysisLib) {
    analysisLib = import("./lib/inspector_analysis.js");
  }
  return analysisLib;
}

// Largest WGSL source returned by get_shader before truncation.
const MAX_SHADER_CHARS = 60000;
// Soft caps for clampResult, so no tool result blows out the model's context.
const MAX_STRING_CHARS = 20000;
const MAX_ARRAY_ITEMS = 1000;

// Defensively bound a tool result before it's serialized: long strings and big
// arrays are truncated with a clear marker rather than returned in full. This
// is a backstop — individual tools already paginate/slice — so a surprising
// large field degrades instead of flooding the context.
function clampResult(value, depth) {
  depth = depth || 0;
  if (typeof value === "string") {
    if (value.length > MAX_STRING_CHARS) {
      return value.slice(0, MAX_STRING_CHARS) + `...[truncated, ${value.length - MAX_STRING_CHARS} more chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_ARRAY_ITEMS).map((v) => clampResult(v, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      out.push(`...[truncated, ${value.length - MAX_ARRAY_ITEMS} more items]`);
    }
    return out;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value)) {
      out[k] = clampResult(value[k], depth + 1);
    }
    return out;
  }
  return value;
}

// Turn a live buffer readback ({ base64, byteLength, ... }) into typed numbers.
function decodeReadback(result, type) {
  if (!result || typeof result.base64 !== "string") {
    return result || { error: "No data returned." };
  }
  const bytes = Buffer.from(result.base64, "base64");
  const out = {
    bufferId: result.bufferId,
    offset: result.offset || 0,
    byteLength: bytes.length,
    type
  };
  if (result.truncated) {
    out.truncated = result.truncated;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = [];
  if (type === "hex") {
    out.hex = bytes.toString("hex");
    return out;
  }
  const sizes = { uint8: 1, uint16: 2, uint32: 4, int32: 4, float32: 4 };
  const step = sizes[type] || 4;
  for (let i = 0; i + step <= bytes.length; i += step) {
    switch (type) {
      case "uint8": values.push(dv.getUint8(i)); break;
      case "uint16": values.push(dv.getUint16(i, true)); break;
      case "uint32": values.push(dv.getUint32(i, true)); break;
      case "int32": values.push(dv.getInt32(i, true)); break;
      default: values.push(dv.getFloat32(i, true)); break;
    }
  }
  out.values = values;
  return out;
}

function _round(v) {
  return (typeof v === "number" && isFinite(v)) ? Math.round(v * 1000) / 1000 : v;
}

// IEEE-754 half (uint16) → float.
function halfToFloat(h) {
  const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 0x1f) {
    return f ? NaN : (s ? -Infinity : Infinity);
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

// Decode a readTexture payload (format, region, bytesPerRow, channels, base64) into a
// model-friendly summary: per-channel min/max/mean, the fraction of "hole" texels (RGB
// all ~0 — the G-buffer clear showing through where no triangle rasterised), and a small
// ASCII luminance view of the spatial pattern. Never echoes raw pixels.
function summarizeTexture(r) {
  if (!r) {
    return { error: "No texture data returned." };
  }
  if (r.error) {
    return { error: r.error };
  }
  if (typeof r.base64 !== "string") {
    return { error: "No pixel data returned." };
  }
  const bytes = Buffer.from(r.base64, "base64");
  const { format, width, height, bytesPerRow } = r;
  const channels = r.channels || 4;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let chBytes, decode;
  if (/16float/.test(format)) {
    chBytes = 2; decode = (o) => halfToFloat(dv.getUint16(o, true));
  } else if (/32float/.test(format)) {
    chBytes = 4; decode = (o) => dv.getFloat32(o, true);
  } else if (/(rgba8|bgra8|rg8|r8|rgb10)/.test(format)) {
    chBytes = 1; decode = (o) => dv.getUint8(o) / 255;
  } else {
    return { format, width, height, error: `No decoder for format "${format}" yet.` };
  }
  const texelBytes = channels * chBytes;
  const bgra = format.startsWith("bgra");
  const px = (x, y) => {
    const base = y * bytesPerRow + x * texelBytes;
    const v = [];
    for (let c = 0; c < channels; c++) {
      v.push(base + c * chBytes + chBytes <= bytes.length ? decode(base + c * chBytes) : 0);
    }
    if (bgra && channels >= 3) { const t = v[0]; v[0] = v[2]; v[2] = t; }
    return v;
  };
  // Per-channel stats over a sampled subset (~20k samples max).
  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / 20000)));
  const mins = new Array(channels).fill(Infinity);
  const maxs = new Array(channels).fill(-Infinity);
  const sums = new Array(channels).fill(0);
  let n = 0, holes = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const v = px(x, y); n++;
      let allZero = true;
      for (let c = 0; c < channels; c++) {
        const val = v[c];
        if (val < mins[c]) { mins[c] = val; }
        if (val > maxs[c]) { maxs[c] = val; }
        sums[c] += val;
        if (c < 3 && Math.abs(val) > 1e-4) { allZero = false; }
      }
      if (allZero) { holes++; }
    }
  }
  const channelStats = [];
  for (let c = 0; c < channels; c++) {
    channelStats.push({ channel: c, min: _round(mins[c]), max: _round(maxs[c]), mean: _round(sums[c] / Math.max(1, n)) });
  }
  // ASCII spatial view (point-sampled luminance), so the model can SEE the pattern.
  const gw = Math.min(width, 72);
  const gh = Math.max(1, Math.min(height, Math.round(gw * height / width / 2)));
  const ramp = " .:-=+*#%@";
  const rows = [];
  for (let gy = 0; gy < gh; gy++) {
    let row = "";
    for (let gx = 0; gx < gw; gx++) {
      const x = Math.min(width - 1, Math.floor((gx + 0.5) * width / gw));
      const y = Math.min(height - 1, Math.floor((gy + 0.5) * height / gh));
      const v = px(x, y);
      let lum = channels >= 3 ? (0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]) : v[0];
      if (!(lum >= 0 && lum <= 1)) {
        lum = (maxs[0] > mins[0]) ? (v[0] - mins[0]) / (maxs[0] - mins[0]) : 0;
      }
      lum = Math.max(0, Math.min(0.9999, lum));
      row += ramp[Math.floor(lum * ramp.length)];
    }
    rows.push(row);
  }
  return {
    format,
    region: { x: r.x, y: r.y, width, height, mipLevel: r.mipLevel, layer: r.layer },
    mipSize: { width: r.mipWidth, height: r.mipHeight },
    sampleType: r.sampleType,
    channels,
    channelStats,
    holeFraction: _round(holes / Math.max(1, n)),
    holeNote: "fraction of sampled texels with RGB all ~0 — for a G-buffer that's the clear value showing through (unrasterised pixels / holes).",
    asciiView: rows
  };
}

export function createMcpServer(deps) {
  const store = deps.store;
  const bridge = deps.bridge;
  const browser = deps.browser;

  const server = new Server(
    { name: "webgpu-inspector", version: deps.version || "0.1.0" },
    { capabilities: { tools: {} } }
  );

  // Resolve a captureId argument to its JSON; falls back to the most recent
  // capture when the argument is omitted.
  function resolveCapture(args) {
    let id = args && args.captureId;
    if (!id) {
      const latest = store.latest();
      if (!latest) {
        throw new Error("No captures available. Use capture_frames or load_capture_file first.");
      }
      id = latest.id;
    }
    const json = store.getJson(id);
    if (!json) {
      throw new Error(`No capture "${id}". Use list_captures to see what is available.`);
    }
    return { id, json };
  }

  // Loaded captures, as the analysis bundle's sessions, by capture id.
  // Captures don't change once stored, so a session is built once.
  const sessions = new Map();
  async function resolveSession(args, key) {
    const { id, json } = resolveCapture(key ? { captureId: args[key] } : args);
    if (!sessions.has(id)) {
      const pending = loadAnalysis().then((lib) =>
        lib.openCapture(json, { get: (payloadId) => store.getPayload(id, payloadId) }));
      sessions.set(id, pending);
      pending.catch(() => sessions.delete(id));
    }
    return { id, session: await sessions.get(id), lib: await loadAnalysis() };
  }

  // Run an analysis on the GPU, in the replay tab of the controlled browser.
  function runReplay(captureId, op, args) {
    const host = `http://localhost:${bridge.port}${REPLAY_PATH}host.html`;
    return browser.runReplay(host, captureId, op, args, bridge.token);
  }

  const captureIdProp = { type: "string", description: "Capture id (default: most recent)." };
  // One captured frame of a multi-frame capture, by position.
  const frameProp = {
    type: "integer",
    minimum: 0,
    description: "Analyze only this captured frame (0 = first; get_capture_summary lists them as frames). " +
      "Default: every captured frame together. Command indices stay the capture's."
  };
  const frameArg = (args) => (Number.isInteger(args.frame) ? args.frame : undefined);

  const tools = [
    {
      name: "launch_browser",
      description: "Launch a new Chrome/Edge instance controlled by this plugin. Every page " +
        "it opens is automatically instrumented with the WebGPU Inspector — no extension and " +
        "no page changes needed. Optionally navigate a first tab to a URL.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Optional URL to open in a first instrumented tab." },
          headless: { type: "boolean", description: "Run headless (default false; WebGPU usually needs headful)." },
          executablePath: { type: "string", description: "Path to the Chrome/Edge binary (auto-detected if omitted)." }
        }
      }
    },
    {
      name: "attach_browser",
      description: "Attach to an already-running Chrome/Edge that was started with " +
        "--remote-debugging-port. New tabs and navigations are instrumented automatically.",
      inputSchema: {
        type: "object",
        properties: {
          browserURL: { type: "string", description: "Debugger URL (default http://localhost:9222)." },
          reloadPages: { type: "boolean", description: "Reload already-open tabs so they get instrumented now (default false)." }
        }
      }
    },
    {
      name: "open_page",
      description: "Open a new instrumented tab in the controlled browser and navigate it to " +
        "a URL. Waits for the page to connect to the bridge and returns it ready to capture.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to open." }
        },
        required: ["url"]
      }
    },
    {
      name: "browser_status",
      description: "Report whether a controlled browser is connected, how it was connected, " +
        "which targets are instrumented, and which pages have connected to the bridge.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "list_pages",
      description: "List browser pages currently connected to the live bridge. " +
        "A page connects after it is instrumented (via launch_browser/open_page) or after " +
        "it calls webgpuInspector.initializeServer() itself.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "screenshot_page",
      description: "Capture a PNG screenshot of an instrumented page and return it as an image. " +
        "This reads the COMPOSITED page — the WebGPU canvas exactly as it was presented — so it " +
        "is the reliable way to SEE what an engine rendered, independent of how it pools/aliases " +
        "its render targets (reading a pooled target back after the frame is unreliable; the " +
        "presented surface is not). Requires a page opened via launch_browser/open_page. Use this " +
        "to visually verify a rendering change, not to inspect intermediate G-buffer contents " +
        "(use read_texture / capture_frames for those).",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to screenshot. Optional when exactly one page is connected." },
          selector: { type: "string", description: "Optional CSS selector to clip the shot to one element (e.g. \"canvas\")." },
          fullPage: { type: "boolean", description: "Capture the full scrollable page instead of just the viewport (default false). Ignored when selector is set." }
        }
      }
    },
    {
      name: "capture_frames",
      description: "Ask a connected page to capture one or more WebGPU frames, then " +
        "return a summary of the resulting capture (command/draw/pass counts, object " +
        "counts, validation errors, flagged issues). Use list_pages first if unsure. " +
        "For a PERFORMANCE analysis, set profilePasses:true (and payloads:\"none\" for a " +
        "light perf-only capture) to measure per-pass GPU time, then call analyze_performance " +
        "— treat a performance request as implying profilePasses:true.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: {
            type: "string",
            description: "Page to capture from. Optional when exactly one page is connected."
          },
          frames: {
            type: "integer",
            description: "Number of frames to capture (default 1).",
            minimum: 1
          },
          maxCaptureSize: {
            type: "integer", minimum: -1,
            description: "Total buffer and texture readback budget in bytes per captured frame. Use -1 for unlimited."
          },
          maxBufferSize: {
            type: "integer",
            description: "Optional cap, in bytes, applied to EVERY captured buffer payload " +
              "(vertex/index/storage/uniform/indirect). Buffers larger than this are truncated " +
              "to the first N bytes (recorded as truncated). Default 64KB. Use -1 to disable."
          },
          maxTextureSize: {
            type: "integer",
            description: "Optional cap, in bytes, on each captured texture's pixel data. Textures " +
              "larger than this are skipped (descriptor still recorded), keeping captures light. " +
              "Default 16MB. Use -1 to capture all texture data."
          },
          passLabel: {
            type: "string",
            description: "Optional: only capture heavy payloads (buffers/textures) for render/" +
              "compute passes whose label matches this regular expression. Greatly shrinks " +
              "captures of large frames by skipping unrelated passes (shadows, IBL, post)."
          },
          passType: {
            type: "string",
            enum: ["render", "compute"],
            description: "Optional: only capture heavy payloads for passes of this type."
          },
          payloads: {
            type: "string",
            enum: ["all", "none", "buffers", "textures"],
            description: "Convenience over maxBufferSize/maxTextureSize for capturing a large frame " +
              "(e.g. a full game world) without a heavy upload. \"none\" records only the command " +
              "list, object graph and validation errors — no buffer/texture bytes — which is the " +
              "fastest way to inspect draw calls, passes and pipeline usage at scale. \"buffers\" or " +
              "\"textures\" keeps only that payload kind. \"all\" (default) keeps both, subject to the " +
              "maxBufferSize/maxTextureSize caps. Explicit maxBufferSize/maxTextureSize override this."
          },
          profilePasses: {
            type: "boolean",
            description: "Inject per-pass GPU timestamp queries so each render/compute pass in the " +
              "capture carries a measured GPU duration (surfaced in get_capture_summary's passes " +
              "breakdown as durationMs, and as frameGpuTimeMs total). Requires the adapter to support " +
              "the \"timestamp-query\" feature (the inspector enables it automatically when available); " +
              "a no-op otherwise. Default false. Pairs well with payloads:\"none\" for a light perf pass."
          }
        }
      }
    },
    {
      name: "list_captures",
      description: "List captures currently available to analyze (both live captures " +
        "and capture files that were explicitly loaded).",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "load_capture_file",
      description: "Load a WebGPU Inspector capture file from disk (a .wgpuc binary saved by " +
        "saveCaptureData() or the DevTools 'Save Capture' action, or a legacy .json capture) " +
        "so it can be analyzed.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the capture file (.wgpuc, or legacy .json)." }
        },
        required: ["path"]
      }
    },
    {
      name: "get_capture_summary",
      description: "Summarize a capture: object counts by type, command counts by method, " +
        "derived render statistics, shader entry points, validation error count, and " +
        "heuristic performance/correctness issues. When the capture was taken with " +
        "profilePasses:true it also includes gpuTiming (per-frame GPU time, slowest pass); " +
        "when taken from a live page it includes frameBudget with a CPU/GPU/vsync bound " +
        "verdict. Also: gpu { vendor, architecture, tileBased } (the adapter the capture was taken on; " +
        "tileBased is true for Apple, Arm Mali, Qualcomm Adreno and PowerVR, null when the adapter " +
        "info doesn't say), canvas (drawing-buffer size, CSS size and devicePixelRatio), timing " +
        "{ reliable, reason } (whether the per-pass timestamps can be ranked at all: on a tile-based GPU " +
        "they overlap), and, for a multi-frame capture, frames: each captured frame's command range, " +
        "pass and draw counts, GPU ms and main render-target resolution, so a change between frames is " +
        "visible. For a focused performance report, use analyze_performance instead.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          frame: frameProp,
          includeMethodCounts: { type: "boolean", description: "Include the per-method command counts map (default true)." },
          includePasses: { type: "boolean", description: "Include the per-pass breakdown (label, command range, draw/dispatch/bind counts) grouped by render/compute pass (default true)." },
          includeIssues: { type: "boolean", description: "Include heuristic performance/correctness issues (default true)." }
        }
      }
    },
    {
      name: "analyze_performance",
      description: "Diagnose a capture's performance and return concrete improvement suggestions. " +
        "Reports the frame budget and a CPU- / GPU- / vsync-bound verdict (needs a live capture for " +
        "CPU/refresh context and profilePasses:true for GPU time), render passes ranked by GPU time " +
        "(or fill workload when untimed) each annotated with render-target size/format/MSAA, blend " +
        "usage, fragment-shader complexity, and a likely bottleneck (fillrate/ROP vs fragment-ALU), " +
        "plus heuristic issues and ranked suggestions. Passes are listed in rank order with their " +
        "executionIndex (GPU submit order) and resolutionScale (target width / canvas width). When the " +
        "per-pass timestamps are not reliable (timing.reliable false: overlapping pass spans, as on " +
        "Apple and other tile-based GPUs, or quantized timestamps) passes are ranked by modeled fill " +
        "workload instead of GPU ms and rankedBy says so. Best paired with a capture taken via " +
        "capture_frames({ profilePasses: true, payloads: \"none\" }).",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          frame: frameProp
        }
      }
    },
    {
      name: "get_commands",
      description: "Return a paginated, base64-stripped slice of a capture's command list. " +
        "Each entry has its index, method, pass number, object, and arguments.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          offset: { type: "integer", description: "Start index into the (filtered) list.", minimum: 0 },
          limit: { type: "integer", description: "Max entries to return (default 50, max 500).", minimum: 1 },
          method: { type: "string", description: "Optional: only commands with this method name." },
          passLabel: { type: "string", description: "Optional regex: only commands inside a render/compute pass whose label matches." }
        }
      }
    },
    {
      name: "get_object",
      description: "Return one GPU object record from a capture (descriptor, label, " +
        "stacktrace), with base64 payloads omitted.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          objectId: { type: "integer", description: "Numeric object id." }
        },
        required: ["objectId"]
      }
    },
    {
      name: "get_shader",
      description: "Return the WGSL source code of a ShaderModule object in a capture.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          objectId: { type: "integer", description: "Numeric id of the ShaderModule object." }
        },
        required: ["objectId"]
      }
    },
    {
      name: "get_validation_errors",
      description: "Return the WebGPU validation errors recorded during a capture.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." }
        }
      }
    },
    {
      name: "get_draw_state",
      description: "Resolve the full GPU state for a draw/dispatch command: the bound pipeline " +
        "(and its vertex layout), bind groups per slot (with resource ids), vertex buffers per " +
        "slot (each with the command index that captured its bytes), the index buffer, and draw " +
        "params. Use this to diagnose what a specific draw actually read.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          commandIndex: { type: "integer", description: "Index of a draw*/dispatch* command (see get_commands).", minimum: 0 }
        },
        required: ["commandIndex"]
      }
    },
    {
      name: "decode_vertex_buffer",
      description: "Decode the first N vertices of a captured vertex buffer into per-attribute " +
        "numbers, so you can read e.g. 'attribute @location(2) (uv) = (0,0)' directly. Pass the " +
        "bufferDataCommandIndex from get_draw_state (a setVertexBuffer command); the vertex layout " +
        "is taken from the draw's pipeline automatically (or pass `layout`/`pipelineId`).",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          commandIndex: { type: "integer", description: "Index of the setVertexBuffer command (vertexBuffers[].bufferDataCommandIndex from get_draw_state).", minimum: 0 },
          firstN: { type: "integer", description: "Number of vertices to decode (default 8).", minimum: 1 },
          baseVertex: { type: "integer", description: "First vertex to decode from (default 0)." },
          pipelineId: { type: "integer", description: "Optional: pipeline object id to derive the layout from." },
          layout: {
            type: "object",
            description: "Optional explicit GPUVertexBufferLayout { arrayStride, attributes:[{shaderLocation, format, offset}] }."
          }
        },
        required: ["commandIndex"]
      }
    },
    {
      name: "diff_draws",
      description: "Structurally diff the resolved state (pipeline, bind groups, vertex/index " +
        "bindings, draw params) of two draw commands — useful when a working draw and a broken " +
        "draw share a pipeline and the difference must be in bound resources.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: { type: "string", description: "Capture id (default: most recent)." },
          cmdA: { type: "integer", description: "Command index of the first draw.", minimum: 0 },
          cmdB: { type: "integer", description: "Command index of the second draw.", minimum: 0 }
        },
        required: ["cmdA", "cmdB"]
      }
    },
    {
      name: "read_buffer",
      description: "Read the current contents of a live GPU buffer on a connected page, without " +
        "taking a full capture. The inspector copies the buffer to a readback buffer, maps it, and " +
        "returns the bytes decoded as the requested type. The source buffer must have been created " +
        "with COPY_SRC usage (buffers created while a capture is armed are given COPY_SRC).",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to read from. Optional when exactly one page is connected." },
          bufferId: { type: "integer", description: "Numeric id of the GPU Buffer object to read." },
          offset: { type: "integer", description: "Byte offset to start reading at (default 0).", minimum: 0 },
          size: { type: "integer", description: "Number of bytes to read (default: to end of buffer, capped).", minimum: 1 },
          type: {
            type: "string",
            enum: ["uint8", "uint16", "uint32", "int32", "float32", "hex"],
            description: "How to decode the returned bytes (default float32)."
          }
        },
        required: ["bufferId"]
      }
    },
    {
      name: "read_texture",
      description: "Read a region of a live GPU texture / render target (G-buffer attachment, depth, " +
        "canvas) on a connected page, without taking a full capture. Copies the texture to a readback " +
        "buffer, decodes per its format, and returns per-channel min/max/mean, the fraction of " +
        "unrasterised 'hole' texels (RGB all ~0 = the clear value showing through), and a small ASCII " +
        "luminance view of the spatial pattern — never raw pixels. Pass a Texture id OR a TextureView " +
        "id (a render pass attachment is a TextureView — it is resolved to its source texture " +
        "automatically, so no get_object round-trip is needed). The texture must have COPY_SRC, which " +
        "the inspector adds to every texture while a capture is armed. Note: reading an engine's POOLED " +
        "render target after the frame can be unreliable (the pool may have recycled it); to see the " +
        "final image use screenshot_page instead.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to read from. Optional when exactly one page is connected." },
          textureId: { type: "integer", description: "Numeric id of the GPU Texture OR TextureView object to read (a view is resolved to its texture)." },
          mipLevel: { type: "integer", description: "Mip level (default 0).", minimum: 0 },
          layer: { type: "integer", description: "Array layer / depth slice (default 0).", minimum: 0 },
          x: { type: "integer", description: "Region origin x (default 0).", minimum: 0 },
          y: { type: "integer", description: "Region origin y (default 0).", minimum: 0 },
          width: { type: "integer", description: "Region width (default: to the right edge, capped 1024).", minimum: 1 },
          height: { type: "integer", description: "Region height (default: to the bottom edge, capped 1024).", minimum: 1 }
        },
        required: ["textureId"]
      }
    },
    {
      name: "get_frame_stats",
      description: "Sample a live page's frame-health metrics over a short window (without taking a " +
        "capture) and return aggregates: frame rate (fps), average and worst frame time, dropped " +
        "frames, CPU submit time (main-thread cost per frame), the estimated display refresh interval, " +
        "and a CPU-vs-GPU/vsync bound verdict. Use this to tell whether a page is dropping frames and " +
        "whether it's CPU/main-thread bound. Per-pass GPU time is not measured live, so a non-CPU verdict " +
        "reads \"GPU/vsync\" — take a capture with profilePasses:true to measure it. What is measured " +
        "live, without timestamp queries, is gpuLatencyMs { mean, p50, p90 }: the time from each frame's " +
        "last queue.submit() to queue.onSubmittedWorkDone() resolving. It is not capped by vsync and " +
        "includes the GPU-process round trip, so it is an upper bound on the frame's GPU time (compare " +
        "it between runs rather than reading it as GPU ms); frameIntervalMs has the same statistics for " +
        "the frame interval. Requires the page's rendering loop to use requestAnimationFrame.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to sample. Optional when exactly one page is connected." },
          durationMs: { type: "integer", description: "Sampling window in milliseconds (default 1000, clamped 100–10000).", minimum: 100, maximum: 10000 }
        }
      }
    },
    {
      name: "ablate_passes",
      description: "Measure what render passes cost ON THE DEVICE, without timestamp queries, by turning " +
        "part of a pass off on the live page and seeing how much faster the frame gets. Use it where " +
        "per-pass timestamps can't be trusted (Apple and other tile-based GPUs, where pass timestamps " +
        "overlap). For the pass selected by label (or, with no pass given, every labeled render pass in " +
        "turn) it measures two modes against the unmodified page, interleaved in alternating blocks so " +
        "drift cancels: \"scissor\" gives the pass a 1x1 scissor rect (its fragment cost goes; vertex " +
        "work, loads and stores stay) and \"skip-draws\" drops its draw calls (only its attachment " +
        "loads/stores and fixed overhead stay). Each pass gets a classification: fragment-bound " +
        "(scissoring saves most of what dropping the draws saves), geometry-bound (dropping the draws " +
        "helps, scissoring doesn't), mixed, or bandwidth/fixed (neither helps: what the pass costs is " +
        "its load/store, or it is cheap). Two metrics are reported per mode, as baseline, ablated and " +
        "saved (baseline - ablated median, with noiseMs, the threshold it has to exceed, and significant): frameIntervalMs, which vsync caps " +
        "(a page already at its refresh rate shows no change), and gpuLatencyMs (last queue.submit() to " +
        "onSubmittedWorkDone()), which vsync does not cap — that is why both are given; vsyncCapped " +
        "says when only the latency can move. The page renders WRONG IMAGES while this runs (a pass's " +
        "output is missing) and is restored when it ends, fails, or the page disconnects. A run takes " +
        "about 5 seconds per pass at 60 fps with the defaults. Removing a pass's output can change what " +
        "later passes cost, so read a saving as the pass plus its downstream effect.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to measure. Optional when exactly one page is connected." },
          pass: {
            type: "string",
            description: "Render pass label: an exact label if a pass has it, otherwise a regular expression; " +
              "every pass it matches is ablated together as one. Default: each labeled render pass in turn."
          },
          modes: {
            type: "array",
            items: { type: "string", enum: ["scissor", "skip-draws"] },
            description: "Default both, which the classification needs."
          },
          frames: { type: "integer", description: "Frames measured per mode, and as many of baseline (default 60).", minimum: 4, maximum: 600 },
          warmupFrames: { type: "integer", description: "Frames rendered first, unmeasured (default 20).", minimum: 0, maximum: 600 },
          blockFrames: { type: "integer", description: "Frames per interleaved baseline/ablated block (default 10); 3 more are skipped at the start of each block.", minimum: 2 },
          maxPasses: { type: "integer", description: "With no pass given: ablate at most this many labeled passes (default 12).", minimum: 1, maximum: 64 }
        }
      }
    },
    {
      name: "get_render_graph",
      description: "The capture's render graph: its passes in GPU execution order (command buffers in " +
        "submit() order), what each reads and writes, which passes each depends on, the critical path, " +
        "resources read before anything in the capture wrote them, and dependency findings (results " +
        "nothing reads, results overwritten before being read, reads of discarded attachments, MSAA " +
        "stores, mergeable passes, reopened targets, copy-through passes). Each render pass lists its " +
        "attachments with the raw loadOp/storeOp, format, size, sampleCount, resolve flag and the bytes " +
        "it loads and stores (pixels x bytes per pixel x samples), plus its resolutionScale (target " +
        "width / canvas width); bandwidth totals them for the frame, in bytes and in full-screen " +
        "equivalents of the canvas, with the count and list of full-screen passes. That bandwidth model " +
        "is deterministic, which makes it the first thing to read on a tile-based GPU (gpu.tileBased), " +
        "where every load and store is a copy and the bandwidth findings are raised one severity level. " +
        "Findings carry bytes and details (for mergeable-passes: the pair, bytes saved and which passes " +
        "in between would have to move; for reopened-target: the reload bytes and the reason).",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          frame: frameProp,
          includeResources: { type: "boolean", description: "Include the per-resource lifetime list (default true)." }
        }
      }
    },
    {
      name: "get_frame_issues",
      description: "The Frame Issues report: performance and correctness rules checked over the capture " +
        "(pipelines created mid-frame, per-frame resource and bind group creation, fragmented writeBuffer " +
        "calls, redundant state, tiny draws, small dispatches, empty passes, unread results, mergeable " +
        "passes, reopened targets, copy-through passes, and the hidden-surface-removal rules " +
        "opaque-after-alpha-test, discard-in-opaque-pass and bound-never-written), most severe first, " +
        "each with the command indices it flags. On a tile-based GPU (gpu.tileBased) the bandwidth and " +
        "hidden-surface-removal rules are raised one severity level.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          frame: frameProp,
          severity: { type: "string", enum: ["high", "medium", "low", "info"], description: "Only findings at least this severe." },
          rule: { type: "string", description: "Only findings of this rule (the result's rules lists them)." },
          limit: { type: "integer", description: "Max findings (default 100).", minimum: 1 }
        }
      }
    },
    {
      name: "get_pixel_history",
      description: "Everything that touched one pixel of a texture during the frame: the clears and loads, " +
        "then every fragment of every draw covering the pixel, with its fate (written, depth-failed, " +
        "stencil-failed, discarded, scissor-failed, ...), the fragment shader's output, the depth test's " +
        "values, and the pixel's value after each event. Simulated on the CPU by interpreting the frame's " +
        "shaders; indirect draws and render bundles aren't simulated. Needs a capture with buffer payloads.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          textureId: { type: "integer", description: "Texture or TextureView id (a render pass attachment)." },
          x: { type: "integer", minimum: 0 },
          y: { type: "integer", minimum: 0 },
          limit: { type: "integer", description: "Max events (default 200).", minimum: 1 }
        },
        required: ["textureId", "x", "y"]
      }
    },
    {
      name: "get_overdraw",
      description: "Overdraw of a render target: how many fragments the frame's draws rasterize per pixel " +
        "(before depth and stencil tests), as statistics, a histogram, the hottest region and a coarse " +
        "text heat map. Uses a GPU replay in the controlled browser when one is running (fast, and covers " +
        "indirect draws), otherwise a CPU rasterization.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          textureId: { type: "integer", description: "Texture or TextureView id of the render target." },
          method: { type: "string", enum: ["auto", "gpu", "cpu"], description: "Default auto: GPU when a browser is connected." }
        },
        required: ["textureId"]
      }
    },
    {
      name: "get_shader_flame_graph",
      description: "The shader flame graph as a ranked list. Without shaderModuleId: the frame's cost by " +
        "pass, pipeline, shader stage and statement, in measured GPU ms when the capture has pass timings " +
        "(profilePasses) and modeled op units otherwise; measureDrawTimes replays every draw with timestamp " +
        "queries in the controlled browser so each draw's share is measured. With shaderModuleId: one " +
        "shader's modeled cost per invocation, by entry point and statement.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          shaderModuleId: { type: "integer", description: "Optional: one ShaderModule's cost instead of the frame's." },
          entryPoint: { type: "string", description: "With shaderModuleId: only this entry point." },
          perDraw: { type: "boolean", description: "Frame view: one entry per draw instead of per pipeline." },
          measureDrawTimes: { type: "boolean", description: "Frame view: measure each draw's GPU time by replay (needs launch_browser)." },
          limit: { type: "integer", description: "Max entries (default 40).", minimum: 1 }
        }
      }
    },
    {
      name: "measure_shader_cost",
      description: "Measure what each statement of one draw's or dispatch's shader costs on the GPU: the " +
        "command is replayed with timestamp queries in the controlled browser, with the shader cut short " +
        "after each statement, and the time differences attributed to statements (loops include their " +
        "bodies). Needs launch_browser and a GPU with timestamp-query.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          commandIndex: { type: "integer", description: "Index of a draw* or dispatch* command.", minimum: 0 },
          stage: { type: "string", enum: ["vertex", "fragment", "compute"], description: "Default: fragment for draws, compute for dispatches." },
          entryPoint: { type: "string", description: "Optional entry point name." }
        },
        required: ["commandIndex"]
      }
    },
    {
      name: "debug_shader",
      description: "Run one shader invocation of a captured draw or dispatch on the CPU interpreter, with " +
        "the captured buffers and textures bound: returns its inputs, its outputs (or whether the fragment " +
        "was discarded) and, for any variables named in watch, a trace of their values line by line. " +
        "Vertex: pass vertexIndex. Fragment: pass the pixel x, y (the draw is rasterized there and the " +
        "2x2 quad run, so derivatives work). Compute: pass invocation, a global invocation id. Needs a " +
        "capture with buffer (and texture) payloads.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          commandIndex: { type: "integer", description: "Index of a draw or dispatchWorkgroups command.", minimum: 0 },
          stage: { type: "string", enum: ["vertex", "fragment", "compute"], description: "Default: compute for dispatches; fragment when x/y are given; else vertex." },
          vertexIndex: { type: "integer", minimum: 0 },
          instance: { type: "integer", minimum: 0 },
          x: { type: "integer", minimum: 0 },
          y: { type: "integer", minimum: 0 },
          primitive: { type: "integer", description: "Fragment: pick this primitive when several cover the pixel.", minimum: 0 },
          invocation: { type: "array", items: { type: "integer" }, description: "Compute: global invocation id [x, y, z]." },
          watch: { type: "array", items: { type: "string" }, description: "Variable names to trace." },
          maxTrace: { type: "integer", description: "Max trace rows (default 200).", minimum: 1 }
        },
        required: ["commandIndex"]
      }
    },
    {
      name: "get_bottlenecks",
      description: "The GPU Bottlenecks report: per pass, GPU time and share (with profilePasses), draws, " +
        "primitives, rasterized and depth/stencil-surviving fragments, overdraw, pixels per primitive, " +
        "rejection rate and target formats, with a verdict per pass and ranked findings (tiny triangles, " +
        "high overdraw, fragments shaded then rejected, heavy render targets, heavy compute). The fragment " +
        "counts are measured by GPU replay when a browser is running (launch_browser). Each render pass " +
        "also has hiddenSurfaceRemoval: the share of its draws (and, when measured, of its rasterized " +
        "fragments) whose fragment shader can discard or write frag_depth (found in the shader's syntax " +
        "tree, from the entry point) or whose pipeline uses alpha-to-coverage — draws a tile-based GPU " +
        "can't skip when hidden — with the findings opaque-after-alpha-test, discard-in-opaque-pass and " +
        "bound-never-written. When the per-pass timestamps are not reliable (timing.reliable false) " +
        "passes are weighed by modeled workload (workloadShare) instead of GPU ms and rankedBy says so.",
      inputSchema: {
        type: "object",
        properties: {
          captureId: captureIdProp,
          frame: frameProp,
          measure: { type: "boolean", description: "Measure fragment counts on the GPU (default: when a browser is connected)." }
        }
      }
    },
    {
      name: "compare_captures",
      description: "Compare two captures, e.g. before and after a change: GPU time (with profilePasses), " +
        "passes added, removed or changed in draws and GPU time, command and object count changes, " +
        "shaders whose code changed, and Frame Issues rule counts. Also the modeled bandwidth: the " +
        "change in bytes loaded, stored and copied and in full-screen equivalents for the frame, and per " +
        "pass (bandwidthBytes) — a comparison that needs no timings.",
      inputSchema: {
        type: "object",
        properties: {
          captureA: { type: "string", description: "The baseline capture id." },
          captureB: { type: "string", description: "The capture to compare against it (default: most recent)." }
        },
        required: ["captureA"]
      }
    },
    {
      name: "replace_shader",
      description: "Replace a live shader module's WGSL on a connected page, as the Inspect panel's shader " +
        "editor does: the module and every pipeline using it are re-created, and the page renders with " +
        "them from its next frame, so the effect can be checked with screenshot_page or a new capture. " +
        "Returns the validation errors, if any. Shader module ids are the same in captures and the live " +
        "page (get_shader returns the captured code). Undo with restore_shader.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to edit. Optional when exactly one page is connected." },
          shaderId: { type: "integer", description: "ShaderModule object id." },
          code: { type: "string", description: "The complete new WGSL source." }
        },
        required: ["shaderId", "code"]
      }
    },
    {
      name: "restore_shader",
      description: "Undo replace_shader: the live page goes back to the shader module's original code and pipelines.",
      inputSchema: {
        type: "object",
        properties: {
          pageId: { type: "string", description: "Page to edit. Optional when exactly one page is connected." },
          shaderId: { type: "integer", description: "ShaderModule object id." }
        },
        required: ["shaderId"]
      }
    }
  ];

  const handlers = {
    launch_browser: async (args) => {
      const result = await browser.launch({
        url: args.url,
        headless: args.headless,
        executablePath: args.executablePath
      });
      const out = { browser: browser.status() };
      if (result.opened && result.opened.instanceId) {
        out.targetUrl = result.opened.url;
        out.openedPage = await bridge.waitForPage(result.opened.instanceId, 20000);
        if (!out.openedPage) {
          out.note = "The tab opened but did not connect to the bridge within 20s. " +
            "It may not use WebGPU yet, or it created WebGPU objects before the page finished loading.";
        }
      }
      return out;
    },

    attach_browser: async (args) => {
      const status = await browser.attach({
        browserURL: args.browserURL,
        reloadPages: args.reloadPages
      });
      return { browser: status, pages: bridge.listPages() };
    },

    open_page: async (args) => {
      if (!args || !args.url) {
        throw new Error("url is required.");
      }
      const opened = await browser.openPage(args.url);
      const page = await bridge.waitForPage(opened.instanceId, 20000);
      return {
        targetUrl: opened.url,
        openedPage: page,
        note: page
          ? undefined
          : "The tab opened but did not connect to the bridge within 20s. It may not " +
            "use WebGPU, or there may be an error in the page console."
      };
    },

    browser_status: async () => ({
      browser: browser.status(),
      pages: bridge.listPages()
    }),

    list_pages: async () => ({
      bridgeListening: bridge.isListening(),
      pages: bridge.listPages()
    }),

    screenshot_page: async (args) => {
      const instanceId = bridge.pageInstanceId(args.pageId);
      // instanceId may be null for a single CDP page the bridge hasn't correlated;
      // browser.screenshot falls back to the sole instrumented page in that case.
      const shot = await browser.screenshot(instanceId, {
        selector: args.selector,
        fullPage: args.fullPage
      });
      const meta = {
        url: shot.url,
        mimeType: shot.mimeType,
        byteLength: shot.byteLength,
        selector: shot.selector,
        viewport: shot.viewport
      };
      return {
        __mcpContent: [
          { type: "image", data: shot.base64, mimeType: shot.mimeType },
          { type: "text", text: JSON.stringify(meta, null, 2) }
        ]
      };
    },

    capture_frames: async (args) => {
      // Translate the `payloads` convenience onto the per-kind size caps. A cap
      // of 0 means "keep no bytes of this kind" (buffers truncate to 0, textures
      // are skipped). An explicit maxBufferSize/maxTextureSize always wins.
      let maxBufferSize = args.maxBufferSize;
      let maxTextureSize = args.maxTextureSize;
      if (args.payloads && args.payloads !== "all") {
        const keepBuffers = args.payloads === "buffers";
        const keepTextures = args.payloads === "textures";
        if (maxBufferSize === undefined) {
          maxBufferSize = keepBuffers ? -1 : 0;
        }
        if (maxTextureSize === undefined) {
          maxTextureSize = keepTextures ? -1 : 0;
        }
      }
      const meta = await bridge.requestCapture({
        pageId: args.pageId,
        frames: args.frames,
        maxCaptureSize: args.maxCaptureSize,
        maxBufferSize,
        maxTextureSize,
        passLabel: args.passLabel,
        passType: args.passType,
        captureTimestamps: !!args.profilePasses
      });
      const json = store.getJson(meta.id);
      return { captureId: meta.id, summary: summarize(json) };
    },

    list_captures: async () => ({ captures: store.list() }),

    load_capture_file: async (args) => {
      if (!args || !args.path) {
        throw new Error("path is required.");
      }
      const meta = await store.addFile(args.path);
      const json = store.getJson(meta.id);
      return { captureId: meta.id, summary: summarize(json) };
    },

    get_capture_summary: async (args) => {
      const { id, json } = resolveCapture(args);
      return {
        captureId: id,
        summary: summarize(json, {
          includeMethodCounts: args.includeMethodCounts,
          includePasses: args.includePasses,
          includeIssues: args.includeIssues,
          frame: frameArg(args)
        })
      };
    },

    analyze_performance: async (args) => {
      const { id, json } = resolveCapture(args);
      return { captureId: id, performance: analyzePerformance(json, { frame: frameArg(args) }) };
    },

    get_commands: async (args) => {
      const { id, json } = resolveCapture(args);
      return {
        captureId: id,
        ...listCommands(json, {
          offset: args.offset,
          limit: args.limit,
          method: args.method,
          passLabel: args.passLabel
        })
      };
    },

    get_draw_state: async (args) => {
      const { id, json } = resolveCapture(args);
      return { captureId: id, drawState: getDrawState(json, args.commandIndex | 0) };
    },

    decode_vertex_buffer: async (args) => {
      const { id, json } = resolveCapture(args);
      const resolver = (payloadId) => store.getPayload(id, payloadId);
      const decoded = decodeVertexBuffer(json, {
        commandIndex: args.commandIndex | 0,
        firstN: args.firstN,
        baseVertex: args.baseVertex,
        pipelineId: args.pipelineId,
        layout: args.layout
      }, resolver);
      return { captureId: id, ...decoded };
    },

    diff_draws: async (args) => {
      const { id, json } = resolveCapture(args);
      return { captureId: id, ...diffDraws(json, args.cmdA | 0, args.cmdB | 0) };
    },

    read_buffer: async (args) => {
      const result = await bridge.requestRead({
        pageId: args.pageId,
        bufferId: args.bufferId,
        offset: args.offset,
        size: args.size
      });
      return decodeReadback(result, args.type || "float32");
    },

    read_texture: async (args) => {
      const result = await bridge.requestReadTexture({
        pageId: args.pageId,
        textureId: args.textureId,
        mipLevel: args.mipLevel,
        layer: args.layer,
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height
      });
      return summarizeTexture(result);
    },

    get_frame_stats: async (args) => {
      return await bridge.requestFrameStats({
        pageId: args.pageId,
        durationMs: args.durationMs
      });
    },

    ablate_passes: async (args) => {
      const result = await bridge.requestAblatePasses({
        pageId: args.pageId,
        pass: args.pass,
        modes: args.modes,
        frames: args.frames,
        warmupFrames: args.warmupFrames,
        blockFrames: args.blockFrames,
        maxPasses: args.maxPasses
      });
      // The bridge message's envelope is not part of the result.
      delete result.type;
      delete result.requestId;
      return result;
    },

    get_render_graph: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      return { captureId: id, ...lib.getRenderGraph(session, { includeResources: args.includeResources !== false, frame: frameArg(args) }) };
    },

    get_frame_issues: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      return { captureId: id, ...lib.getFrameIssues(session, { severity: args.severity, rule: args.rule, limit: args.limit, frame: frameArg(args) }) };
    },

    get_pixel_history: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      return { captureId: id, ...lib.getPixelHistory(session, { textureId: args.textureId, x: args.x | 0, y: args.y | 0, limit: args.limit }) };
    },

    get_overdraw: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      const method = args.method || "auto";
      if (method === "gpu" || (method === "auto" && browser.isConnected())) {
        try {
          return { captureId: id, ...(await runReplay(id, "overdraw", { textureId: args.textureId })) };
        } catch (e) {
          if (method === "gpu") {
            throw e;
          }
          const cpu = lib.getOverdraw(session, { textureId: args.textureId });
          cpu.notes = [`The GPU replay failed (${e.message}), so this is the CPU rasterization.`, ...(cpu.notes || [])];
          return { captureId: id, ...cpu };
        }
      }
      return { captureId: id, ...lib.getOverdraw(session, { textureId: args.textureId }) };
    },

    get_shader_flame_graph: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      const options = { shaderModuleId: args.shaderModuleId, entryPoint: args.entryPoint, perDraw: !!args.perDraw, limit: args.limit };
      if (args.measureDrawTimes && args.shaderModuleId === undefined) {
        return { captureId: id, ...(await runReplay(id, "flameGraphTimed", options)) };
      }
      return { captureId: id, ...lib.getShaderFlameGraph(session, options) };
    },

    measure_shader_cost: async (args) => {
      const { id } = resolveCapture(args);
      return {
        captureId: id,
        ...(await runReplay(id, "shaderCost", { commandIndex: args.commandIndex | 0, stage: args.stage, entryPoint: args.entryPoint }))
      };
    },

    debug_shader: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      return { captureId: id, ...lib.debugShader(session, args) };
    },

    get_bottlenecks: async (args) => {
      const { id, session, lib } = await resolveSession(args);
      const measure = args.measure ?? browser.isConnected();
      if (measure) {
        return { captureId: id, ...(await runReplay(id, "bottlenecks", { frame: frameArg(args) })) };
      }
      return { captureId: id, ...(await lib.getBottlenecks(session, null, { frame: frameArg(args) })) };
    },

    compare_captures: async (args) => {
      const a = await resolveSession(args, "captureA");
      const b = await resolveSession(args, "captureB");
      return { captureA: a.id, captureB: b.id, ...a.lib.compareCaptures(a.session, b.session) };
    },

    replace_shader: async (args) => {
      if (typeof args.code !== "string" || !args.code) {
        throw new Error("code is required.");
      }
      const result = await bridge.requestShaderEdit({ pageId: args.pageId, shaderId: args.shaderId, code: args.code });
      const errors = result.errors || [];
      return {
        shaderId: args.shaderId,
        replaced: errors.length === 0,
        pipelinesRecreated: result.pipelines,
        validationErrors: errors,
        note: errors.length
          ? "The new code has errors, so the page may render wrongly or not at all. Fix it and replace again, or restore_shader."
          : "The page renders with the new code from its next frame. restore_shader undoes it."
      };
    },

    restore_shader: async (args) => {
      await bridge.requestShaderEdit({ pageId: args.pageId, shaderId: args.shaderId, restore: true });
      return { shaderId: args.shaderId, restored: true };
    },

    get_object: async (args) => {
      const { id, json } = resolveCapture(args);
      const obj = getObject(json, args.objectId);
      if (!obj) {
        throw new Error(`No object #${args.objectId} in capture ${id}.`);
      }
      return { captureId: id, object: obj };
    },

    get_shader: async (args) => {
      const { id, json } = resolveCapture(args);
      const shader = getShader(json, args.objectId);
      if (typeof shader.code === "string" && shader.code.length > MAX_SHADER_CHARS) {
        shader.codeTruncated = { totalChars: shader.code.length, returnedChars: MAX_SHADER_CHARS };
        shader.code = shader.code.slice(0, MAX_SHADER_CHARS) + `\n...[truncated, ${shader.code.length - MAX_SHADER_CHARS} more chars]`;
      }
      return { captureId: id, ...shader };
    },

    get_validation_errors: async (args) => {
      const { id, json } = resolveCapture(args);
      return {
        captureId: id,
        validationErrors: Array.isArray(json.validationErrors) ? json.validationErrors : []
      };
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments || {};
    const handler = handlers[name];
    if (!handler) {
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true
      };
    }
    try {
      const result = await handler(args);
      // A handler may return raw MCP content items (e.g. an image screenshot)
      // that must not be JSON-stringified. Pass those through verbatim.
      if (result && Array.isArray(result.__mcpContent)) {
        return { content: result.__mcpContent };
      }
      const clamped = typeof result === "string" ? result : clampResult(result);
      const text = typeof clamped === "string"
        ? clamped
        : JSON.stringify(clamped, null, 2);
      return { content: [{ type: "text", text }] };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e && e.message ? e.message : String(e)}` }],
        isError: true
      };
    }
  });

  return server;
}
