import { test } from "node:test";
import assert from "node:assert/strict";
import { bindingOffset, copyRangeSize, dynamicBindingIndices, writeBufferBytes } from "../../src/utils/capture_ranges.js";
import { encodeBase64 } from "../../src/utils/base64.js";
import { CaptureData } from "../../src/devtools/capture_data.js";
import { Texture } from "../../src/devtools/gpu_objects/texture.js";
import { RecorderData } from "../../src/devtools/recorder_data.js";

test("dynamic offsets follow binding number and add to the static offset", () => {
  const indices = dynamicBindingIndices([
    { binding: 9, buffer: { hasDynamicOffset: true } },
    { binding: 1, buffer: {} },
    { binding: 4, buffer: { hasDynamicOffset: true } }
  ]);
  const offsets = new Uint32Array([0, 256, 512, 0]).subarray(1, 3);
  assert.equal(bindingOffset(256, indices.get(4), offsets), 512);
  assert.equal(bindingOffset(512, indices.get(9), offsets), 1024);
  assert.equal(bindingOffset(256, indices.get(1), offsets), 256);
});

test("writeBuffer uses element units for typed views and bytes for DataView", () => {
  const view = new Uint32Array([10, 11, 12, 13]).subarray(1);
  assert.deepEqual(writeBufferBytes(view, 1, 1), new Uint8Array(view.buffer, 8, 4));
  assert.equal(writeBufferBytes(view, 1, 0).length, 0);
  assert.equal(writeBufferBytes(new DataView(view.buffer, 2, 7), 1).byteOffset, 3);
  assert.equal(writeBufferBytes(new DataView(view.buffer, 2, 7), 1).byteLength, 6);
});

test("copy sizes are aligned without overrunning an unpadded index buffer", () => {
  assert.equal(copyRangeSize({ size: 6 }, 0, 6), 4);
  assert.equal(copyRangeSize({ size: 8 }, 0, 6), 8);
  assert.equal(copyRangeSize({ size: 6 }, 4, 2), 0);
  assert.equal(copyRangeSize({ size: 8 }, 2, 4), 0);
});

test("interleaved capture streams isolate late pools, textures and failed mip reads", () => {
  const texture = new Texture(7, { size: [8, 8], format: "rgba8unorm" });
  const db = { getObject: () => texture };
  const first = new CaptureData(db, "first/0");
  const second = new CaptureData(db, "second/0");
  function commands(data, frame) {
    data.captureFrameResults({ frame, count: 1, batches: 1 });
    data.captureFrameCommands({ frame, index: 0, count: 1, commands: [{ commandId: 0, frame }] });
  }
  function pool(data, byte) {
    data.captureBuffers({ count: 1, chunkCount: 1 });
    data.captureBufferPool({ poolId: 0, size: 4, offset: 0, count: 1, ranges: [0, 0, 0, 4, 6],
      chunk: encodeBase64(new Uint8Array([byte, 0, 0, 0])) });
  }
  commands(first, 1);
  pool(second, 22);
  commands(second, 2);
  pool(first, 11);
  assert.equal(first.commands[0].bufferData[0][0], 11);
  assert.equal(second.commands[0].bufferData[0][0], 22);
  assert.equal(first.commands[0].bufferOriginalSize[0], 6);
  first.captureTextureFrames({ textures: [7, 7], mipLevels: [0, 1], count: 2, chunkCount: 3 });
  first.readFailed({ id: 7, mipLevel: 1, count: 1, chunkCount: 2 });
  assert.deepEqual(first.database.getObject(7).imageDataPending, [true, false]);
  assert.deepEqual(second.database.getObject(7).imageDataPending, []);
  assert.deepEqual(texture.imageDataPending, []);
  assert.equal(first._loadingImages, 1);
  assert.equal(first._loadedDataChunks, 1);
  assert.equal(first.skippedReadbacks, 1);
  first.dispose();
  assert.equal(first.database.captureTextures.size, 0);
});

test("continuous recordings publish once and ignore a previous recording's async data", async t => {
  const model = new RecorderData({});
  const lengths = [];
  model.onReady.addListener(() => lengths.push(model.frames[0].length));
  const record = length => {
    model.beginRecording(0);
    for (let i = 0; i < length; ++i) model.addCommand({ method: "draw", args: "[]" }, i, 0, i, length);
  };
  record(3);
  let complete;
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => { complete = resolve; }));
  model.beginRecording(1);
  model.addData("late", "Uint8Array", 0, 1);
  record(2);
  complete({ arrayBuffer: async () => new ArrayBuffer(4) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lengths, [3, 2]);
  assert.deepEqual(model.data, []);
});

test("binary chunks are assembled by recording id and published only when complete", () => {
  const model = new RecorderData({});
  const widths = [];
  model.onReady.addListener(() => widths.push(model.canvasWidth));
  function recording(recordingId, canvasWidth) {
    const header = new TextEncoder().encode(JSON.stringify({ canvasWidth, frames: [[]] }));
    const bytes = new Uint8Array(12 + header.length);
    bytes.set(new TextEncoder().encode("WGPR"));
    new DataView(bytes.buffer).setUint32(8, header.length, true);
    bytes.set(header, 12);
    return (offset, end) => model.addBinaryChunk({ recordingId, size: bytes.length, offset,
      chunk: encodeBase64(bytes.subarray(offset, end)) });
  }
  const a = recording("a", 42);
  const b = recording("b", 96);
  a(0, 10);
  b(0, 5);
  assert.deepEqual(widths, []);
  a(10);
  b(5);
  assert.deepEqual(widths, [42, 96]);
});
