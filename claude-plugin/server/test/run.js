// Node test suite for the WebGPU Inspector bridge server's pure logic:
// binary (WGPUCAP) capture round-trips, legacy NDJSON/JSON loads, payload
// truncation markers, vertex decode math, and per-draw state resolution. No
// browser or MCP SDK needed.
//
//   node claude-plugin/server/test/run.js

import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  stripHeavy,
  resolvePayloadBytes,
  getDrawState,
  decodeVertexBufferBytes,
  decodeVertexBuffer,
  diffDraws,
  summarize,
  analyzePerformance,
  analyzeRenderPasses
} from "../analysis.js";
import { CaptureStore } from "../capture-store.js";
import { Bridge } from "../bridge.js";
import { isCaptureBinary, decodeCaptureBinary } from "../capture-binary.js";
import { captureStreamToLines } from "../../../src/utils/local_capture.js";
// The browser-side twin of capture-binary.js — cross-codec tests below keep
// the two implementations agreeing on the format.
import {
  encodeCaptureBinaryParts as pageEncodeBinaryParts,
  decodeCaptureBinary as pageDecodeBinary
} from "../../../src/utils/capture_binary.js";

function concatParts(parts) {
  return Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok  ${name}\n`);
  } catch (e) {
    failures.push({ name, e });
    process.stdout.write(`FAIL  ${name}\n      ${e.message}\n`);
  }
}

// --- Fixtures --------------------------------------------------------------

// Two interleaved vertices: pos float32x3 @0, uv float32x2 @12, arrayStride 20.
function vertexBytes() {
  const f = new Float32Array([1, 2, 3, 0.5, 0.5, 4, 5, 6, 0.25, 0.75]);
  return Buffer.from(f.buffer.slice(0));
}

function syntheticCapture() {
  return {
    schemaVersion: "1.1",
    frame: 7,
    objects: {
      10: {
        id: 10, type: "RenderPipeline", label: "gbuffer-pipe",
        descriptor: {
          vertex: {
            buffers: [
              {
                arrayStride: 20,
                attributes: [
                  { shaderLocation: 0, format: "float32x3", offset: 0 },
                  { shaderLocation: 1, format: "float32x2", offset: 12 }
                ]
              }
            ]
          }
        }
      },
      20: { id: 20, type: "Buffer", label: "positions", descriptor: { size: 40 }, size: 40 }
    },
    commands: [
      { index: 0, method: "beginRenderPass", object: 5, result: 6, args: [{ label: "gbuffer" }] },
      { index: 1, method: "setPipeline", object: 6, args: [{ __id: 10 }] },
      {
        index: 2, method: "setVertexBuffer", object: 6, args: [0, { __id: 20 }, 0],
        bufferData: [{ entryIndex: 0, byteLength: 40, __payloadId: 0, __typedArray: "Uint8Array", __byteLength: 40 }]
      },
      { index: 3, method: "draw", object: 6, args: [3, 1, 0, 0] },
      { index: 4, method: "end", object: 6 }
    ],
    validationErrors: []
  };
}

// --- Tests -----------------------------------------------------------------

await test("decodeVertexBufferBytes decodes interleaved float attributes", () => {
  const layout = {
    arrayStride: 20,
    attributes: [
      { shaderLocation: 0, format: "float32x3", offset: 0 },
      { shaderLocation: 1, format: "float32x2", offset: 12 }
    ]
  };
  const out = decodeVertexBufferBytes(vertexBytes(), layout, 2, 0);
  assert.equal(out.vertexCount, 2);
  assert.deepEqual(out.vertices[0].attributes[0].value, [1, 2, 3]);
  assert.deepEqual(out.vertices[0].attributes[1].value, [0.5, 0.5]);
  assert.deepEqual(out.vertices[1].attributes[0].value, [4, 5, 6]);
  assert.deepEqual(out.vertices[1].attributes[1].value, [0.25, 0.75]);
});

await test("decodeVertexBufferBytes normalizes unorm8 and stops at truncation", () => {
  const bytes = Buffer.from([0, 255, 128, 0]); // 1 vertex of unorm8x2 (uses 2 bytes)
  const layout = { arrayStride: 2, attributes: [{ shaderLocation: 0, format: "unorm8x2", offset: 0 }] };
  const out = decodeVertexBufferBytes(bytes, layout, 8, 0);
  assert.equal(out.vertices[0].attributes[0].value[0], 0);
  assert.equal(out.vertices[0].attributes[0].value[1], 1);
  // Only 2 full vertices fit in 4 bytes; the loop stops cleanly.
  assert.equal(out.vertexCount, 2);
});

await test("getDrawState resolves pipeline, layout, and vertex buffer command", () => {
  const cap = syntheticCapture();
  const ds = getDrawState(cap, 3);
  assert.equal(ds.pipeline.id, 10);
  assert.equal(ds.pipeline.label, "gbuffer-pipe");
  assert.equal(ds.vertexBuffers.length, 1);
  assert.equal(ds.vertexBuffers[0].slot, 0);
  assert.equal(ds.vertexBuffers[0].bufferId, 20);
  assert.equal(ds.vertexBuffers[0].bufferDataCommandIndex, 2);
  assert.equal(ds.vertexBuffers[0].layout.arrayStride, 20);
  assert.equal(ds.vertexBuffers[0].layout.attributes.length, 2);
});

await test("getDrawState rejects a non-draw command", () => {
  const ds = getDrawState(syntheticCapture(), 1);
  assert.ok(ds.error && /not a draw/.test(ds.error));
});

await test("decodeVertexBuffer auto-derives layout from the following draw", () => {
  const cap = syntheticCapture();
  const bytes = vertexBytes();
  const resolver = (pid) => (pid === 0 ? bytes : null);
  const out = decodeVertexBuffer(cap, { commandIndex: 2, firstN: 2 }, resolver);
  assert.equal(out.slot, 0);
  assert.equal(out.bufferId, 20);
  assert.deepEqual(out.vertices[1].attributes[1].value, [0.25, 0.75]);
});

await test("stripHeavy turns payload refs into compact omitted markers", () => {
  const stripped = stripHeavy({
    foo: { __payloadId: 3, __typedArray: "Uint8Array", __length: 64, __byteLength: 64, __truncated: { byteLength: 1000, capturedBytes: 64 } }
  });
  assert.equal(stripped.foo.__base64Omitted, true);
  assert.equal(stripped.foo.__payloadId, 3);
  assert.deepEqual(stripped.foo.truncated, { byteLength: 1000, capturedBytes: 64 });
});

await test("resolvePayloadBytes handles both payloadId and inline base64", () => {
  const bytes = Buffer.from([1, 2, 3, 4]);
  assert.equal(resolvePayloadBytes({ __payloadId: 0 }, () => bytes), bytes);
  const inline = resolvePayloadBytes({ __base64: bytes.toString("base64") });
  assert.deepEqual([...inline], [1, 2, 3, 4]);
});

await test("diffDraws reports identical and changed bindings", () => {
  // Two draws sharing a pipeline but binding different vertex buffers.
  const cap = syntheticCapture();
  cap.commands.push(
    { index: 5, method: "beginRenderPass", object: 5, result: 7, args: [{ label: "gbuffer" }] },
    { index: 6, method: "setPipeline", object: 7, args: [{ __id: 10 }] },
    { index: 7, method: "setVertexBuffer", object: 7, args: [0, { __id: 99 }, 0] },
    { index: 8, method: "draw", object: 7, args: [3, 1, 0, 0] },
    { index: 9, method: "end", object: 7 }
  );
  const diff = diffDraws(cap, 3, 8);
  assert.equal(diff.identical, false);
  assert.ok(diff.differences.some((d) => d.field === "vertexBuffer[0].bufferId" && d.a === 20 && d.b === 99));
});

await test("CaptureStore round-trips a live capture (addLive -> getPayload -> reload)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wgpucap-"));
  try {
    const bytes = vertexBytes();
    const payloads = new Map([[0, { typedArray: "Uint8Array", base64: bytes.toString("base64") }]]);
    const store = new CaptureStore({ dir });
    await store.init();
    const meta = await store.addLive({ metadata: syntheticCapture(), payloads }, { pageName: "t" });

    const got = store.getPayload(meta.id, 0);
    assert.deepEqual([...got], [...bytes]);
    assert.equal(meta.totalCommands, 5);

    // Persisted as a WGPUCAP binary file; reload it in a fresh store.
    assert.ok(meta.path.endsWith(".wgpuc"));
    const store2 = new CaptureStore({ dir });
    const meta2 = await store2.addFile(meta.path);
    assert.deepEqual([...store2.getPayload(meta2.id, 0)], [...bytes]);
    assert.equal(summarize(store2.getJson(meta2.id)).frame, 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("CaptureStore loads a legacy 1.0 inline-base64 capture file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wgpucap-"));
  try {
    const bytes = vertexBytes();
    const legacy = syntheticCapture();
    // Inline the payload the old way and drop the ref form.
    legacy.schemaVersion = "1.0";
    legacy.commands[2].bufferData = [{
      entryIndex: 0, byteLength: 40,
      __typedArray: "Uint8Array", __length: 40, __base64: bytes.toString("base64")
    }];
    const p = join(dir, "legacy.json");
    await writeFile(p, JSON.stringify(legacy), "utf8");

    const store = new CaptureStore({ dir });
    const meta = await store.addFile(p);
    const cap = store.getJson(meta.id);
    // Inline payloads resolve without a store payload map.
    const entry = cap.commands[2].bufferData[0];
    assert.deepEqual([...resolvePayloadBytes(entry)], [...bytes]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("page captureStreamToLines round-trips through the server loader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wgpucap-"));
  try {
    const bytes = vertexBytes();
    // Mimic what the page builds: metadata with a payload ref + the payload list.
    const metadata = syntheticCapture();
    const stream = { metadata, payloads: [{ id: 0, typedArray: "Uint8Array", bytes }] };
    const lines = captureStreamToLines(stream);
    const p = join(dir, "stream.json");
    await writeFile(p, lines.join(""), "utf8");

    const store = new CaptureStore({ dir });
    const meta = await store.addFile(p);
    assert.equal(meta.frame, 7);
    assert.deepEqual([...store.getPayload(meta.id, 0)], [...bytes]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("binary codec: page encoder and server decoder agree on the format", () => {
  const bytes = vertexBytes();
  const odd = Buffer.from([9, 8, 7]); // odd length exercises 8-byte padding
  const stream = {
    metadata: syntheticCapture(),
    payloads: [
      { id: 0, typedArray: "Uint8Array", bytes },
      { id: 1, typedArray: "Uint8Array", bytes: odd }
    ]
  };
  const file = concatParts(pageEncodeBinaryParts(stream).parts);

  // The front of the file is readable text: header line + metadata JSON.
  assert.ok(isCaptureBinary(file));
  const text = file.toString("utf8", 0, 64);
  assert.ok(text.startsWith("WGPUCAP 1 "), `header was ${JSON.stringify(text.slice(0, 16))}`);
  assert.ok(text.includes('{"schemaVersion"'));

  // Server decoder reads what the page encoder wrote.
  const { metadata, payloads } = decodeCaptureBinary(file);
  assert.equal(metadata.frame, 7);
  assert.deepEqual([...payloads.get(0)], [...bytes]);
  assert.deepEqual([...payloads.get(1)], [9, 8, 7]);
  // Payloads are 8-aligned so loaders can view them as any TypedArray.
  assert.deepEqual(metadata.payloadTable, [[0, bytes.length], [40, 3]]);

  // And the page decoder reads it too (panel "Load Capture" path).
  const pageSide = pageDecodeBinary(new Uint8Array(file));
  assert.deepEqual([...pageSide.payloads.get(1)], [9, 8, 7]);
});

await test("binary codec: truncated file loads with the cut payload omitted", () => {
  const stream = {
    metadata: syntheticCapture(),
    payloads: [
      { id: 0, typedArray: "Uint8Array", bytes: Buffer.alloc(8).fill(1) },
      { id: 1, typedArray: "Uint8Array", bytes: Buffer.alloc(64).fill(2) }
    ]
  };
  const file = concatParts(pageEncodeBinaryParts(stream).parts);
  const cut = file.subarray(0, file.length - 32); // slices into payload 1
  const { metadata, payloads } = decodeCaptureBinary(cut);
  assert.equal(metadata.frame, 7);
  assert.deepEqual([...payloads.get(0)], [...Buffer.alloc(8).fill(1)]);
  assert.equal(payloads.has(1), false);
});

await test("binary capture file loads through CaptureStore.addFile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wgpucap-"));
  try {
    const bytes = vertexBytes();
    const stream = { metadata: syntheticCapture(), payloads: [{ id: 0, typedArray: "Uint8Array", bytes }] };
    const p = join(dir, "frame.wgpuc");
    await writeFile(p, concatParts(pageEncodeBinaryParts(stream).parts));

    const store = new CaptureStore({ dir });
    const meta = await store.addFile(p);
    assert.equal(meta.frame, 7);
    assert.deepEqual([...store.getPayload(meta.id, 0)], [...bytes]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("bridge upload sniffs binary and legacy NDJSON bodies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wgpucap-"));
  const PORT = 47823;
  const store = new CaptureStore({ dir });
  await store.init();
  const bridge = new Bridge({ port: PORT, host: "127.0.0.1", store });
  assert.equal(await bridge.start(), true);
  try {
    const bytes = vertexBytes();
    const stream = { metadata: syntheticCapture(), payloads: [{ id: 0, typedArray: "Uint8Array", bytes }] };

    // Binary body (what the page's bridge client uploads now).
    const binBody = concatParts(pageEncodeBinaryParts(stream).parts);
    let res = await fetch(`http://127.0.0.1:${bridge.port}/capture/test-bin`, { method: "POST", body: binBody });
    assert.equal(res.status, 200);
    let captureId = (await res.json()).captureId;
    assert.deepEqual([...store.getPayload(captureId, 0)], [...bytes]);

    // Legacy NDJSON body (older instrumented pages).
    const ndjsonBody = captureStreamToLines(stream).join("");
    res = await fetch(`http://127.0.0.1:${bridge.port}/capture/test-ndjson`, { method: "POST", body: ndjsonBody });
    assert.equal(res.status, 200);
    captureId = (await res.json()).captureId;
    assert.deepEqual([...store.getPayload(captureId, 0)], [...bytes]);
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

await test("Bridge binds a free port and stop() releases it for reuse", async () => {
  const PORT = 47821; // uncommon; avoids the real 9690 a running server may hold
  const b = new Bridge({ port: PORT, host: "127.0.0.1" });
  assert.equal(await b.start(), true);
  assert.equal(b.isListening(), true);
  await b.stop();
  assert.equal(b.isListening(), false);
  // The port must be free again immediately — this is what prevents an orphaned
  // process from blocking the next launch's bind.
  const b2 = new Bridge({ port: PORT, host: "127.0.0.1" });
  assert.equal(await b2.start(), true);
  await b2.stop();
});

await test("Bridge start() on a busy port falls back to an OS-assigned port", async () => {
  const PORT = 47822;
  const holder = new Bridge({ port: PORT, host: "127.0.0.1" });
  assert.equal(await holder.start(), true);
  try {
    // The `ws` library re-emits an EADDRINUSE on the WebSocketServer; without an
    // "error" handler that crashes the whole process. With the handler, a busy
    // port is non-fatal — and rather than disabling live capture (which silently
    // broke every concurrent session that lost the race for the default port),
    // start() now falls back to an OS-assigned free port so this bridge still
    // listens. If the WSS-crash regresses, this process dies here (no summary).
    const second = new Bridge({ port: PORT, host: "127.0.0.1" });
    assert.equal(await second.start(), true);
    assert.equal(second.isListening(), true);
    // It must have bound a *different* port, not the busy one.
    assert.notEqual(second.port, PORT);
    assert.equal(typeof second.port, "number");
    await second.stop();
  } finally {
    await holder.stop();
  }
});

// --- Tile-based GPU diagnosis: targets, order, frames, GPU class, timing ------

// Two encoders recorded as "post" then "scene" but submitted scene first; an
// MSAA scene pass with depth; timestamps that overlap as on a tile-based GPU.
function deferredCapture({ vendor = "apple", overlap = true } = {}) {
  const r = (id) => ({ __id: id });
  const pass = (enc, id, label, descriptor, timing) => [
    { class: "GPUCommandEncoder", method: "beginRenderPass", object: enc, result: id, args: [{ label, ...descriptor }], ...timing },
    { class: "GPURenderPassEncoder", method: "draw", object: id, args: [3] },
    { class: "GPURenderPassEncoder", method: "end", object: id, args: [] }
  ];
  const t = (start, duration) => ({ startTime: start, endTime: start + duration, duration });
  return {
    schemaVersion: "1.1",
    frame: 3,
    frameStats: { avgFrameMs: 33.3, refreshMs: 16.7, cpuSubmitMs: 2, skippedTotal: 0 },
    objects: {
      1: { type: "Adapter", descriptor: { vendor, architecture: "" } },
      2: { type: "CanvasContext", descriptor: { format: "bgra8unorm", width: 1280, height: 720, cssWidth: 640, cssHeight: 360, devicePixelRatio: 2 } },
      10: { type: "Texture", label: "msaa color", descriptor: { size: [640, 360, 1], format: "rgba16float", sampleCount: 4 } },
      11: { type: "Texture", label: "msaa depth", descriptor: { size: [640, 360, 1], format: "depth24plus-stencil8", sampleCount: 4 } },
      12: { type: "Texture", label: "resolved", descriptor: { size: [640, 360, 1], format: "rgba16float" } },
      13: { type: "Texture", label: "canvas", descriptor: { size: [1280, 720, 1], format: "bgra8unorm" } },
      20: { type: "TextureView", texture: r(10), descriptor: {} },
      21: { type: "TextureView", texture: r(11), descriptor: {} },
      22: { type: "TextureView", texture: r(12), descriptor: {} },
      23: { type: "TextureView", texture: r(13), descriptor: {} }
    },
    commands: [
      { class: "GPUDevice", method: "createCommandEncoder", object: 0, args: [], result: 200 },
      ...pass(200, 201, "post", { colorAttachments: [{ view: r(23), loadOp: "clear", storeOp: "store" }] },
        overlap ? t(1, 9.111111) : t(20, 2.111111)),
      { class: "GPUCommandEncoder", method: "finish", object: 200, args: [], result: 202 },
      { class: "GPUDevice", method: "createCommandEncoder", object: 0, args: [], result: 100 },
      ...pass(100, 101, "scene", {
        colorAttachments: [{ view: r(20), resolveTarget: r(22), loadOp: "clear", storeOp: "discard" }],
        depthStencilAttachment: { view: r(21), depthLoadOp: "clear", depthStoreOp: "discard" }
      }, overlap ? t(0, 9.555555) : t(0, 9.555555)),
      { class: "GPUCommandEncoder", method: "finish", object: 100, args: [], result: 102 },
      { class: "GPUQueue", method: "submit", object: 5, args: [[r(102), r(202)]] }
    ],
    validationErrors: []
  };
}

await test("analyzeRenderPasses counts depth bytes and the MSAA texture, in execution order", () => {
  const passes = analyzeRenderPasses(deferredCapture());
  // Recorded post-then-scene, executed scene-then-post.
  assert.deepEqual(passes.map((p) => p.label), ["scene", "post"]);
  assert.deepEqual(passes.map((p) => p.executionIndex), [0, 1]);
  assert.deepEqual(passes.map((p) => p.pass), [1, 0], "pass keeps its recorded-order number");
  const scene = passes[0].target;
  assert.equal(scene.sampleCount, 4, "the attachment's own texture, not its resolve target");
  assert.equal(scene.colorBytesPerPixel, 8);
  assert.equal(scene.depthBytesPerPixel, 5);
  assert.equal(scene.bytesPerPixel, 13);
  assert.equal(scene.depthFormat, "depth24plus-stencil8");
  assert.equal(passes[0].fillWorkload, 640 * 360 * 4 * 13);
  assert.equal(passes[0].resolutionScale, 0.5);
  assert.equal(passes[1].resolutionScale, 1);
});

await test("summarize reports the GPU, the canvas and whether the timestamps can be ranked", () => {
  const s = summarize(deferredCapture());
  assert.deepEqual(s.gpu, { vendor: "apple", architecture: "", tileBased: true, family: "Apple GPU" });
  assert.equal(s.canvas.width, 1280);
  assert.equal(s.canvas.devicePixelRatio, 2);
  assert.equal(s.timing.reliable, false);
  assert.match(s.timing.reason, /overlap/);
  assert.equal(s.gpuTiming.slowestPass, undefined, "no slowest pass is named from overlapping timestamps");
  const ok = summarize(deferredCapture({ vendor: "nvidia", overlap: false }));
  assert.equal(ok.gpu.tileBased, false);
  assert.deepEqual(ok.timing, { reliable: true });
  assert.equal(ok.gpuTiming.slowestPass.label, "scene");
  assert.equal(summarize(syntheticCapture()).gpu.tileBased, null, "no adapter info: unknown, not false");
});

await test("analyzePerformance ranks by modeled workload when the timestamps are not reliable", () => {
  const unreliable = analyzePerformance(deferredCapture());
  assert.equal(unreliable.timing.reliable, false);
  assert.match(unreliable.rankedBy, /modeled fill workload/);
  // post: 1280x720 x 4 = 3.7M; scene: 640x360 x 4 samples x 13 = 12.0M.
  assert.deepEqual(unreliable.passes.map((p) => p.label), ["scene", "post"]);
  assert.ok(unreliable.passes.every((p) => p.gpuPercent === undefined));
  assert.equal(unreliable.passes[0].workloadPercent, 76.5);
  assert.ok(!unreliable.issues.some((i) => i.code === "gpu-hotspot"));
  assert.ok(unreliable.suggestions.some((x) => /Tile-based GPU/.test(x)));
  assert.ok(unreliable.suggestions.some((x) => /ablate_passes/.test(x)));
  const reliable = analyzePerformance(deferredCapture({ vendor: "nvidia", overlap: false }));
  assert.equal(reliable.rankedBy, "GPU ms");
  assert.equal(reliable.passes[0].label, "scene");
  assert.equal(reliable.passes[0].gpuPercent, 81.9);
  assert.ok(reliable.issues.some((i) => i.code === "gpu-hotspot"));
});

await test("a multi-frame capture lists its frames and can be analyzed one frame at a time", () => {
  const one = deferredCapture({ overlap: false }).commands;
  // The second frame renders its scene at a lower resolution.
  const cap = deferredCapture({ overlap: false });
  cap.objects[14] = { type: "Texture", label: "msaa color low", descriptor: { size: [320, 180, 1], format: "rgba16float", sampleCount: 4 } };
  cap.objects[24] = { type: "TextureView", texture: { __id: 14 }, descriptor: {} };
  const second = JSON.parse(JSON.stringify(one));
  const scene = second.find((c) => c.method === "beginRenderPass" && c.args[0].label === "scene");
  scene.args[0].colorAttachments[0].view = { __id: 24 };
  delete scene.args[0].depthStencilAttachment;
  cap.commands = [...one, ...second];
  cap.frames = [
    { frame: 3, commandStart: 0, commandCount: one.length },
    { frame: 4, commandStart: one.length, commandCount: second.length }
  ];
  const s = summarize(cap);
  assert.equal(s.frameCount, 2);
  assert.equal(s.stats.renderPasses, 4, "the default is still every frame together");
  assert.match(s.framesNote, /2 frames/);
  assert.deepEqual(s.frames.map((f) => [f.frame, f.frameNumber, f.renderPasses, f.draws]), [[0, 3, 2, 2], [1, 4, 2, 2]]);
  assert.deepEqual(s.frames[0].commandRange, [0, one.length - 1]);
  assert.equal(s.frames[0].gpuMs, 11.667);
  // Both passes have one draw, so the larger target is the main one.
  assert.deepEqual(s.frames[0].mainTarget, { width: 1280, height: 720, pass: "post" });
  const f1 = summarize(cap, { frame: 1 });
  assert.equal(f1.selectedFrame, 1);
  assert.equal(f1.stats.renderPasses, 2);
  assert.equal(f1.totalCommands, second.length);
  assert.equal(f1.passes[0].commandRange[0], one.length + 1, "command indices stay the capture's");
  const p1 = analyzePerformance(cap, { frame: 1 });
  assert.deepEqual(p1.frame, { frame: 1, of: 2 });
  assert.deepEqual(p1.passes.find((p) => p.label === "scene").target.width, 320);
  assert.equal(p1.passes.find((p) => p.label === "scene").resolutionScale, 0.25);
  assert.equal(analyzePerformance(cap, { frame: 0 }).passes.find((p) => p.label === "scene").resolutionScale, 0.5);
  assert.throws(() => summarize(cap, { frame: 5 }), /frames 0 to 1/);
  // A capture without frame boundaries is one frame, as before.
  assert.equal(summarize(syntheticCapture()).frameCount, 1);
  assert.equal(summarize(syntheticCapture()).frames, undefined);
});

await test("the bridge forwards a pass ablation request and its result", async () => {
  const bridge = new Bridge({ port: 0, host: "127.0.0.1" });
  const sent = [];
  bridge._listening = true;
  bridge._pages.set("p1", { pageId: "p1", ws: { send: (text) => sent.push(JSON.parse(text)) } });
  const pending = bridge.requestAblatePasses({ pass: "gbuffer", frames: 30 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "ablatePasses");
  assert.equal(sent[0].pass, "gbuffer");
  assert.equal(sent[0].frames, 30);
  assert.equal(sent[0].warmupFrames, 20);
  assert.deepEqual(sent[0].modes, ["scissor", "skip-draws"]);
  bridge._onPageMessage(bridge._pages.get("p1"), { type: "ablateResult", requestId: sent[0].requestId, passes: [{ pass: "gbuffer" }] });
  assert.equal((await pending).passes[0].pass, "gbuffer");
  const failing = bridge.requestAblatePasses({});
  bridge._onPageMessage(bridge._pages.get("p1"), { type: "ablateResult", requestId: sent[1].requestId, error: "no labels" });
  await assert.rejects(failing, /no labels/);
});

// --- Summary ---------------------------------------------------------------

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) {
  process.exit(1);
}
