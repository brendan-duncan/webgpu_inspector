/**
 * Small, dependency-light models over a capture that several analyses share:
 *
 *   executionOrder      the frame's commands in the order the GPU runs them
 *   format bytes        bytes per pixel of every renderable texture format
 *   GPU class           whether the capture's adapter is a tile-based GPU
 *   canvas              the canvas the frame presents to (size, CSS size, DPR)
 *   timing reliability  whether per-pass timestamps can be ranked at all
 *   frames              where each captured frame starts in the command list
 *
 * Everything here works on plain data (the capture's metadata JSON, command
 * records, adapter info strings), so the Capture panel, the headless analyses
 * and the plugin's server all use the same code: this module is also built on
 * its own into claude-plugin/server/lib/capture_model.js.
 *
 * DOM-free: nothing here may touch document or window.
 */
import { TextureFormatInfo } from "../utils/texture_format_info.js";

const DRAW_METHODS = new Set(["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]);
const DISPATCH_METHODS = new Set(["dispatchWorkgroups", "dispatchWorkgroupsIndirect"]);
const TRANSFER_METHODS = new Set(["copyBufferToBuffer", "copyBufferToTexture", "copyTextureToBuffer",
  "copyTextureToTexture", "clearBuffer", "resolveQuerySet"]);
const HOST_WRITE_METHODS = new Set(["writeBuffer", "writeTexture", "copyExternalImageToTexture"]);
const ENCODER_METHODS = new Set(["finish", "pushDebugGroup", "popDebugGroup", "insertDebugMarker"]);

function _idOf(value) {
  return value && typeof value === "object" ? value.__id : value;
}

// ---------------------------------------------------------------------------
// Execution order
// ---------------------------------------------------------------------------

/**
 * The frame's commands in the order the GPU executes them: queue writes where
 * they were issued, and each command encoder's commands at the submit() that
 * carries its command buffer. Encoders that were never submitted within the
 * capture follow at the end.
 *
 * Command records normally name the interface they were called on (`class`).
 * A capture loaded from a file by an older build has no `class`; it is then
 * inferred from the method and from which object the command was called on.
 * @returns {Array<{command:Object, index:number}>}
 */
export function executionOrder(commands, warn) {
  const passToEncoder = new Map();
  const encoderCommands = new Map();
  const commandBufferToEncoder = new Map();
  const submitted = new Set();
  const ordered = [];
  let sawSubmit = false;

  const segment = (encoderId) => {
    let list = encoderCommands.get(encoderId);
    if (!list) {
      list = [];
      encoderCommands.set(encoderId, list);
    }
    return list;
  };

  const classOf = (command, objectId) => {
    if (command.class) {
      return command.class;
    }
    const method = command.method;
    if (method === "submit" || HOST_WRITE_METHODS.has(method)) {
      return "GPUQueue";
    }
    if (passToEncoder.has(objectId)) {
      return "GPURenderPassEncoder";
    }
    if (encoderCommands.has(objectId) && (TRANSFER_METHODS.has(method) || ENCODER_METHODS.has(method))) {
      return "GPUCommandEncoder";
    }
    return undefined;
  };

  for (let index = 0; index < commands.length; ++index) {
    const command = commands[index];
    if (!command) {
      continue;
    }
    const method = command.method;
    const objectId = _idOf(command.object);
    const resultId = _idOf(command.result);
    const entry = { command, index };

    if (method === "createCommandEncoder") {
      segment(resultId);
      continue;
    }
    if (method === "beginRenderPass" || method === "beginComputePass") {
      passToEncoder.set(resultId, objectId);
      segment(objectId).push(entry);
      continue;
    }
    const cls = classOf(command, objectId);
    if (cls === "GPURenderPassEncoder" || cls === "GPUComputePassEncoder") {
      const encoderId = passToEncoder.get(objectId);
      if (encoderId !== undefined) {
        segment(encoderId).push(entry);
      } else {
        ordered.push(entry);
      }
    } else if (cls === "GPUCommandEncoder") {
      if (method === "finish") {
        commandBufferToEncoder.set(resultId, objectId);
      } else {
        segment(objectId).push(entry);
      }
    } else if (cls === "GPUQueue") {
      if (method === "submit") {
        sawSubmit = true;
        for (const ref of command.args?.[0] ?? []) {
          const encoderId = commandBufferToEncoder.get(_idOf(ref));
          if (encoderId === undefined || submitted.has(encoderId)) {
            continue;
          }
          submitted.add(encoderId);
          ordered.push(...(encoderCommands.get(encoderId) ?? []));
        }
      } else {
        ordered.push(entry);
      }
    } else if (method === "executeBundles" || DRAW_METHODS.has(method) || DISPATCH_METHODS.has(method) ||
               TRANSFER_METHODS.has(method) || HOST_WRITE_METHODS.has(method)) {
      // A record that can't be placed on an encoder: keep it where it is.
      ordered.push(entry);
    }
  }

  if (!sawSubmit) {
    // Without submits there is no execution order to recover; command order
    // is the best available.
    return commands.map((command, index) => ({ command, index })).filter((e) => e.command);
  }

  let pending = 0;
  for (const [encoderId, list] of encoderCommands) {
    if (!submitted.has(encoderId) && list.length) {
      pending++;
      ordered.push(...list);
    }
  }
  if (pending) {
    warn?.(`${pending} command encoder${pending === 1 ? " was" : "s were"} not submitted within the capture; ${pending === 1 ? "its" : "their"} passes are placed after the submitted ones.`);
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Texture format sizes
// ---------------------------------------------------------------------------

// What a depth-stencil format costs to load or store, per aspect. depth24plus
// is at least 24 bits and in practice a 32-bit word; with stencil8 the stencil
// byte is counted on its own, as Metal and Vulkan keep it (depth32float-stencil8
// is what depth24plus-stencil8 becomes on Apple GPUs, which have no D24S8).
const DEPTH_STENCIL_BYTES = {
  "stencil8": { depth: 0, stencil: 1 },
  "depth16unorm": { depth: 2, stencil: 0 },
  "depth24plus": { depth: 4, stencil: 0 },
  "depth24plus-stencil8": { depth: 4, stencil: 1 },
  "depth32float": { depth: 4, stencil: 0 },
  "depth32float-stencil8": { depth: 4, stencil: 1 },
};

/**
 * Bytes per pixel (per sample) of a texture format, split by aspect.
 * Block-compressed formats can't be render targets and return known: false,
 * as does anything not in the table (a format added after this was written).
 * @returns {{color:number, depth:number, stencil:number, total:number, known:boolean}}
 */
export function formatBytes(format) {
  const ds = DEPTH_STENCIL_BYTES[format];
  if (ds) {
    return { color: 0, depth: ds.depth, stencil: ds.stencil, total: ds.depth + ds.stencil, known: true };
  }
  const info = TextureFormatInfo[format];
  if (!info || info.isCompressed) {
    return { color: 0, depth: 0, stencil: 0, total: 0, known: false };
  }
  return { color: info.bytesPerBlock, depth: 0, stencil: 0, total: info.bytesPerBlock, known: true };
}

/** Bytes per pixel of a format, every aspect together; 0 when unknown. */
export function formatBytesPerPixel(format) {
  return formatBytes(format).total;
}

/** "12.3 MB", for messages. */
export function formatByteSize(bytes) {
  if (!Number.isFinite(bytes)) {
    return "?";
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

// ---------------------------------------------------------------------------
// GPU class
// ---------------------------------------------------------------------------

// GPUAdapterInfo.vendor strings of the GPU families that render in tiles.
// Chrome reports normalized lower-case vendor names ("apple", "arm",
// "qualcomm", "img-tec"); the other spellings cover other browsers and the
// description string, which Chrome leaves empty unless developer features are on.
const TILE_BASED_VENDORS = [
  { test: /^apple$/, name: "Apple GPU" },
  { test: /^arm$/, name: "Arm Mali" },
  { test: /^qualcomm$/, name: "Qualcomm Adreno" },
  { test: /^(img-tec|imgtec|imagination|imagination technologies|powervr)$/, name: "Imagination PowerVR" },
];
const TILE_BASED_NAMES = [
  { test: /\bapple (m\d|a\d+)\b/, name: "Apple GPU" },
  { test: /\bmali\b/, name: "Arm Mali" },
  { test: /\badreno\b/, name: "Qualcomm Adreno" },
  { test: /\bpowervr\b/, name: "Imagination PowerVR" },
];
// Architectures that only tile-based families use (Chrome's names).
const TILE_BASED_ARCHITECTURES = /^(midgard|bifrost|valhall|adreno-\w+|rogue|series-\w+)$/;
const IMMEDIATE_VENDORS = /^(nvidia|amd|intel)$/;

/**
 * Classify an adapter (GPUAdapterInfo fields as the capture records them).
 * tileBased is true only on a positive match, false for the desktop vendors
 * that render in immediate mode, and null when the strings don't say (an empty
 * or masked adapter info, a software adapter): unknown is not "no".
 * @returns {{vendor:string, architecture:string, device?:string, description?:string,
 *   tileBased:boolean|null, family?:string}|null} null without adapter info
 */
export function classifyGpu(info) {
  if (!info || typeof info !== "object") {
    return null;
  }
  const text = (v) => (typeof v === "string" ? v : "");
  const vendor = text(info.vendor);
  const architecture = text(info.architecture);
  const device = text(info.device);
  const description = text(info.description);
  const out = { vendor, architecture, tileBased: null };
  if (device) {
    out.device = device;
  }
  if (description) {
    out.description = description;
  }
  const v = vendor.trim().toLowerCase();
  const a = architecture.trim().toLowerCase();
  const names = `${device} ${description}`.toLowerCase();
  const byVendor = TILE_BASED_VENDORS.find((t) => t.test.test(v));
  const byName = TILE_BASED_NAMES.find((t) => t.test.test(names));
  if (byVendor || byName) {
    out.tileBased = true;
    out.family = (byVendor ?? byName).name;
  } else if (!v && TILE_BASED_ARCHITECTURES.test(a)) {
    out.tileBased = true;
    out.family = a;
  } else if (IMMEDIATE_VENDORS.test(v)) {
    out.tileBased = false;
  }
  return out;
}

function _objectRecords(data, type) {
  const out = [];
  const objects = data?.objects ?? {};
  for (const id of Object.keys(objects)) {
    const rec = objects[id];
    if (rec && rec.type === type) {
      out.push({ id: Number(id), rec });
    }
  }
  return out;
}

/** The GPU a capture (its metadata JSON) was taken on, classified; null if not recorded. */
export function captureGpu(data) {
  for (const { rec } of _objectRecords(data, "Adapter")) {
    const gpu = classifyGpu(rec.descriptor);
    if (gpu && (gpu.vendor || gpu.architecture || gpu.description)) {
      return gpu;
    }
  }
  const first = _objectRecords(data, "Adapter")[0];
  return first ? classifyGpu(first.rec.descriptor) : null;
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

/**
 * The canvas a capture presents to: its drawing-buffer size, format and, when
 * the page recorded them, the CSS size and devicePixelRatio.
 *
 * The drawing-buffer size comes from the canvas texture the frame acquired
 * (the object with the negated id of its context) when there is one: the
 * size written at configure() time is stale as soon as the page resizes its
 * canvas, which most do right after configuring. With several canvases the
 * largest is taken.
 * @returns {{width:number, height:number, format?:string, cssWidth?:number,
 *   cssHeight?:number, devicePixelRatio?:number, contextId:number}|null}
 */
export function captureCanvas(data) {
  let best = null;
  const objects = data?.objects ?? {};
  for (const { id, rec } of _objectRecords(data, "CanvasContext")) {
    const desc = rec.descriptor ?? {};
    const canvas = { contextId: id, width: desc.width ?? 0, height: desc.height ?? 0 };
    if (desc.format) {
      canvas.format = desc.format;
    }
    const texture = objects[String(-id)];
    const size = texture?.descriptor?.size;
    const tw = Array.isArray(size) ? size[0] : (size?.width ?? texture?.width);
    const th = Array.isArray(size) ? size[1] : (size?.height ?? texture?.height);
    if (tw > 0 && th > 0) {
      canvas.width = tw;
      canvas.height = th;
      canvas.format = texture.descriptor?.format ?? canvas.format;
    }
    if (desc.cssWidth > 0 && desc.cssHeight > 0) {
      canvas.cssWidth = desc.cssWidth;
      canvas.cssHeight = desc.cssHeight;
    }
    if (desc.devicePixelRatio > 0) {
      canvas.devicePixelRatio = desc.devicePixelRatio;
    }
    if (!(canvas.width > 0 && canvas.height > 0)) {
      continue;
    }
    if (!best || canvas.width * canvas.height > best.width * best.height) {
      best = canvas;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Timing reliability
// ---------------------------------------------------------------------------

const QUANTUM_MIN_US = 50;
const ZERO_SHARE = 0.3;
const SUM_OVER_SPAN = 1.5;

function _gcd(a, b) {
  while (b) {
    [a, b] = [b, a % b];
  }
  return a;
}

/**
 * Whether a frame's per-pass GPU timestamps can be trusted to rank passes.
 *
 * On a tile-based GPU the work of consecutive passes interleaves (binning now,
 * rasterizing a tile later), so the begin/end timestamps of different passes
 * overlap and their durations sum to more than the time the frame took. And
 * browsers quantize timestamp queries (Chrome to 100 µs unless developer
 * features are on), which turns short passes into zeros and multiples.
 * Either makes "pass X took N ms" a number not to rank by.
 *
 * @param {Array<{durationMs:number, startMs?:number, endMs?:number}>} passes -
 *   the timed passes, in any order (untimed ones left out)
 * @param {{frameIntervalMs?:number}} [options]
 * @returns {{reliable:boolean, reason?:string, checks:Object}|null} null when
 *   fewer than two passes are timed (nothing to judge)
 */
export function analyzeTimingReliability(passes, options = {}) {
  const timed = (passes ?? []).filter((p) => p && typeof p.durationMs === "number" && Number.isFinite(p.durationMs));
  if (timed.length < 2) {
    return null;
  }
  const reasons = [];
  const checks = { timedPasses: timed.length };
  const sum = timed.reduce((s, p) => s + p.durationMs, 0);
  checks.sumMs = _round3(sum);

  // (i) overlapping spans, and durations that sum to more than the time they span.
  const spans = timed.filter((p) => typeof p.startMs === "number" && typeof p.endMs === "number" && p.endMs >= p.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  if (spans.length >= 2) {
    let overlaps = 0;
    let end = spans[0].endMs;
    for (let i = 1; i < spans.length; i++) {
      // Timestamps are whole nanoseconds; anything past a microsecond is real.
      if (spans[i].startMs < end - 0.001) {
        overlaps++;
      }
      end = Math.max(end, spans[i].endMs);
    }
    const spanMs = end - spans[0].startMs;
    checks.overlappingPasses = overlaps;
    checks.spanMs = _round3(spanMs);
    if (overlaps > 0) {
      reasons.push(`${overlaps} of ${spans.length} timed passes start before an earlier pass ended, so their GPU time spans overlap`);
    }
    if (spanMs > 0 && sum > SUM_OVER_SPAN * spanMs) {
      reasons.push(`the pass durations sum to ${_round3(sum)} ms, ${(sum / spanMs).toFixed(1)}x the ${_round3(spanMs)} ms the passes span`);
    }
  }
  const interval = options.frameIntervalMs;
  if (interval > 0) {
    checks.frameIntervalMs = _round3(interval);
    if (sum > SUM_OVER_SPAN * interval) {
      reasons.push(`the pass durations sum to ${_round3(sum)} ms, ${(sum / interval).toFixed(1)}x the ${_round3(interval)} ms frame interval`);
    }
  }

  // (ii) quantization.
  const zeros = timed.filter((p) => p.durationMs === 0).length;
  checks.zeroDurations = zeros;
  if (timed.length >= 3 && zeros / timed.length > ZERO_SHARE) {
    reasons.push(`${zeros} of ${timed.length} timed passes have a duration of exactly 0`);
  }
  const nonZero = timed.filter((p) => p.durationMs > 0);
  if (nonZero.length >= 3) {
    let quantum = 0;
    let whole = true;
    for (const p of nonZero) {
      const us = p.durationMs * 1000;
      const rounded = Math.round(us);
      if (Math.abs(us - rounded) > 0.01 || rounded <= 0) {
        whole = false;
        break;
      }
      quantum = _gcd(quantum, rounded);
    }
    if (whole && quantum >= QUANTUM_MIN_US) {
      checks.quantumUs = quantum;
      reasons.push(`every pass duration is a multiple of ${quantum} µs, so the timestamps are quantized`);
    }
  }

  if (!reasons.length) {
    return { reliable: true, checks };
  }
  return {
    reliable: false,
    reason: `${reasons.join("; ")}. Per-pass GPU ms are not ranked; passes are ordered by modeled workload instead (see ablate_passes for a measurement that needs no timestamps).`,
    checks,
  };
}

function _round3(v) {
  return Math.round(v * 1000) / 1000;
}

/** The timed passes of a command list, as analyzeTimingReliability takes them. */
export function timedPassSpans(commands) {
  const out = [];
  for (const c of commands ?? []) {
    if (!c || (c.method !== "beginRenderPass" && c.method !== "beginComputePass")) {
      continue;
    }
    if (typeof c.duration === "number") {
      out.push({ durationMs: c.duration, startMs: c.startTime, endMs: c.endTime });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Severity
// ---------------------------------------------------------------------------

const SEVERITY_UP = { info: "low", low: "medium", medium: "high", high: "high" };

/** One level up: what a finding that costs bandwidth is worth on a tile-based GPU. */
export function raiseSeverity(severity) {
  return SEVERITY_UP[severity] ?? severity;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/**
 * The frames of a capture (its metadata JSON), as command index ranges.
 * A capture records where each captured frame starts in `frames`
 * ([{ frame, commandStart, commandCount }]); one without it (every capture
 * saved before that was recorded) is a single frame over the whole list.
 * @returns {Array<{index:number, frame:number|null, commandStart:number, commandEnd:number}>}
 *   commandEnd is exclusive
 */
export function captureFrames(data) {
  const total = Array.isArray(data?.commands) ? data.commands.length : 0;
  const raw = Array.isArray(data?.frames) ? data.frames : [];
  const out = [];
  for (const f of raw) {
    if (!f || typeof f.commandStart !== "number" || f.commandStart < 0 || f.commandStart > total) {
      continue;
    }
    out.push({ frame: typeof f.frame === "number" ? f.frame : null, commandStart: f.commandStart });
  }
  out.sort((a, b) => a.commandStart - b.commandStart);
  const frames = [];
  for (let i = 0; i < out.length; i++) {
    if (i > 0 && out[i].commandStart === out[i - 1].commandStart) {
      continue;
    }
    frames.push(out[i]);
  }
  if (!frames.length || frames[0].commandStart !== 0) {
    if (!frames.length) {
      return [{ index: 0, frame: typeof data?.frame === "number" ? data.frame : null, commandStart: 0, commandEnd: total }];
    }
    frames[0].commandStart = 0;
  }
  return frames.map((f, i) => ({
    index: i,
    frame: f.frame,
    commandStart: f.commandStart,
    commandEnd: i + 1 < frames.length ? frames[i + 1].commandStart : total,
  }));
}

/** Whether the capture recorded its frame boundaries (see captureFrames). */
export function hasFrameBoundaries(data) {
  return Array.isArray(data?.frames) && data.frames.length > 0;
}

/**
 * One frame of a capture by its position (0 = first captured frame).
 * Throws a message naming the frames there are when there is no such frame.
 */
export function selectFrame(data, frame) {
  const frames = captureFrames(data);
  if (!Number.isInteger(frame) || frame < 0 || frame >= frames.length) {
    const have = frames.length === 1
      ? (hasFrameBoundaries(data) ? "The capture has one frame (frame 0)." : "The capture records no frame boundaries, so it is analyzed as one frame (frame 0).")
      : `The capture has frames 0 to ${frames.length - 1}.`;
    throw new Error(`No frame ${frame} in the capture. ${have}`);
  }
  return frames[frame];
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/**
 * A render pass attachment as its rasterization target: the same attachment
 * without its resolve target.
 *
 * The capture's getTextureFromAttachment helpers return the *resolve* target
 * of a multisampled attachment, because that is the image there is to look at
 * (a multisampled texture can't be read back). For what the pass rasterizes
 * into — its sample count, format and size — pass the attachment through this
 * first, and the same helper returns the view's own texture.
 */
export function rasterAttachment(attachment) {
  if (!attachment || !attachment.resolveTarget) {
    return attachment;
  }
  const { resolveTarget, ...rest } = attachment;
  return rest;
}
