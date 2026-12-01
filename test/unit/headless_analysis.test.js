// Unit tests for the capture analyses the Claude Code plugin runs outside the
// panel (src/devtools/headless_analysis.js), on a capture in the exported
// (Save Capture) format.
//
// Run with: node --test test/unit/

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  compareCaptures,
  debugShader,
  getBottlenecks,
  getFrameIssues,
  getRenderGraph,
  getShaderFlameGraph,
  openCapture,
} from "../../src/devtools/headless_analysis.js";

const CODE = `
@vertex fn vs(@location(0) p : vec3f) -> @builtin(position) vec4f {
  let scaled = p * 2.0;
  return vec4f(scaled, 1.0);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0, 0.5, 0.25, 1.0); }`;

const ref = (id) => ({ __id: id });

function exported({ code = CODE, label = "main" } = {}) {
  const vertices = new Float32Array([0, 0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 0.25]);
  const payloads = new Map([[0, new Uint8Array(vertices.buffer)]]);
  const data = {
    schemaVersion: "1.1",
    frame: 7,
    objects: {
      1: { type: "ShaderModule", label: "tri", descriptor: { code } },
      2: { type: "RenderPipeline", descriptor: {
        layout: "auto",
        vertex: { module: ref(1), entryPoint: "vs", buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }] },
        fragment: { module: ref(1), entryPoint: "fs", targets: [{ format: "rgba8unorm" }] },
      } },
      3: { type: "Texture", label: "target", descriptor: { size: [64, 64, 1], format: "rgba8unorm", usage: 0x10 } },
      4: { type: "TextureView", texture: ref(3), descriptor: {} },
      5: { type: "Buffer", descriptor: { size: 36, usage: 0x20 } },
    },
    commands: [
      { method: "createCommandEncoder", object: 0, args: [], result: 100 },
      { method: "beginRenderPass", object: 100, result: 101, args: [{ label, colorAttachments: [{ view: ref(4), loadOp: "clear", storeOp: "store" }] }] },
      { method: "setPipeline", object: 101, args: [ref(2)] },
      { method: "setVertexBuffer", object: 101, args: [0, ref(5)], bufferData: [{ __typedArray: "Uint8Array", __payloadId: 0, entryIndex: 0 }] },
      { method: "draw", object: 101, args: [3] },
      { method: "end", object: 101, args: [] },
      { method: "finish", object: 100, args: [], result: 102 },
      { method: "submit", object: 2, args: [[ref(102)]] },
    ],
  };
  return { data, payloads };
}

async function open(options) {
  const { data, payloads } = exported(options);
  return openCapture(data, payloads);
}

test("headless: the render graph names passes and command indices", async () => {
  const session = await open();
  const graph = getRenderGraph(session);
  assert.equal(graph.passes.length, 1);
  assert.equal(graph.passes[0].label, "main");
  assert.equal(graph.passes[0].commandIndex, 1);
  assert.equal(graph.passes[0].draws, 1);
  assert.ok(graph.resources.some((r) => r.name.includes("target")));
  // The result is plain JSON: no object graph leaks through.
  assert.doesNotThrow(() => JSON.stringify(graph));
});

test("headless: frame issues are JSON with command indices", async () => {
  const session = await open();
  const issues = getFrameIssues(session);
  assert.equal(typeof issues.total, "number");
  for (const f of issues.findings) {
    assert.ok(f.commandIndices.every((i) => Number.isInteger(i)));
  }
});

test("headless: debug_shader runs a vertex with a trace, and a fragment at a pixel", async () => {
  const session = await open();
  const vertex = debugShader(session, { commandIndex: 4, vertexIndex: 2, watch: ["scaled"] });
  assert.equal(vertex.stage, "vertex");
  assert.deepEqual(vertex.inputs[0], [0.5, -0.5, 0.25]);
  assert.deepEqual(vertex.outputs.position, [1, -1, 0.5, 1]);
  assert.deepEqual(vertex.trace.map((t) => t.scaled), [[1, -1, 0.5]]);

  const fragment = debugShader(session, { commandIndex: 4, x: 32, y: 36 });
  assert.equal(fragment.stage, "fragment");
  assert.equal(fragment.discarded, false);
  assert.deepEqual(fragment.outputs["@location(0)"], [1, 0.5, 0.25, 1]);
  assert.throws(() => debugShader(session, { commandIndex: 4, x: 0, y: 0 }), /No primitive/);
  assert.throws(() => debugShader(session, { commandIndex: 2 }), /not a draw or dispatch/);
});

test("headless: debug_shader binds a storage buffer payload that is a view into a larger buffer", async () => {
  // A capture file's payloads are views into the file's ArrayBuffer; the
  // shader must see only the captured bytes, so arrayLength and reads are
  // those of the bound buffer (issue #49).
  const code = `
@group(0) @binding(0) var<storage, read> input: array<f32>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&input);
  let v = input[id.x];
}`;
  const file = new ArrayBuffer(4096);
  const values = new Float32Array(file, 64, 8);
  values.set([10, 11, 12, 13, 14, 15, 16, 17]);
  const payloads = new Map([[0, new Uint8Array(file, 64, 32)]]);
  const data = {
    schemaVersion: "1.1",
    frame: 1,
    objects: {
      1: { type: "ShaderModule", descriptor: { code } },
      2: { type: "ComputePipeline", descriptor: { layout: "auto", compute: { module: ref(1), entryPoint: "main" } } },
      3: { type: "Buffer", descriptor: { size: 32, usage: 0x80 } },
      4: { type: "BindGroup", descriptor: { entries: [{ binding: 0, resource: { buffer: ref(3) } }] } },
    },
    commands: [
      { method: "createCommandEncoder", object: 0, args: [], result: 100 },
      { method: "beginComputePass", object: 100, result: 101, args: [{}] },
      { method: "setPipeline", object: 101, args: [ref(2)] },
      { method: "setBindGroup", object: 101, args: [0, ref(4)], bufferData: [{ __typedArray: "Uint8Array", __payloadId: 0, entryIndex: 0 }] },
      { method: "dispatchWorkgroups", object: 101, args: [8] },
      { method: "end", object: 101, args: [] },
    ],
  };
  const session = await openCapture(data, payloads);
  const result = debugShader(session, { commandIndex: 4, invocation: [3, 0, 0], watch: ["n", "v"] });
  assert.deepEqual(result.trace.map((t) => t.n ?? t.v), [8, 13]);
});

test("headless: the shader flame graph ranks one module's statements", async () => {
  const session = await open();
  const result = getShaderFlameGraph(session, { shaderModuleId: 1 });
  assert.deepEqual(result.entryPoints.map((e) => e.stage).sort(), ["fragment", "vertex"]);
  const vertex = result.entryPoints.find((e) => e.stage === "vertex");
  assert.ok(vertex.hottest.some((h) => h.name.includes("scaled") && h.lines === "3"));
});

test("headless: compare_captures reports changed shaders and passes", async () => {
  const a = await open();
  const b = await open({ code: CODE.replace("2.0", "3.0"), label: "main2" });
  const diff = compareCaptures(a, b);
  assert.deepEqual(diff.shaderChanges.map((c) => c.change), ["code changed"]);
  assert.deepEqual(diff.passChanges.map((p) => p.change).sort(), ["added", "removed"]);
  assert.deepEqual(compareCaptures(a, a).shaderChanges, []);
});

// ---------------------------------------------------------------------------
// Tile-based GPU diagnosis: bandwidth, GPU class, frames
// ---------------------------------------------------------------------------

// Two captured frames on an Apple GPU. Each renders a scene into "color" and
// "depth" and then loads both again for a second pass; the first frame is
// 64x64, the second (after a resolution change) 32x32. Commands carry `class`,
// as captures do.
function tiledCapture({ vendor = "apple" } = {}) {
  const frame = (base, colorView, depthView) => {
    const enc = base + 100;
    const R = (object, method, args) => ({ class: "GPURenderPassEncoder", method, object, args });
    return [
      { class: "GPUDevice", method: "createCommandEncoder", object: 0, args: [], result: enc },
      { class: "GPUCommandEncoder", method: "beginRenderPass", object: enc, result: enc + 1, args: [{
        label: "opaque",
        colorAttachments: [{ view: ref(colorView), loadOp: "clear", storeOp: "store" }],
        depthStencilAttachment: { view: ref(depthView), depthLoadOp: "clear", depthStoreOp: "store" },
      }] },
      R(enc + 1, "setPipeline", [ref(2)]),
      R(enc + 1, "draw", [3]),
      R(enc + 1, "end", []),
      { class: "GPUCommandEncoder", method: "beginRenderPass", object: enc, result: enc + 2, args: [{
        label: "transparent",
        colorAttachments: [{ view: ref(colorView), loadOp: "load", storeOp: "store" }],
        depthStencilAttachment: { view: ref(depthView), depthLoadOp: "load", depthStoreOp: "discard" },
      }] },
      R(enc + 2, "setPipeline", [ref(2)]),
      R(enc + 2, "draw", [3]),
      R(enc + 2, "end", []),
      { class: "GPUCommandEncoder", method: "finish", object: enc, args: [], result: enc + 3 },
      { class: "GPUQueue", method: "submit", object: 9, args: [[ref(enc + 3)]] },
    ];
  };
  const first = frame(0, 12, 13);
  const second = frame(1000, 22, 23);
  return {
    schemaVersion: "1.1",
    frame: 40,
    frames: [
      { frame: 40, commandStart: 0, commandCount: first.length },
      { frame: 41, commandStart: first.length, commandCount: second.length },
    ],
    objects: {
      1: { type: "ShaderModule", descriptor: { code: CODE } },
      2: { type: "RenderPipeline", descriptor: {
        layout: "auto",
        vertex: { module: ref(1), entryPoint: "vs", buffers: [] },
        fragment: { module: ref(1), entryPoint: "fs", targets: [{ format: "rgba8unorm" }] },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
      } },
      5: { type: "Adapter", descriptor: { vendor, architecture: vendor === "apple" ? "metal-3" : "lovelace" } },
      6: { type: "CanvasContext", descriptor: { format: "bgra8unorm", width: 64, height: 64, cssWidth: 32, cssHeight: 32, devicePixelRatio: 2 } },
      10: { type: "Texture", label: "color", descriptor: { size: [64, 64, 1], format: "rgba8unorm", usage: 0x10 } },
      11: { type: "Texture", label: "depth", descriptor: { size: [64, 64, 1], format: "depth32float", usage: 0x10 } },
      12: { type: "TextureView", texture: ref(10), descriptor: {} },
      13: { type: "TextureView", texture: ref(11), descriptor: {} },
      20: { type: "Texture", label: "color small", descriptor: { size: [32, 32, 1], format: "rgba8unorm", usage: 0x10 } },
      21: { type: "Texture", label: "depth small", descriptor: { size: [32, 32, 1], format: "depth32float", usage: 0x10 } },
      22: { type: "TextureView", texture: ref(20), descriptor: {} },
      23: { type: "TextureView", texture: ref(21), descriptor: {} },
    },
    commands: [...first, ...second],
  };
}

test("headless: the render graph carries each pass's attachments, bytes and the frame's bandwidth", async () => {
  const session = await openCapture(tiledCapture(), new Map());
  const graph = getRenderGraph(session, { frame: 0 });
  assert.deepEqual(graph.frame, { frame: 0, of: 2, commandRange: [0, 10] });
  assert.deepEqual(graph.gpu, { vendor: "apple", architecture: "metal-3", tileBased: true, family: "Apple GPU" });
  assert.equal(graph.passes.length, 2);
  const [opaque, transparent] = graph.passes;
  assert.deepEqual(opaque.target, { width: 64, height: 64, sampleCount: 1 });
  assert.equal(opaque.resolutionScale, 1);
  assert.deepEqual(opaque.attachments[0], {
    attachment: "color 0", resource: "\"color\"", format: "rgba8unorm", width: 64, height: 64, sampleCount: 1,
    loadOp: "clear", storeOp: "store", resolve: false, loadBytes: 0, storeBytes: 64 * 64 * 4,
  });
  assert.equal(opaque.attachments[1].attachment, "depth-stencil");
  assert.equal(opaque.attachments[1].depthStoreOp, "store");
  assert.equal(opaque.loadBytes, 0);
  assert.equal(opaque.storeBytes, 64 * 64 * 8);
  assert.equal(transparent.loadBytes, 64 * 64 * 8);
  assert.equal(transparent.storeBytes, 64 * 64 * 4);
  const b = graph.bandwidth;
  assert.equal(b.loadBytes, 64 * 64 * 8);
  assert.equal(b.storeBytes, 64 * 64 * 12);
  assert.equal(b.totalBytes, 64 * 64 * 20);
  assert.equal(b.reference.source, "canvas");
  assert.equal(b.fullScreenEquivalents.total, 5);
  assert.equal(b.fullScreenPasses.count, 2);
  assert.deepEqual(b.largestPasses.map((p) => p.label), ["transparent", "opaque"], "largest first: a reload and a store");
  // The two passes merge; on this GPU that is raised from medium to high.
  const merge = graph.findings.find((f) => f.rule === "mergeable-passes");
  assert.equal(merge.severity, "high");
  assert.equal(merge.bytes, 64 * 64 * 16);
  assert.deepEqual(merge.details[0].earlier, { ordinal: 0, label: "opaque" });
  assert.equal(merge.details[0].bytesSaved, 64 * 64 * 16);
  assert.doesNotThrow(() => JSON.stringify(graph));
});

test("headless: a discarded store is reported as dropped, not as overwritten before read", async () => {
  const session = await openCapture(tiledCapture(), new Map());
  const graph = getRenderGraph(session, { frame: 0 });
  const depthWrite = graph.passes[1].writes.find((w) => w.resource === "\"depth\"");
  assert.equal(depthWrite.dropped, true);
  assert.equal(depthWrite.overwrittenBeforeRead, undefined);
  assert.equal(graph.passes[0].writes.some((w) => w.dropped || w.overwrittenBeforeRead), false);

  // The real thing: a result a later pass clears away before anything reads it.
  const data = tiledCapture();
  data.commands[5].args[0].colorAttachments[0].loadOp = "clear";
  const overwritten = getRenderGraph(await openCapture(data, new Map()), { frame: 0 });
  const colorWrite = overwritten.passes[0].writes.find((w) => w.resource === "\"color\"");
  assert.equal(colorWrite.overwrittenBeforeRead, true);
  assert.equal(colorWrite.dropped, undefined);
});

test("headless: a frame can be analyzed on its own, and frames show a resolution change", async () => {
  const session = await openCapture(tiledCapture(), new Map());
  const all = getRenderGraph(session);
  assert.equal(all.passes.length, 4);
  assert.equal(all.frame.frame, "all");
  const second = getRenderGraph(session, { frame: 1 });
  assert.equal(second.passes.length, 2);
  assert.deepEqual(second.passes[0].target, { width: 32, height: 32, sampleCount: 1 });
  assert.equal(second.passes[0].resolutionScale, 0.5, "half the canvas's width");
  assert.equal(second.passes[0].commandIndex, 12, "command indices stay the capture's");
  assert.equal(second.bandwidth.totalBytes, 32 * 32 * 20);
  assert.equal(second.bandwidth.fullScreenPasses.count, 0);
  assert.throws(() => getRenderGraph(session, { frame: 2 }), /frames 0 to 1/);

  const issues = getFrameIssues(session, { frame: 1 });
  assert.equal(issues.frame.frame, 1);
  assert.equal(issues.gpu.tileBased, true);
  const merge = issues.findings.find((f) => f.rule === "mergeable-passes");
  assert.equal(merge.severity, "high");
  assert.deepEqual(merge.commandIndices, [16]);

  const bottlenecks = await getBottlenecks(session, null, { frame: 0 });
  assert.equal(bottlenecks.passes.length, 2);
  assert.equal(bottlenecks.gpu.tileBased, true);
  assert.deepEqual(JSON.parse(JSON.stringify(bottlenecks.passes[0].hiddenSurfaceRemoval)), {
    depthWrites: true, draws: 1, unskippableDraws: 0, unskippableDrawShare: 0,
    byFeature: { discard: 0, fragDepth: 0, alphaToCoverage: 0 },
  });
});

test("headless: on a desktop GPU the same findings keep their severity", async () => {
  const session = await openCapture(tiledCapture({ vendor: "nvidia" }), new Map());
  const graph = getRenderGraph(session, { frame: 0 });
  assert.equal(graph.gpu.tileBased, false);
  assert.equal(graph.findings.find((f) => f.rule === "mergeable-passes").severity, "medium");
});

test("headless: comparing captures gives the change in modeled bandwidth", async () => {
  const before = await openCapture(tiledCapture(), new Map());
  // After: the second pass of each frame no longer reloads depth.
  const fixed = tiledCapture();
  for (const c of fixed.commands) {
    if (c.method === "beginRenderPass" && c.args[0].label === "transparent") {
      delete c.args[0].depthStencilAttachment;
    }
  }
  const after = await openCapture(fixed, new Map());
  const diff = compareCaptures(before, after);
  const saved = (64 * 64 + 32 * 32) * 4;
  assert.deepEqual(diff.bandwidth.loadBytes, { a: (64 * 64 + 32 * 32) * 8, b: (64 * 64 + 32 * 32) * 4, delta: -saved });
  assert.equal(diff.bandwidth.totalBytes.delta, -saved);
  assert.equal(diff.bandwidth.fullScreenEquivalents.delta, -1.25);
  const row = diff.passChanges.find((p) => p.pass === "transparent");
  assert.deepEqual(row.loadBytes, { a: 64 * 64 * 8, b: 64 * 64 * 4 });
  assert.equal(row.bandwidthBytes.delta, -64 * 64 * 4);
});
