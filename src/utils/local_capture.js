// Page-side store that mirrors what the devtools panel keeps when a frame is
// captured. Lets the inspector script be used outside of devtools to capture
// frames and save them as capture files in the exact same format the devtools
// Capture panel reads with its "Load Capture" action (the WGPUCAP binary
// container; see src/utils/capture_binary.js).
//
// The flow:
// - `processMessage(msg)` consumes the same messages `_postMessage` posts to
//   devtools (object lifecycle, captured command batches, texture/buffer
//   readback chunks). The page-side inspector hands them in directly.
// - `buildCaptureStream()` produces the export payload (metadata + out-of-band
//   payloads) that mirrors `src/devtools/capture_export.js#buildCaptureStream` —
//   they must agree on schema so files round-trip.

import { Actions } from "./actions.js";
import { encodeBase64, decodeBase64 } from "./base64.js";
import { TextureFormatInfo } from "./texture_format_info.js";

// 1.1 splits payload bytes (buffer/texture data) out of the metadata into a
// side list referenced by `{__payloadId}`, so the capture can be streamed as
// NDJSON and never built as one >512MB string. Loaders still accept 1.0 files,
// which inlined the bytes as `__base64`.
const SCHEMA_VERSION = "1.1";

const _hasOwn = Object.prototype.hasOwnProperty;

// Collects payload byte blobs during serialization and hands back lightweight
// references to embed in the metadata. Each blob gets a sequential id; the
// bytes are streamed out-of-band (see BridgeClient / saveCaptureData).
class PayloadCollector {
  constructor() {
    this.payloads = []; // [{ id, typedArray, bytes: Uint8Array }]
    // bytes -> payload id. Commands that bound the same buffer range share one
    // Uint8Array (see applyBufferPool), and a texture's latest data is the same
    // array as its last pass's data, so each is written to the file once and the
    // references share its id.
    this._ids = new Map();
  }

  // `length` is the element count of the original view; `bytes` is the captured
  // byte slice; `originalByteLength` (optional) is the true length when the
  // capture cap truncated the data. Returns the metadata reference.
  add(typedArray, length, bytes, originalByteLength) {
    let id = this._ids.get(bytes);
    if (id === undefined || this.payloads[id].typedArray !== typedArray) {
      id = this.payloads.length;
      this.payloads.push({ id, typedArray, bytes });
      this._ids.set(bytes, id);
    }
    const ref = {
      __payloadId: id,
      __typedArray: typedArray,
      __length: length,
      __byteLength: bytes.length
    };
    if (originalByteLength && originalByteLength > bytes.length) {
      ref.__truncated = { byteLength: originalByteLength, capturedBytes: bytes.length };
    }
    return ref;
  }
}

// A payload chunk arrives either as raw bytes (the inspector feeding this store
// directly, with no extension present) or as the base64 string the extension's
// message pipe requires. Returns a Uint8Array, or null if the chunk is unusable.
/**
 * Apply a CaptureBufferPool's range table: point each (commandId, entryIndex) at
 * its bytes in the pool. Ranges with the same offset and size get the same
 * Uint8Array (a view into `pool`), so identical ranges bound by several commands
 * share memory. Nothing mutates captured buffer data afterward.
 * @param {Uint8Array} pool - The complete pool bytes.
 * @param {number[]} ranges - Flat [commandId, entryIndex, offset, size, originalSize] records.
 * @param {function(number, number, Uint8Array, number):void} assign -
 *   Called with (commandId, entryIndex, bytes, originalSize) per record.
 */
export function applyBufferPool(pool, ranges, assign) {
  if (!pool || !Array.isArray(ranges)) {
    return;
  }
  let views = null;
  for (let i = 0; i + 4 < ranges.length; i += 5) {
    const offset = ranges[i + 2];
    const size = ranges[i + 3];
    if (!(offset >= 0) || !(size >= 0) || offset + size > pool.length) {
      continue;
    }
    const key = `${offset}:${size}`;
    views ??= new Map();
    let view = views.get(key);
    if (view === undefined) {
      view = pool.subarray(offset, offset + size);
      views.set(key, view);
    }
    assign(ranges[i], ranges[i + 1], view, ranges[i + 4] || 0);
  }
}

function _chunkBytes(message) {
  const chunk = message.chunk;
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  try {
    return decodeBase64(chunk);
  } catch (e) {
    return null;
  }
}

export class LocalCaptureStore {
  constructor() {
    // id -> record { id, type, label, descriptor, stacktrace, pending, parent,
    //                 imageData[], isImageDataLoaded[], _loadedImageChunks[] }
    this._objects = new Map();
    this._validationErrors = [];
    // commandId -> command record. Used to route CaptureBufferData chunks back
    // to the command they belong to.
    this._commandsById = new Map();
    // Concatenated commands across every frame the user captured, in order.
    this._commands = [];
    // CaptureFrameResults reserves the next slice in `_commands`; the
    // CaptureFrameCommands batches fill it in.
    this._currentSlot = null;
    // Track the frame number of the first captured frame so the export reports
    // a meaningful `frame` field. Defaults to 0 if nothing was captured.
    this._firstFrame = null;
    // Where each captured frame starts in `_commands`: { frame, commandStart,
    // commandCount }, exported as the capture's `frames`.
    this._frames = [];
    // commandId -> array of CaptureBufferData messages that arrived before the
    // corresponding command record. Drained when the command lands.
    this._pendingBufferData = new Map();
    // Timestamp readback (commandId === -1000). Accumulated chunks; once all
    // chunks arrive, decode and merge per-pass timings onto the matching
    // beginRenderPass/beginComputePass command records so they survive
    // saveCaptureData()/importCaptureJson() round-trips.
    this._timestampBytes = null;
    this._timestampChunksRemaining = 0;
    // Capture serial from CaptureFrameResults; timings from another serial are dropped.
    this._captureSerial = null;
    // commandId -> { serial, start, end } for timings that arrived before their command.
    this._pendingTimestamps = new Map();
  }

  hasCapturedCommands() {
    return this._commands.length > 0 || this._currentSlot !== null;
  }

  // Clear everything: object records, captured frames, validation errors.
  // Used when the user calls `initialize()` after a save to start over.
  reset() {
    this._objects.clear();
    this._validationErrors = [];
    this._commandsById.clear();
    this._commands = [];
    this._currentSlot = null;
    this._firstFrame = null;
    this._frames = [];
    this._pendingBufferData.clear();
    this._pendingPools = null;
    this._timestampBytes = null;
    this._timestampChunksRemaining = 0;
    this._captureSerial = null;
    this._pendingTimestamps.clear();
  }

  // Clear just the captured commands (and the pending-by-id state that goes
  // with them). Keeps object records so a subsequent capture-then-save still
  // has access to the GPU objects created earlier.
  resetCaptures() {
    this._commandsById.clear();
    this._commands = [];
    this._currentSlot = null;
    this._firstFrame = null;
    this._frames = [];
    this._pendingBufferData.clear();
    this._pendingPools = null;
    this._timestampBytes = null;
    this._timestampChunksRemaining = 0;
    this._captureSerial = null;
    this._pendingTimestamps.clear();
    // Per-pass render target contents belong to the saved capture's passes.
    this._objects.forEach((rec) => {
      rec.passImageData = null;
    });
  }

  processMessage(message) {
    if (!message?.action) {
      return;
    }
    switch (message.action) {
      case Actions.AddObject:
        this._handleAddObject(message);
        break;
      case Actions.DeleteObject:
        // Keep records around: a captured command may still reference an
        // object the page has since destroyed, and the devtools-side capture
        // also retains these via `capturedObjects`.
        break;
      case Actions.DeleteObjects:
        break;
      case Actions.ObjectSetLabel: {
        const o = this._objects.get(message.id);
        if (o) {
          o.label = message.label || "";
        }
        break;
      }
      case Actions.ResolveAsyncObject: {
        const o = this._objects.get(message.id);
        if (o) {
          o.pending = false;
        }
        break;
      }
      case Actions.ValidationError:
        this._validationErrors.push({
          id: this._validationErrors.length + 1,
          objectId: message.id ?? 0,
          message: message.message,
          stacktrace: message.stacktrace || ""
        });
        break;
      case Actions.CaptureFrameResults:
        this._handleCaptureFrameResults(message);
        break;
      case Actions.CaptureFrameCommands:
        this._handleCaptureFrameCommands(message);
        break;
      case Actions.CaptureBufferData:
        this._handleCaptureBufferData(message);
        break;
      case Actions.CaptureBufferPool:
        this._handleCaptureBufferPool(message);
        break;
      case Actions.CaptureTextureData:
        this._handleCaptureTextureData(message);
        break;
      default:
        // Ignore frame timing, recording, handshake, and progress messages.
        break;
    }
  }

  _handleAddObject(message) {
    let descriptor = null;
    if (message.descriptor) {
      try {
        descriptor = JSON.parse(message.descriptor);
      } catch (e) {
        descriptor = null;
      }
    }
    const id = message.id;
    const existing = this._objects.get(id);
    if (existing) {
      // Re-add of an existing id (the wrapper does this for some types).
      existing.descriptor = descriptor;
      // A re-add without a stacktrace (a canvas context refreshed during a
      // capture) keeps the one the object was created with.
      existing.stacktrace = message.stacktrace || existing.stacktrace || "";
      existing.pending = !!message.pending;
      existing.parent = message.parent;
      if (descriptor?.label) {
        existing.label = descriptor.label;
      }
      return;
    }
    this._objects.set(id, {
      id,
      type: message.type,
      label: descriptor?.label ?? "",
      descriptor,
      stacktrace: message.stacktrace || "",
      parent: message.parent,
      pending: !!message.pending,
      imageData: [],
      isImageDataLoaded: [],
      _loadedImageChunks: []
    });
  }

  _handleCaptureFrameResults(message) {
    const count = message.count | 0;
    const start = this._commands.length;
    // Reserve slots; CaptureFrameCommands batches will fill them.
    this._commands.length = start + count;
    this._currentSlot = {
      frame: message.frame,
      start,
      count,
      batchesRemaining: message.batches | 0
    };
    if (this._firstFrame === null) {
      this._firstFrame = message.frame;
    }
    // One message normally carries one frame (each beginFrameCapture /
    // endFrameCapture pair flushes); frameStarts splits one that carries more.
    const starts = Array.isArray(message.frameStarts) && message.frameStarts.length ? message.frameStarts : [0];
    for (let i = 0; i < starts.length; ++i) {
      const frameCount = (i + 1 < starts.length ? starts[i + 1] : count) - starts[i];
      if (frameCount > 0 || starts.length === 1) {
        this._frames.push({ frame: (message.frame ?? 0) + i, commandStart: start + starts[i], commandCount: frameCount });
      }
    }
    if (message.serial !== this._captureSerial) {
      this._captureSerial = message.serial;
      // Timings parked for an older capture can never match this one's commands.
      for (const [commandId, timing] of this._pendingTimestamps) {
        if (!(timing.serial >= message.serial)) {
          this._pendingTimestamps.delete(commandId);
        }
      }
    }
  }

  _handleCaptureFrameCommands(message) {
    const slot = this._currentSlot;
    if (!slot) {
      return;
    }
    const base = slot.start + (message.index | 0);
    const commands = message.commands || [];
    // Per-batch stacktrace table (see WebGPUInspector._encodeCommandBatch). The
    // inspector hands this store the same message object it dispatches to the
    // extension, so resolve into a copy rather than rewriting the wire record.
    const stacktraces = Array.isArray(message.stacktraces) ? message.stacktraces : null;
    for (let i = 0; i < message.count; ++i) {
      let cmd = commands[i];
      if (stacktraces && cmd && typeof cmd.stacktrace === "number") {
        cmd = { ...cmd, stacktrace: stacktraces[cmd.stacktrace] ?? "" };
      }
      this._commands[base + i] = cmd;
      if (cmd && cmd.commandId !== undefined) {
        this._commandsById.set(cmd.commandId, cmd);
        // Drain any CaptureBufferData chunks that arrived before this
        // command's batch.
        const pending = this._pendingBufferData.get(cmd.commandId);
        if (pending) {
          for (const pendingMessage of pending) {
            this._applyBufferDataChunk(cmd, pendingMessage);
          }
          this._pendingBufferData.delete(cmd.commandId);
        }
        const timing = this._pendingTimestamps.get(cmd.commandId);
        if (timing && timing.serial === this._captureSerial) {
          this._pendingTimestamps.delete(cmd.commandId);
          this._applyTimestamp(cmd, timing);
        }
      }
    }
    slot.batchesRemaining--;
    if (slot.batchesRemaining <= 0) {
      this._currentSlot = null;
    }
  }

  _handleCaptureBufferData(message) {
    if (message.commandId === -1000) {
      this._handleTimestampChunk(message);
      return;
    }
    const cmd = this._commandsById.get(message.commandId);
    if (!cmd) {
      // The command batch hasn't been flushed to us yet. Park the chunk and
      // apply it once the command record arrives.
      let bucket = this._pendingBufferData.get(message.commandId);
      if (!bucket) {
        bucket = [];
        this._pendingBufferData.set(message.commandId, bucket);
      }
      bucket.push(message);
      return;
    }
    this._applyBufferDataChunk(cmd, message);
  }

  // A buffer pool: the inspector hands this store the whole pool in one message
  // (offset 0, count 1); a chunked pool from elsewhere is reassembled first.
  _handleCaptureBufferPool(message) {
    let pool;
    if (message.count === 1 && message.offset === 0) {
      pool = _chunkBytes(message);
      if (!pool || pool.length !== message.size) {
        return;
      }
    } else {
      this._pendingPools ??= new Map();
      let pending = this._pendingPools.get(message.poolId);
      if (!pending) {
        pending = { bytes: new Uint8Array(message.size), remaining: message.count };
        this._pendingPools.set(message.poolId, pending);
      }
      const chunk = _chunkBytes(message);
      if (chunk && message.offset + chunk.length <= pending.bytes.length) {
        pending.bytes.set(chunk, message.offset);
      }
      if (--pending.remaining > 0) {
        return;
      }
      this._pendingPools.delete(message.poolId);
      pool = pending.bytes;
    }
    applyBufferPool(pool, message.ranges, (commandId, entryIndex, bytes, originalSize) => {
      const record = { commandId, entryIndex, bytes, originalSize };
      const cmd = this._commandsById.get(commandId);
      if (!cmd) {
        let bucket = this._pendingBufferData.get(commandId);
        if (!bucket) {
          bucket = [];
          this._pendingBufferData.set(commandId, bucket);
        }
        bucket.push(record);
        return;
      }
      this._applyBufferRange(cmd, record);
    });
  }

  // Store a complete captured range (from a buffer pool) on its command.
  _applyBufferRange(cmd, { entryIndex, bytes, originalSize }) {
    if (!cmd.bufferData) {
      cmd.bufferData = [];
    }
    if (!cmd.isBufferDataLoaded) {
      cmd.isBufferDataLoaded = [];
    }
    if (originalSize > 0) {
      if (!cmd.bufferOriginalSize) {
        cmd.bufferOriginalSize = [];
      }
      cmd.bufferOriginalSize[entryIndex] = originalSize;
    }
    cmd.bufferData[entryIndex] = bytes;
    cmd.isBufferDataLoaded[entryIndex] = true;
  }

  _applyBufferDataChunk(cmd, message) {
    if (message.bytes) {
      // A parked pool range (see _handleCaptureBufferPool).
      this._applyBufferRange(cmd, message);
      return;
    }
    const entryIndex = message.entryIndex | 0;
    if (!cmd.bufferData) {
      cmd.bufferData = [];
    }
    if (!cmd._loadedChunks) {
      cmd._loadedChunks = [];
    }
    if (!cmd.isBufferDataLoaded) {
      cmd.isBufferDataLoaded = [];
    }
    // > 0 only when the capture cap truncated this buffer; remember the true
    // length so the serialized command can mark the payload truncated.
    if (message.originalSize > 0) {
      if (!cmd.bufferOriginalSize) {
        cmd.bufferOriginalSize = [];
      }
      cmd.bufferOriginalSize[entryIndex] = message.originalSize;
    }
    if (!cmd.bufferData[entryIndex] || cmd.bufferData[entryIndex].length !== message.size) {
      cmd.bufferData[entryIndex] = new Uint8Array(message.size);
      cmd._loadedChunks[entryIndex] = new Array(message.count);
    }
    const chunk = _chunkBytes(message);
    if (!chunk) {
      return;
    }
    cmd.bufferData[entryIndex].set(chunk, message.offset);
    cmd._loadedChunks[entryIndex][message.index] = true;
    let loaded = true;
    for (let i = 0; i < message.count; ++i) {
      if (!cmd._loadedChunks[entryIndex][i]) {
        loaded = false;
        break;
      }
    }
    cmd.isBufferDataLoaded[entryIndex] = loaded;
  }

  // Accumulates a timestamp readback streamed in CaptureBufferData messages with
  // commandId === -1000: u64 quads [serial, commandId, start, end], one per timed
  // pass. When the last chunk arrives, writes startTime/endTime/duration onto the
  // beginRenderPass/beginComputePass command with that id. A timing that arrives
  // before its command is parked until the command lands. Mirrors the decode in
  // src/devtools/capture_data.js so the merged fields are picked up unchanged by
  // _serializeCommand → saveCaptureData → importCaptureJson.
  _handleTimestampChunk(message) {
    if (this._timestampBytes === null) {
      this._timestampBytes = new Uint8Array(message.size);
      this._timestampChunksRemaining = message.count;
    }
    const chunk = _chunkBytes(message);
    if (!chunk) {
      return;
    }
    this._timestampBytes.set(chunk, message.offset);
    this._timestampChunksRemaining--;
    if (this._timestampChunksRemaining > 0) {
      return;
    }

    const timestampData = new BigInt64Array(this._timestampBytes.buffer);
    this._timestampBytes = null;

    for (let i = 0; i + 3 < timestampData.length; i += 4) {
      const timing = {
        serial: Number(timestampData[i]),
        start: timestampData[i + 2],
        end: timestampData[i + 3]
      };
      const commandId = Number(timestampData[i + 1]);
      const command = this._commandsById.get(commandId);
      if (command && timing.serial === this._captureSerial) {
        this._applyTimestamp(command, timing);
      } else if (this._captureSerial === null || timing.serial >= this._captureSerial) {
        // The command (or this capture's CaptureFrameResults) hasn't arrived yet.
        this._pendingTimestamps.set(commandId, timing);
      }
    }
  }

  _applyTimestamp(command, { start, end }) {
    if (command.method !== "beginRenderPass" && command.method !== "beginComputePass") {
      return;
    }
    // Unwritten (0) or error (-1) timestamps leave the pass untimed.
    if (start <= 0n || end <= 0n || end < start) {
      return;
    }
    command.startTime = Number(start) / 1000000.0;
    command.endTime = Number(end) / 1000000.0;
    command.duration = Number(end - start) / 1000000.0;
  }

  _handleCaptureTextureData(message) {
    const obj = this._objects.get(message.id);
    if (!obj) {
      return;
    }
    const mipLevel = message.mipLevel ?? 0;
    const passId = message.passId ?? -1;
    const chunk = _chunkBytes(message);
    if (!chunk) {
      return;
    }
    let data;
    if (message.count === 1 && message.offset === 0 && chunk.length === message.size) {
      // The whole readback in one message (the inspector feeds this store that
      // way): keep the inspector's own copy instead of copying it again.
      data = chunk;
    } else {
      // Chunks of different readbacks of one texture (several passes) can
      // interleave, so assemble each (passId, mipLevel) separately.
      const key = `${passId}:${mipLevel}`;
      obj._pendingImageData ??= new Map();
      let pending = obj._pendingImageData.get(key);
      if (!pending || pending.bytes.length !== message.size) {
        pending = { bytes: new Uint8Array(message.size), loaded: new Array(message.count) };
        obj._pendingImageData.set(key, pending);
      }
      pending.bytes.set(chunk, message.offset);
      pending.loaded[message.index] = true;
      for (let i = 0; i < message.count; ++i) {
        if (!pending.loaded[i]) {
          return;
        }
      }
      obj._pendingImageData.delete(key);
      data = pending.bytes;
    }
    // imageData holds the texture's latest captured contents; a render pass
    // attachment readback (passId >= 0) is also kept per pass, so each pass's
    // render target keeps its own contents.
    obj.imageData[mipLevel] = data;
    obj.isImageDataLoaded[mipLevel] = true;
    if (passId >= 0) {
      obj.passImageData ??= new Map();
      obj.passImageData.set(passId, { mipLevel, bytes: data });
    }
  }

  // --- Serialization (mirrors src/devtools/capture_export.js) ---

  // Build the capture as split metadata + out-of-band payloads. Returns
  // `{ metadata, payloads }`; the caller streams them (NDJSON: metadata first,
  // then one line per payload) so no single huge string is ever allocated.
  buildCaptureStream(toolVersion) {
    const collector = new PayloadCollector();

    const objects = {};
    this._objects.forEach((rec, id) => {
      objects[String(id)] = this._serializeObject(rec, collector);
    });

    const cmdRecords = new Array(this._commands.length);
    for (let i = 0; i < this._commands.length; ++i) {
      const c = this._commands[i];
      cmdRecords[i] = c ? this._serializeCommand(c, i, collector) : null;
    }

    const metadata = {
      schemaVersion: SCHEMA_VERSION,
      tool: "webgpu_inspector",
      toolVersion: toolVersion || "",
      exportedAt: new Date().toISOString(),
      frame: this._firstFrame ?? 0,
      statistics: {},
      validationErrors: this._validationErrors.slice(),
      objects,
      commands: cmdRecords,
      payloadCount: collector.payloads.length
    };
    // Where each captured frame starts in `commands`. Optional: a capture
    // without it is read as one frame, as every capture used to be.
    if (this._frames.length) {
      metadata.frames = this._frames.map((f) => ({ ...f }));
    }

    return { metadata, payloads: collector.payloads };
  }

  _objectRef(id) {
    const ref = { __id: id };
    const o = this._objects.get(id);
    if (o) {
      ref.__class = o.type;
      if (o.label) {
        ref.__label = o.label;
      }
    }
    return ref;
  }

  _cloneValue(value, collector) {
    if (value === null || value === undefined) {
      return value ?? null;
    }
    const t = typeof value;
    if (t === "string" || t === "boolean") {
      return value;
    }
    if (t === "number") {
      return Number.isFinite(value) ? value : null;
    }
    if (t === "bigint") {
      return value.toString();
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = value instanceof Uint8Array
        ? value
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return collector.add(value.constructor.name, value.length, bytes);
    }
    if (value instanceof ArrayBuffer) {
      return collector.add("ArrayBuffer", value.byteLength, new Uint8Array(value));
    }
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; ++i) {
        out[i] = this._cloneValue(value[i], collector);
      }
      return out;
    }
    if (t === "object") {
      if (value.__id !== undefined && Object.keys(value).length <= 3) {
        // The page side already tags refs with __id/__class; re-emit them
        // expanded with the current label.
        return this._objectRef(value.__id);
      }
      const out = {};
      for (const k in value) {
        if (!_hasOwn.call(value, k)) {
          continue;
        }
        out[k] = this._cloneValue(value[k], collector);
      }
      return out;
    }
    return null;
  }

  _serializeObject(rec, collector) {
    const out = {
      id: rec.id,
      type: rec.type,
      label: rec.label || undefined,
      descriptor: rec.descriptor ? this._cloneValue(rec.descriptor, collector) : null
    };
    if (rec.stacktrace) {
      out.stacktrace = rec.stacktrace;
    }
    if (rec.type === "Buffer") {
      const size = rec.descriptor?.size;
      if (size != null) {
        out.size = size;
      }
    }
    if (rec.type === "Texture") {
      const dims = _textureDims(rec.descriptor);
      out.width = dims.width;
      out.height = dims.height;
      out.depthOrArrayLayers = dims.depthOrArrayLayers;
      out.mipLevelCount = rec.descriptor?.mipLevelCount ?? 1;
      out.format = rec.descriptor?.format ?? "<unknown format>";
      out.dimension = rec.descriptor?.dimension ?? "2d";
      const gpuSize = _textureGpuSize(rec.descriptor);
      if (gpuSize >= 0) {
        out.gpuSize = gpuSize;
      }
      const mipData = [];
      for (let level = 0; level < rec.imageData.length; ++level) {
        const bytes = rec.imageData[level];
        if (!(bytes instanceof Uint8Array)) {
          continue;
        }
        if (rec.isImageDataLoaded[level] === false) {
          continue;
        }
        mipData.push({
          mipLevel: level,
          byteLength: bytes.length,
          ...collector.add("Uint8Array", bytes.length, bytes)
        });
      }
      if (mipData.length) {
        out.mipData = mipData;
      }
      const passData = serializeTexturePassData(rec.passImageData, collector);
      if (passData) {
        out.passData = passData;
      }
    }
    if (rec.type === "TextureView" && rec.parent != null) {
      out.texture = this._objectRef(rec.parent);
    }
    if (rec.type === "ShaderModule") {
      const code = rec.descriptor?.code;
      out.hasVertexEntries = code ? code.indexOf("@vertex") !== -1 : false;
      out.hasFragmentEntries = code ? code.indexOf("@fragment") !== -1 : false;
      out.hasComputeEntries = code ? code.indexOf("@compute") !== -1 : false;
    }
    return out;
  }

  _serializeCommand(command, index, collector) {
    const record = {
      index,
      method: command.method
    };
    if (command.object !== undefined) {
      record.object = this._cloneValue(command.object, collector);
    }
    if (command.args !== undefined) {
      record.args = this._cloneValue(command.args, collector);
    }
    if (command.result !== undefined) {
      record.result = this._cloneValue(command.result, collector);
    }
    if (command.stacktrace) {
      record.stacktrace = command.stacktrace;
    }
    if (command.duration !== undefined) {
      record.duration = command.duration;
      record.startTime = command.startTime;
      record.endTime = command.endTime;
    }
    if (command.bufferData && command.isBufferDataLoaded) {
      const entries = [];
      for (let i = 0; i < command.bufferData.length; ++i) {
        if (!command.isBufferDataLoaded[i]) {
          continue;
        }
        const bytes = command.bufferData[i];
        if (!bytes) {
          continue;
        }
        const originalSize = command.bufferOriginalSize ? command.bufferOriginalSize[i] : 0;
        entries.push({
          entryIndex: i,
          byteLength: originalSize || bytes.length,
          ...collector.add("Uint8Array", bytes.length, bytes, originalSize)
        });
      }
      if (entries.length) {
        record.bufferData = entries;
      }
    }
    for (const k in command) {
      if (!_hasOwn.call(command, k)) {
        continue;
      }
      if (k in record) {
        continue;
      }
      if (k === "method" || k === "object" || k === "args" || k === "result" ||
          k === "stacktrace" || k === "duration" || k === "startTime" ||
          k === "endTime" || k === "bufferData" || k === "isBufferDataLoaded" ||
          k === "bufferOriginalSize") {
        continue;
      }
      if (k.startsWith("_")) {
        continue;
      }
      record[k] = this._cloneValue(command[k], collector);
    }
    return record;
  }
}

// Lazily yield a capture stream (`{ metadata, payloads }` from buildCaptureStream)
// as NDJSON lines, each terminated by "\n": the metadata object first, then one
// payload object per line (`{ __payloadId, __typedArray, base64 }`). Yielding one
// line at a time matters for large captures: each (potentially multi-MB) base64
// string can be released before the next is built, instead of holding them all.
export function* captureStreamLines(stream) {
  yield JSON.stringify(stream.metadata) + "\n";
  for (const p of stream.payloads) {
    yield JSON.stringify({
      __payloadId: p.id,
      __typedArray: p.typedArray,
      base64: encodeBase64(p.bytes)
    }) + "\n";
  }
}

// All NDJSON lines as an array of individually-bounded strings — no single giant
// string (the V8 ~512MB limit is what made large captures fail). Only used for
// the in-panel "reopen capture" round-trip; files on disk and bridge uploads
// use the WGPUCAP binary container (src/utils/capture_binary.js) instead, which
// skips base64 entirely.
export function captureStreamToLines(stream) {
  return [...captureStreamLines(stream)];
}

/**
 * Serialize a texture's per-render-pass readbacks (Map<passId, {mipLevel, bytes}>)
 * as `passData` records: { passId, mipLevel, byteLength, ...payload ref }. passId
 * is renderPassIndex * 10 + attachment slot (color index, or 9 for depth-stencil).
 * Loaders that predate passData ignore it and use mipData (the latest contents).
 * @returns {Array|null}
 */
export function serializeTexturePassData(passImageData, collector) {
  if (!(passImageData instanceof Map) || passImageData.size === 0) {
    return null;
  }
  const passData = [];
  for (const [passId, entry] of passImageData) {
    const bytes = entry?.bytes;
    if (!(bytes instanceof Uint8Array)) {
      continue;
    }
    passData.push({
      passId,
      mipLevel: entry.mipLevel ?? 0,
      byteLength: bytes.length,
      ...collector.add("Uint8Array", bytes.length, bytes)
    });
  }
  passData.sort((a, b) => a.passId - b.passId);
  return passData.length ? passData : null;
}

function _textureDims(descriptor) {
  const size = descriptor?.size;
  let width = 0;
  let height = 1;
  let depthOrArrayLayers = 1;
  if (Array.isArray(size)) {
    width = size[0] ?? 0;
    height = size[1] ?? 1;
    depthOrArrayLayers = size[2] ?? 1;
  } else if (size && typeof size === "object") {
    width = size.width ?? 0;
    height = size.height ?? 1;
    depthOrArrayLayers = size.depthOrArrayLayers ?? 1;
  }
  return { width, height, depthOrArrayLayers };
}

function _textureGpuSize(descriptor) {
  const format = descriptor?.format;
  const info = format ? TextureFormatInfo[format] : null;
  if (!info) {
    return -1;
  }
  const { width, height, depthOrArrayLayers } = _textureDims(descriptor);
  if (width <= 0) {
    return -1;
  }
  const dimension = descriptor?.dimension ?? "2d";
  const blockWidth = width / info.blockWidth;
  const blockHeight = dimension === "1d" ? 1 : height / info.blockHeight;
  return blockWidth * blockHeight * info.bytesPerBlock * depthOrArrayLayers;
}
