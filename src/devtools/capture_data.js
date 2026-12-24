
import { decodeBase64 } from "../utils/base64.js";
import { Texture } from "./gpu_objects/texture.js";
import { Signal } from "../utils/signal.js";
import { applyBufferPool } from "../utils/local_capture.js";

/*interface CaptureTextureFramesMessage {
    chunkCount: number;
    count: number;
    textures: number[];
}*/

/*interface CaptureFrameResultsMessage {
    frame: number;
    count: number;
    batches: number;
}*/

/*interface CaptureFrameCommandsMessage {
    frame: number;
    index: number;
    count: number;
    commands: Object[];
    // Distinct stacktraces of this batch. A command whose `stacktrace` is a number
    // refers to an entry here (see WebGPUInspector._encodeCommandBatch).
    stacktraces?: string[];
}*/

/*interface CaptureBuffersMessage {
    chunkCount: number;
    count: number;
}*/

/*interface CaptureBufferDataMessage {
    commandId: number;
    entryIndex: number;
    offset: number;
    size: number;
    index: number;
    count: number;
    chunk: string;
}*/

/*interface CaptureBufferPoolMessage {
    poolId: number;
    // Flat [commandId, entryIndex, offset, size, originalSize] records locating
    // each command's captured buffer range in the pool.
    ranges: number[];
    offset: number;   // chunk offset in the pool
    size: number;     // pool size
    index: number;
    count: number;
    chunk: string;
}*/

/*interface Command {
    id: number;
    method: string;
    args: any[];
}*/

/**
 * Replace per-batch stacktrace table indices on command records with the strings
 * they refer to. The page sends each distinct stacktrace once per batch; commands
 * carry an index into that table (or a literal string / nothing).
 * @param {Object[]} commands
 * @param {string[]|undefined} stacktraces
 */
export function resolveCommandStacktraces(commands, stacktraces) {
  if (!Array.isArray(stacktraces) || !commands) {
    return;
  }
  for (let i = 0, l = commands.length; i < l; ++i) {
    const cmd = commands[i];
    if (cmd && typeof cmd.stacktrace === "number") {
      cmd.stacktrace = stacktraces[cmd.stacktrace] ?? "";
    }
  }
}

/**
 * The frame records a capture file carries ([{ frame, commandStart,
 * commandCount }]) for one CaptureFrameResults message: `frameStarts` are the
 * offsets of its frames within its `count` commands, which begin at `base`.
 * A message without them (an older page script) is one frame.
 */
export function frameRecords(frame, frameStarts, base, count) {
  const starts = Array.isArray(frameStarts) && frameStarts.length ? frameStarts : [0];
  return starts.map((start, i) => ({
    frame: (frame ?? 0) + i,
    commandStart: base + start,
    commandCount: (i + 1 < starts.length ? starts[i + 1] : count) - start,
  }));
}

export class CaptureData {
  /**
   * @param {ObjectDatabase} objectDatabase 
   */
  constructor(objectDatabase, captureId) {
    this.captureId = captureId;
    this.database = objectDatabase;
    this.skippedReadbacks = 0;
    if (captureId) {
      // Commands, pools and mutable image bytes belong to this capture. Share
      // live object metadata but never cache a tab's texture on a shared view.
      const textures = new Map();
      const scoped = Object.create(objectDatabase);
      scoped.captureId = captureId;
      scoped.captureTextures = textures;
      scoped.retainedObjects = new Map();
      scoped.getObject = id => {
        if (textures.has(id)) return textures.get(id);
        const object = scoped.retainedObjects.get(id) ?? objectDatabase.getObject(id);
        if (!(object instanceof Texture)) return object;
        const snapshot = new Texture(id, { ...object.descriptor }, object.stacktrace);
        snapshot.label = object.label;
        textures.set(id, snapshot);
        return snapshot;
      };
      scoped.getTextureFromView = view => scoped.getObject(view?.texture ?? view?.__texture?.id);
      this.database = scoped;
    }

    this.frameIndex = 0;
    this.commands = [];
    this.renderPassTextures = new Map(); // Map of render pass IDs to their associated textures <number, [Texture]>

    // Emitted when frame results are captured and processed, providing the frame index and the list of commands.
    // (frame: number, commands: Object[])
    this.onCaptureFrameResults = new Signal();
    this.onUpdateCaptureStatus = new Signal();
    // Emitted once the GPU timestamp buffer for the captured frame has been decoded and
    // each beginRenderPass/beginComputePass command has been annotated with startTime,
    // endTime, and duration. Carries the chronologically-sorted list of pass commands.
    // ({ commands: Object[], firstTime: number })
    this.onTimestampDataReady = new Signal();

    this._loadedDataChunks = 0;
    this._loadingImages = 0;
    this._loadingBuffers = 0;
    this._captureCount = 0;
    // commandId -> partial command record ({ bufferData, ... }) for buffer data that
    // arrived before the command's CaptureFrameCommands batch. Merged in when the
    // command lands (captureFrameCommands).
    this._pendingCommandBufferData = new Map();
    // poolId -> { bytes, remaining, ranges } for CaptureBufferPool payloads still
    // receiving chunks.
    this._pendingPools = new Map();
    // Ids of sampled textures whose readback the page deferred (lazy loading); the
    // panel loads them with RequestTexture when they're needed.
    this.deferredTextures = new Set();
    this._timestampBuffer = null;
    this._timestampChunkCount = 0;
    // Serial of the current capture (from CaptureFrameResults); readbacks carry the
    // serial their command ids belong to.
    this._captureSerial = null;
    // True once every CaptureFrameCommands batch of the current capture has arrived.
    this._commandsReady = false;
    // Decoded { serial, commandId, start, end } timings not yet applied to a command.
    this._pendingTimestamps = [];
    // Timed pass commands of the current capture.
    this._timedPasses = [];
    // Cached result of the latest onTimestampDataReady emit. Held on the instance so
    // late subscribers (e.g. a TimelineWidget built after the readback finished) can
    // pick up the data without depending on listener-registration ordering.
    this.timestampData = null;
  }

  /**
   * Called from the frontend with information about captured texture frames, 
   * updating the internal state to track loading progress.
   * @param {CaptureTextureFramesMessage} message 
   */
  captureTextureFrames(message) {
    this._loadedDataChunks += message.chunkCount;
    this._loadingImages += message.count ?? 0;
    const textures = message.textures;
    if (textures) {
      for (let i = 0; i < textures.length; i++) {
        const texture = this._getObject(textures[i]);
        if (texture) {
          texture.imageDataPending[message.mipLevels?.[i] ?? message.mipLevel ?? 0] = true;
        }
      }
    }
  }

  /**
   * Called when a chunk of texture data is loaded, updating the loading state and emitting status updates.
   */
  captureTextureDataChunk() {
    this._loadedDataChunks--;
  }

  /**
   * Called when a captured texture is fully loaded, decrementing the loading image count and emitting status updates.
   */
  captureTextureLoaded() {
    this._loadingImages--;
  }

  /**
   * Called when frame results are captured, updating the internal state with the new frame data.
   * @param {CaptureFrameResultsMessage} message 
   */
  captureFrameResults(message) {
    this.skippedReadbacks += message.skippedReadbacks ?? 0;
    const frame = message.frame;
    const count = message.count;
    const batches = message.batches;
    this.commands = new Array(count);
    this.frameIndex = frame;
    // Where each captured frame starts in the command list (a multi-frame
    // capture arrives as one list); see buildCaptureStream's `frames`.
    this.frames = frameRecords(frame, message.frameStarts, 0, count);
    this._captureCount = batches;
    // Reset any timestamp buffer left over from a previous capture so this
    // capture allocates a fresh buffer sized for its own timestamp data.
    this._timestampBuffer = null;
    this._timestampChunkCount = 0;
    this._captureSerial = message.serial;
    this._commandsReady = false;
    if (Array.isArray(message.deferredTextures)) {
      for (const id of message.deferredTextures) {
        this.deferredTextures.add(id);
      }
    }
    this._timedPasses = [];
    this.timestampData = null;
    // Keep timings that arrived early for this capture; older ones can't match it.
    this._pendingTimestamps = this._pendingTimestamps.filter((t) => t.serial === message.serial);
    if (batches === 0) {
      this._commandsReady = true;
      this.onCaptureFrameResults.emit(frame, this.commands);
    }
  }

  /**
   * Called when frame commands are captured, updating the internal state with the new command data.
   * @param {CaptureFrameCommandsMessage} message 
   */
  captureFrameCommands(message) {
    const commands = message.commands;
    const index = message.index;
    const count = message.count;
    const frame = message.frame;
    resolveCommandStacktraces(commands, message.stacktraces);
    // Merge buffer data that arrived before this batch. Pending entries are keyed by
    // global command id; this batch holds commands [index, index + count). Entries
    // for later batches stay pending.
    const pendingCommandBuffers = this._pendingCommandBufferData;
    if (pendingCommandBuffers.size > 0) {
      for (const [ci, cmdData] of pendingCommandBuffers) {
        const local = ci - index;
        if (local < 0 || local >= count) {
          continue;
        }
        const cmd = commands[local];
        if (cmd) {
          for (const m in cmdData) {
            cmd[m] = cmdData[m];
          }
        }
        pendingCommandBuffers.delete(ci);
      }
    }
    for (let i = 0, j = index; i < count; ++i, ++j) {
      this.commands[j] = commands[i];
    }
    this._captureCount--;
    if (this._captureCount === 0) {
      this._commandsReady = true;
      this._applyPendingTimestamps();
      this.onCaptureFrameResults.emit(frame, this.commands);
    }
  }

  /**
   * Called when buffer data is captured, updating the internal state with the new buffer data.
   * @param {CaptureBuffersMessage} message 
   */
  captureBuffers(message) {
    this._loadingBuffers += message.count ?? 0;
    this._loadedDataChunks += message.chunkCount;
  }

  /**
   * Called when buffer data is captured, updating the internal state with the new buffer data.
   * @param {CaptureBufferDataMessage} message 
   */
  captureBufferData(message) {
    const id = message.commandId;
    const entryIndex = message.entryIndex;
    const offset = message.offset;
    const size = message.size;
    const index = message.index;
    const count = message.count;
    const chunk = message.chunk;
    this._captureBufferData(id, entryIndex, offset, size, index, count, chunk);
  }

  /**
   * Called with each chunk of a buffer-capture pool: the pass's captured buffer
   * ranges as one payload, plus the table mapping (commandId, entryIndex) to a
   * range. Decoded once; each command's bufferData[entryIndex] is a view into the
   * pool, shared by every command that bound the same range.
   * @param {CaptureBufferPoolMessage} message
   */
  captureBufferPool(message) {
    const { poolId, offset, size, count } = message;
    let pending = this._pendingPools.get(poolId);
    if (!pending) {
      pending = { bytes: count === 1 ? null : new Uint8Array(size), remaining: count, ranges: null };
      this._pendingPools.set(poolId, pending);
    }
    if (Array.isArray(message.ranges)) {
      pending.ranges = message.ranges;
    }
    this._loadedDataChunks--;

    let chunkData = null;
    try {
      chunkData = decodeBase64(message.chunk);
    } catch (error) {
      console.error(error);
    }
    if (chunkData) {
      if (count === 1 && offset === 0 && chunkData.length === size) {
        pending.bytes = chunkData;
      } else if (pending.bytes && offset + chunkData.length <= pending.bytes.length) {
        pending.bytes.set(chunkData, offset);
      }
    }
    if (--pending.remaining > 0) {
      this.onUpdateCaptureStatus.emit();
      return;
    }
    this._pendingPools.delete(poolId);

    const ranges = pending.ranges || [];
    const pool = pending.bytes ?? new Uint8Array(0);
    // Every record counted toward _loadingBuffers (CaptureBuffers.count), loaded or not.
    this._loadingBuffers -= Math.floor(ranges.length / 5);
    applyBufferPool(pool, ranges, (commandId, entryIndex, bytes, originalSize) => {
      let command = this.commands[commandId];
      if (!command) {
        command = this._pendingCommandBufferData.get(commandId);
        if (!command) {
          command = {};
          this._pendingCommandBufferData.set(commandId, command);
        }
      }
      command.bufferData ??= [];
      command.dataPending ??= [];
      command.isBufferDataLoaded ??= [];
      if (originalSize) {
        command.bufferOriginalSize ??= [];
        command.bufferOriginalSize[entryIndex] = originalSize;
      }
      command.bufferData[entryIndex] = bytes;
      command.dataPending[entryIndex] = false;
      command.isBufferDataLoaded[entryIndex] = true;
    });
    this.onUpdateCaptureStatus.emit();
  }

  /**
   * Returns the current capture status as a string.
   * @returns {string}
   */
  getCaptureStatus() {
    let text = "";
    if (this._loadingImages || this._loadingBuffers || this._loadedDataChunks) {
      text = "Loading ";

      if (this._loadingImages) {
        text += `Images: ${this._loadingImages} `;
      }
      if (this._loadingBuffers) {
        text += `Buffers: ${this._loadingBuffers} `;
      }
      if (this._loadedDataChunks) {
        text += `Data Chunks: ${this._loadedDataChunks} `;
      }
    }
    if (this.skippedReadbacks) text += "Skipped or incomplete reads: " + this.skippedReadbacks;
    return text;
  }

  readFailed({ id, mipLevel, count, chunkCount }) {
    this._loadedDataChunks -= chunkCount;
    this.skippedReadbacks += count || (chunkCount === 0 ? 1 : 0);
    if (id === undefined) {
      this._loadingBuffers -= count;
    } else {
      this._loadingImages -= count;
      const texture = this._getObject(id);
      if (texture) texture.imageDataPending[mipLevel ?? 0] = false;
    }
    this.onUpdateCaptureStatus.emit();
  }

  dispose() {
    for (const texture of this.database?.captureTextures?.values() ?? []) {
      texture.gpuTexture?.removeReference();
      texture.passGpuTextures?.forEach(ref => ref.removeReference());
    }
    this.database?.captureTextures?.clear();
    this._pendingPools.clear();
    this._pendingCommandBufferData.clear();
  }

  /**
   * Adds a texture to a render pass.
   * @param {number} passId - The ID of the render pass.
   * @param {Texture} texture - The texture to add.
   */
  addRenderPassTexture(passId, texture) {
    if (!this.renderPassTextures.has(passId)) {
      this.renderPassTextures.set(passId, []);
    }
    this.renderPassTextures.get(passId).push(texture);
  }

  /**
   * Retrieves an object from the database by its ID.
   * @param {number} id - The ID of the object to retrieve.
   * @returns {Object} The object with the specified ID.
   */
  _getObject(id) {
    return this.database.getObject(id);
  }

  /**
   * Applies decoded pass timings to the current capture's commands by command id.
   * Timings wait until the capture's commands have all arrived; timings from an
   * older capture are dropped, and ones from a newer capture are kept for it.
   */
  _applyPendingTimestamps() {
    if (!this._commandsReady || !this._pendingTimestamps.length) {
      return;
    }
    const serial = this._captureSerial;
    let applied = false;
    const remaining = [];
    for (const timing of this._pendingTimestamps) {
      if (timing.serial !== serial) {
        if (timing.serial > serial) {
          remaining.push(timing);
        }
        continue;
      }
      const command = this.commands[timing.commandId];
      if (!command || (command.method !== "beginRenderPass" && command.method !== "beginComputePass")) {
        continue;
      }
      applied = true;
      const { start, end } = timing;
      // Some implementations leave a timestamp unwritten (0) or write an
      // error value (-1), e.g. Firefox on Metal for an empty pass. Such a
      // pass is left untimed rather than given a bogus duration.
      const valid = start > 0n && end > 0n && end >= start;
      if (valid) {
        command.duration = Number(end - start) / 1000000.0; // convert ns to ms
        command.startTime = Number(start) / 1000000.0;
        command.endTime = Number(end) / 1000000.0;
        this._timedPasses.push(command);
      }
      if (command.header) {
        const kind = command.method === "beginRenderPass" ? "Render Pass" : "Compute Pass";
        let headerText = `${kind} ${command._passIndex ?? 0}`;
        const passLabel = command.args?.[0]?.label;
        if (passLabel) {
          headerText += ` "${passLabel}"`;
        }
        headerText += valid ? ` Duration: ${command.duration}ms` : " Duration: n/a";
        command.header.text = headerText;
      }
    }
    this._pendingTimestamps = remaining;
    if (!applied) {
      return;
    }

    const timestampMap = this._timedPasses;
    timestampMap.sort((a, b) => { return a.startTime - b.startTime; });

    // Whole-frame GPU busy time = first pass start -> last pass end. This covers gaps
    // between passes; a bare sum of durations would undercount serialized idle. Feeds
    // the panel's CPU-vs-GPU bound verdict.
    let gpuFrameTime = 0;
    if (timestampMap.length) {
      const first = timestampMap[0];
      const last = timestampMap.reduce((a, b) => (b.endTime > a.endTime ? b : a));
      gpuFrameTime = last.endTime - first.startTime;
    }
    this.gpuFrameTime = gpuFrameTime;
    if (this.database) {
      this.database.gpuFrameTime = gpuFrameTime;
    }

    const firstTime = timestampMap.length ? timestampMap[0].startTime : 0;
    this.timestampData = { commands: timestampMap.slice(), firstTime };
    this.onTimestampDataReady.emit(this.timestampData);
  }

  /**
   * Handles the capture of buffer data, updating the internal state with the new buffer data and loading status.
   * @param {number} id - The ID of the command associated with the buffer data.
   * @param {number} entryIndex - The index of the buffer entry.
   * @param {number} offset - The offset within the buffer data.
   * @param {number} size - The size of the buffer data chunk.
   * @param {number} index - The index of the chunk within the entry.
   * @param {number} count - The total number of chunks for the entry.
   * @param {string} chunk - The base64-encoded buffer data chunk (plain base64, no data: prefix).
   */
  _captureBufferData(id, entryIndex, offset, size, index, count, chunk) {
    if (id === -1000) {
      // Timestamp buffer
      if (this._timestampBuffer === null) {
        this._timestampBuffer = new Uint8Array(size);
        this._timestampChunkCount = count;
      }
      let chunkData;
      try {
        chunkData = decodeBase64(chunk);
      } catch (error) {
        console.error(error.message);
        this.onUpdateCaptureStatus.emit();
        return;
      }
      if (offset + chunkData.length > this._timestampBuffer.length) {
        // Stale or oversized chunk (e.g. from a previous capture); ignore it
        // rather than throwing an out-of-bounds RangeError.
        console.error("Timestamp buffer chunk out of bounds; ignoring.");
        this.onUpdateCaptureStatus.emit();
        return;
      }
      this._timestampBuffer.set(chunkData, offset);
      this._timestampChunkCount--;
      if (this._timestampChunkCount === 0) {
        // u64 quads [serial, commandId, start, end], one per timed pass.
        const timestampData = new BigInt64Array(this._timestampBuffer.buffer);
        this._timestampBuffer = null;
        for (let i = 0; i + 3 < timestampData.length; i += 4) {
          this._pendingTimestamps.push({
            serial: Number(timestampData[i]),
            commandId: Number(timestampData[i + 1]),
            start: timestampData[i + 2],
            end: timestampData[i + 3]
          });
        }
        this._applyPendingTimestamps();
        this.onUpdateCaptureStatus.emit();
      }
      return;
    }

    let command = this.commands[id];
    if (!command) {
      command = this._pendingCommandBufferData.get(id);
      if (!command) {
        command = {};
        this._pendingCommandBufferData.set(id, command);
      }
    }

    let chunkData;
    try {
      chunkData = decodeBase64(chunk);
    } catch (error) {
      console.error(error);
      this._loadedDataChunks--;
      this._addDataMembersToCommand(command, entryIndex, size, count);
      command.loadedDataChunks[entryIndex][index] = true;
      let loaded = true;
      for (let i = 0; i < count; ++i) {
        if (!command.loadedDataChunks[entryIndex][i]) {
          loaded = false;
          break;
        }
      }
      command.isBufferDataLoaded[entryIndex] = loaded;
      if (command.isBufferDataLoaded[entryIndex]) {
        this._loadingBuffers--;
        command.loadedDataChunks[entryIndex].length = 0;
      }
      this.onUpdateCaptureStatus.emit();
      return;
    }

    this._addDataMembersToCommand(command, entryIndex, size, count);
    this._loadedDataChunks--;
    try {
      command.bufferData[entryIndex].set(chunkData, offset);
      command.loadedDataChunks[entryIndex][index] = true;
    } catch (e) {
      console.log(e);
      command.loadedDataChunks[entryIndex].length = 0;
      command.isBufferDataLoaded[entryIndex] = false;
    }

    let loaded = true;
    for (let i = 0; i < count; ++i) {
      if (!command.loadedDataChunks[entryIndex][i]) {
        loaded = false;
        break;
      }
    }
    command.isBufferDataLoaded[entryIndex] = loaded;

    if (command.isBufferDataLoaded[entryIndex]) {
      this._loadingBuffers--;
      command.loadedDataChunks[entryIndex].length = 0;
    }

    this.onUpdateCaptureStatus.emit();
  }

  /**
   * Adds data members to a command for buffer management.
   * @param {Object} command - The command object to update.
   * @param {number} entryIndex - The index of the buffer entry.
   * @param {number} size - The size of the buffer data.
   * @param {number} count - The number of chunks for the buffer entry.
   */
  _addDataMembersToCommand(command, entryIndex, size, count) {
    if (!command.bufferData) {
      command.bufferData = [];
    }

    if (!command.dataPending) {
      command.dataPending = [];
    }

    if (!command.bufferData[entryIndex]) {
      command.bufferData[entryIndex] = new Uint8Array(size);
      command.dataPending[entryIndex] = true;
    }

    if (!command.loadedDataChunks) {
      command.loadedDataChunks = [];
    }

    if (!command.loadedDataChunks[entryIndex]) {
      command.loadedDataChunks[entryIndex] = [];
    }

    if (command.loadedDataChunks[entryIndex].length !== count) {
      command.loadedDataChunks[entryIndex].length = count;
    }

    if (!command.isBufferDataLoaded) {
      command.isBufferDataLoaded = [];
    }
  }
}
