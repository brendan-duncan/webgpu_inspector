// Unit tests for the capture data wire format: buffer-capture pools (one payload
// plus a range table per pass), the panel's handling of buffer data that arrives
// before its command batch, and per-render-pass texture data in the local store
// and the saved capture.
//
// Run with: node --test test/unit/

import { test } from "node:test";
import assert from "node:assert/strict";

import { CaptureData } from "../../src/devtools/capture_data.js";
import { LocalCaptureStore, applyBufferPool } from "../../src/utils/local_capture.js";
import { encodeBase64 } from "../../src/utils/base64.js";
import { Actions } from "../../src/utils/actions.js";
import { encodeCaptureBinaryParts, decodeCaptureBinary } from "../../src/utils/capture_binary.js";
import { importCaptureJson } from "../../src/devtools/capture_import.js";

function poolBytes(n) {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; ++i) {
    bytes[i] = (i * 13 + 7) & 255;
  }
  return bytes;
}

function command(i, method = "setVertexBuffer") {
  return { commandId: i, method, args: [], object: 1, class: "GPURenderPassEncoder", result: 0 };
}

test("applyBufferPool: records sharing a range share one view", () => {
  const pool = poolBytes(32);
  // [commandId, entryIndex, offset, size, originalSize]
  const ranges = [1, 0, 0, 16, 0, 2, 0, 0, 16, 0, 3, 1, 16, 12, 100];
  const out = [];
  applyBufferPool(pool, ranges, (commandId, entryIndex, bytes, originalSize) => {
    out.push({ commandId, entryIndex, bytes, originalSize });
  });
  assert.equal(out.length, 3);
  assert.equal(out[0].bytes, out[1].bytes, "identical ranges alias one Uint8Array");
  assert.deepEqual([...out[2].bytes], [...pool.subarray(16, 28)]);
  assert.equal(out[2].entryIndex, 1);
  assert.equal(out[2].originalSize, 100);
});

test("applyBufferPool: skips a record past the end of the pool", () => {
  const out = [];
  applyBufferPool(poolBytes(8), [1, 0, 4, 8, 0, 2, 0, 0, 8, 0], (id) => out.push(id));
  assert.deepEqual(out, [2]);
});

test("CaptureData.captureBufferPool: decodes a multi-chunk pool once and assigns every range", () => {
  const cd = new CaptureData({ getObject: () => null });
  cd.captureFrameResults({ frame: 1, serial: 1, count: 3, batches: 1 });
  cd.captureFrameCommands({ frame: 1, index: 0, count: 3, commands: [command(0), command(1), command(2)] });
  const pool = poolBytes(24);
  const ranges = [0, 0, 0, 8, 0, 1, 0, 0, 8, 0, 2, 3, 8, 16, 0];
  cd.captureBuffers({ count: 3, chunkCount: 2 });
  cd.captureBufferPool({ poolId: 7, ranges, offset: 0, size: 24, index: 0, count: 2, chunk: encodeBase64(pool.subarray(0, 16)) });
  assert.equal(cd.commands[0].bufferData, undefined, "nothing assigned before the pool is complete");
  cd.captureBufferPool({ poolId: 7, ranges, offset: 16, size: 24, index: 1, count: 2, chunk: encodeBase64(pool.subarray(16)) });
  assert.deepEqual([...cd.commands[0].bufferData[0]], [...pool.subarray(0, 8)]);
  assert.equal(cd.commands[0].bufferData[0], cd.commands[1].bufferData[0]);
  assert.deepEqual([...cd.commands[2].bufferData[3]], [...pool.subarray(8, 24)]);
  assert.equal(cd.commands[2].isBufferDataLoaded[3], true);
  assert.equal(cd.getCaptureStatus(), "", "loading counters return to zero");
});

test("CaptureData: buffer data that arrives before its batch lands on the right command", () => {
  const cd = new CaptureData({ getObject: () => null });
  cd.captureFrameResults({ frame: 1, serial: 1, count: 4, batches: 2 });
  // Data for command 3 (in the second batch) and command 1 (first batch) arrives early.
  const pool = poolBytes(8);
  cd.captureBuffers({ count: 2, chunkCount: 1 });
  cd.captureBufferPool({ poolId: 1, ranges: [3, 0, 0, 4, 0, 1, 0, 4, 4, 0], offset: 0, size: 8, index: 0, count: 1,
    chunk: encodeBase64(pool) });
  cd.captureFrameCommands({ frame: 1, index: 0, count: 2, commands: [command(0), command(1)] });
  assert.equal(cd.commands[0].bufferData, undefined);
  assert.deepEqual([...cd.commands[1].bufferData[0]], [...pool.subarray(4, 8)]);
  assert.equal(cd._pendingCommandBufferData.size, 1, "the second batch's data stays pending");
  cd.captureFrameCommands({ frame: 1, index: 2, count: 2, commands: [command(2), command(3)] });
  assert.equal(cd.commands[2].bufferData, undefined);
  assert.deepEqual([...cd.commands[3].bufferData[0]], [...pool.subarray(0, 4)]);
  assert.equal(cd._pendingCommandBufferData.size, 0);
});

test("CaptureData: legacy CaptureBufferData chunks before their batch are kept in the Map", () => {
  const cd = new CaptureData({ getObject: () => null });
  cd.captureFrameResults({ frame: 1, serial: 1, count: 3, batches: 1 });
  const bytes = poolBytes(4);
  cd.captureBuffers({ count: 1, chunkCount: 1 });
  cd.captureBufferData({ commandId: 2, entryIndex: 1, offset: 0, size: 4, index: 0, count: 1, chunk: encodeBase64(bytes) });
  assert.equal(Object.keys(cd._pendingCommandBufferData).length, 0, "no expando properties on the Map");
  assert.equal(cd._pendingCommandBufferData.size, 1);
  cd.captureFrameCommands({ frame: 1, index: 0, count: 3, commands: [command(0), command(1), command(2)] });
  assert.deepEqual([...cd.commands[2].bufferData[1]], [...bytes]);
  assert.equal(cd._pendingCommandBufferData.size, 0);
});

test("CaptureData: deferred texture ids from CaptureFrameResults", () => {
  const cd = new CaptureData({ getObject: () => null });
  cd.captureFrameResults({ frame: 1, serial: 1, count: 0, batches: 0, deferredTextures: [5, 9] });
  assert.deepEqual([...cd.deferredTextures], [5, 9]);
});

function textureDescriptor() {
  return JSON.stringify({ size: [2, 2, 1], format: "rgba8unorm", usage: 16 });
}

test("LocalCaptureStore: pools, per-pass texture data, and a deduplicated .wgpuc round trip", async () => {
  const store = new LocalCaptureStore();
  store.processMessage({ action: Actions.AddObject, id: 5, type: "Texture", descriptor: textureDescriptor() });
  store.processMessage({ action: Actions.CaptureFrameResults, frame: 3, serial: 1, count: 3, batches: 1 });
  store.processMessage({ action: Actions.CaptureFrameCommands, frame: 3, index: 0, count: 3,
    commands: [command(0), command(1), command(2)] });

  const pool = poolBytes(16);
  // Commands 0 and 1 bound the same range; command 2 a truncated one.
  store.processMessage({ action: Actions.CaptureBufferPool, poolId: 1, offset: 0, size: 16, index: 0, count: 1,
    ranges: [0, 0, 0, 8, 0, 1, 0, 0, 8, 0, 2, 0, 8, 8, 64], chunk: pool });

  // Pass 0 and pass 10 render to texture 5 (different contents); the latest is pass 10.
  const pass0 = new Uint8Array(16).fill(1);
  const pass10 = new Uint8Array(16).fill(2);
  store.processMessage({ action: Actions.CaptureTextureData, id: 5, passId: 0, mipLevel: 0, offset: 0, size: 16, index: 0, count: 1, chunk: pass0 });
  // A chunked readback.
  store.processMessage({ action: Actions.CaptureTextureData, id: 5, passId: 10, mipLevel: 0, offset: 0, size: 16, index: 0, count: 2, chunk: pass10.subarray(0, 8) });
  store.processMessage({ action: Actions.CaptureTextureData, id: 5, passId: 10, mipLevel: 0, offset: 8, size: 16, index: 1, count: 2, chunk: encodeBase64(pass10.subarray(8)) });

  const stream = store.buildCaptureStream("test");
  const tex = stream.metadata.objects["5"];
  assert.deepEqual(tex.passData.map((p) => p.passId), [0, 10]);
  assert.equal(tex.mipData[0].__payloadId, tex.passData[1].__payloadId, "latest data shares the last pass's payload");
  const cmds = stream.metadata.commands;
  assert.equal(cmds[0].bufferData[0].__payloadId, cmds[1].bufferData[0].__payloadId, "shared range written once");
  assert.equal(cmds[2].bufferData[0].byteLength, 64);
  assert.deepEqual(cmds[2].bufferData[0].__truncated, { byteLength: 64, capturedBytes: 8 });
  // texture: pass0, pass10 (= latest); buffers: shared range, truncated range.
  assert.equal(stream.payloads.length, 4);

  // Save as .wgpuc and load it back.
  const { parts } = encodeCaptureBinaryParts(stream);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const file = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    file.set(p, o);
    o += p.length;
  }
  const { metadata, payloads } = decodeCaptureBinary(file);
  const objects = new Map();
  const imported = await importCaptureJson(metadata, { capturedObjects: objects, getObject: (id) => objects.get(id) }, 100, payloads);
  const obj = objects.get(105);
  assert.deepEqual([...obj.imageData[0]], [...pass10]);
  assert.deepEqual([...obj.passImageData.get(0).bytes], [...pass0]);
  assert.deepEqual([...obj.passImageData.get(10).bytes], [...pass10]);
  assert.deepEqual([...imported.commands[1].bufferData[0]], [...pool.subarray(0, 8)]);
  assert.deepEqual([...imported.commands[2].bufferData[0]], [...pool.subarray(8, 16)]);
});

test("LocalCaptureStore: a pool that arrives before its commands is applied when they land", () => {
  const store = new LocalCaptureStore();
  store.processMessage({ action: Actions.CaptureFrameResults, frame: 1, serial: 1, count: 1, batches: 1 });
  const pool = poolBytes(4);
  store.processMessage({ action: Actions.CaptureBufferPool, poolId: 1, offset: 0, size: 4, index: 0, count: 1,
    ranges: [0, 2, 0, 4, 0], chunk: pool });
  store.processMessage({ action: Actions.CaptureFrameCommands, frame: 1, index: 0, count: 1, commands: [command(0)] });
  const record = store.buildCaptureStream("test").metadata.commands[0];
  assert.equal(record.bufferData[0].entryIndex, 2);
});
