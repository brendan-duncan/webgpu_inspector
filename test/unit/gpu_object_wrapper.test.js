// Unit tests for the stacktrace switches in src/utils/gpu_object_wrapper.js.
//
// The wrapper has two independent switches: recordObjectStacktraces captures only
// where GPU objects are created (the panel's "Object Stacktraces" setting), and
// recordCommandStacktraces captures every call (a frame capture that asked for
// per-command stacktraces). These tests pin that a creation setting never makes a
// draw or setBindGroup pay for a capture, and that a command capture covers both.
//
// Run with: node --test "test/unit/*.test.js"

import { test, before } from "node:test";
import assert from "node:assert/strict";

// The module reads the WebGPU interfaces at import time to build its type table
// and patch their prototypes, so stand-ins have to exist before it is imported.
const GPU_TYPES = [
  "GPU", "GPUAdapter", "GPUDevice", "GPUBuffer", "GPUTexture", "GPUTextureView", "GPUSampler",
  "GPUBindGroupLayout", "GPUBindGroup", "GPUPipelineLayout", "GPUShaderModule",
  "GPUComputePipeline", "GPURenderPipeline", "GPUCommandBuffer", "GPUCommandEncoder",
  "GPUComputePassEncoder", "GPURenderPassEncoder", "GPURenderBundle", "GPURenderBundleEncoder",
  "GPUQueue", "GPUQuerySet", "GPUCanvasContext"
];

let GPUObjectWrapper = null;
let GPUStacktraceMethods = null;
let CallKind = null;

before(async () => {
  for (const name of GPU_TYPES) {
    if (!globalThis[name]) {
      globalThis[name] = class {};
    }
  }
  ({ GPUObjectWrapper, GPUStacktraceMethods, CallKind } = await import("../../src/utils/gpu_object_wrapper.js"));
});

// Wraps two methods on a plain object: one that creates an object and one that
// is a per-draw command. Returns the stacktrace each call delivered to onPostCall.
function makeWrapped() {
  const wrapper = new GPUObjectWrapper({ getNextId: () => 1 });
  const seen = {};
  wrapper.onPostCall = (object, method, args, result, stacktrace) => {
    seen[method] = stacktrace;
  };
  const target = {
    createBuffer: wrapper._wrapMethod("createBuffer", function () { return {}; }),
    setBindGroup: wrapper._wrapMethod("setBindGroup", function () { return undefined; }),
  };
  return { wrapper, target, seen };
}

test("creation methods are the ones the object setting records", () => {
  assert.ok(GPUStacktraceMethods.has("createBuffer"));
  assert.ok(GPUStacktraceMethods.has("createBindGroup"));
  assert.ok(GPUStacktraceMethods.has("createView"));
  assert.ok(GPUStacktraceMethods.has("requestDevice"));
  assert.ok(!GPUStacktraceMethods.has("setBindGroup"));
  assert.ok(!GPUStacktraceMethods.has("draw"));
  assert.ok(!GPUStacktraceMethods.has("submit"));
});

test("no stacktraces by default", () => {
  const { target, seen } = makeWrapped();
  target.createBuffer({});
  target.setBindGroup(0, {});
  assert.equal(seen.createBuffer, undefined);
  assert.equal(seen.setBindGroup, undefined);
});

test("object stacktraces cover creations only", () => {
  const { wrapper, target, seen } = makeWrapped();
  wrapper.recordObjectStacktraces = true;
  target.createBuffer({});
  target.setBindGroup(0, {});
  assert.equal(typeof seen.createBuffer, "string");
  assert.ok(seen.createBuffer.length > 0);
  assert.equal(seen.setBindGroup, undefined);
});

test("command stacktraces cover every call, and clear independently", () => {
  const { wrapper, target, seen } = makeWrapped();
  wrapper.recordObjectStacktraces = true;
  wrapper.recordCommandStacktraces = true;
  target.createBuffer({});
  target.setBindGroup(0, {});
  assert.equal(typeof seen.createBuffer, "string");
  assert.equal(typeof seen.setBindGroup, "string");

  // Ending a capture clears the command flag; the object setting keeps working.
  wrapper.recordCommandStacktraces = false;
  target.createBuffer({});
  target.setBindGroup(0, {});
  assert.equal(typeof seen.createBuffer, "string");
  assert.equal(seen.setBindGroup, undefined);
});

test("the wrapped call still returns the native result", () => {
  const { wrapper } = makeWrapped();
  const add = wrapper._wrapMethod("draw", function (a, b) { return a + b; });
  assert.equal(add.call({}, 2, 3), 5);
});

// A wrapper whose callbacks record every call they see.
function makeRecording() {
  const wrapper = new GPUObjectWrapper({ getNextId: () => 7 });
  const calls = [];
  wrapper.onPreCall = (object, method, args) => {
    calls.push(["pre", method, args.slice()]);
    return false;
  };
  wrapper.onPostCall = (object, method, args, result, stacktrace, isBundle) => {
    calls.push(["post", method, isBundle]);
  };
  return { wrapper, calls };
}

test("command methods bypass the callbacks unless a capture is recording", () => {
  const { wrapper, calls } = makeRecording();
  const seen = [];
  const draw = wrapper._wrapMethod("draw", function (...a) { seen.push(a); return 1; }, CallKind.Command);
  const pass = {};
  assert.equal(draw.call(pass, 3, 1, 0, 0), 1);
  assert.deepEqual(seen[0], [3, 1, 0, 0]);
  assert.equal(calls.length, 0);

  wrapper.captureActive = true;
  draw.call(pass, 6);
  assert.deepEqual(calls.map((c) => c[0] + ":" + c[1]), ["pre:draw", "post:draw"]);

  // Recording disabled (the inspector's own calls) still calls straight through.
  calls.length = 0;
  wrapper.disableRecording();
  draw.call(pass, 9);
  wrapper.enableRecording();
  assert.equal(calls.length, 0);
  assert.deepEqual(seen[2], [9]);
});

test("setPipeline and setBindGroup substitute shader-edit replacements outside a capture", () => {
  const { wrapper, calls } = makeRecording();
  const got = [];
  const setPipeline = wrapper._wrapMethod("setPipeline", function (p) { got.push(p); }, CallKind.SetPipeline);
  const setBindGroup = wrapper._wrapMethod("setBindGroup", function (i, g, o) { got.push([i, g, o]); }, CallKind.SetBindGroup);
  const replacement = { name: "new" };
  const pipeline = { __replacementRef: { replacement } };
  const group = { __replacementRef: { replacement } };

  // No edit made yet: the replacement flag is off, so nothing is looked up.
  setPipeline.call({}, pipeline);
  assert.equal(got[0], pipeline);

  wrapper.replacementsActive = true;
  setPipeline.call({}, pipeline);
  assert.equal(got[1], replacement);
  setBindGroup.call({}, 1, group, [256]);
  assert.deepEqual(got[2], [1, replacement, [256]]);
  // A null group unbinds the slot and must pass through untouched.
  setBindGroup.call({}, 2, null);
  assert.deepEqual(got[3], [2, null, undefined]);
  assert.equal(calls.length, 0);
});

test("end() of a pass with timestamp state still reaches the inspector", () => {
  const { wrapper, calls } = makeRecording();
  const end = wrapper._wrapMethod("end", function () {}, CallKind.EndPass);
  end.call({});
  assert.equal(calls.length, 0);
  end.call({ __timestampCapture: {} });
  assert.deepEqual(calls.map((c) => c[1]), ["end", "end"]);
});

test("render bundle encoder methods always record, and say so", () => {
  const { wrapper, calls } = makeRecording();
  const draw = wrapper._wrapMethod("draw", function () {}, CallKind.Bundle);
  draw.call({}, 3);
  assert.deepEqual(calls[1], ["post", "draw", true]);
  const generic = wrapper._wrapMethod("draw", function () {});
  generic.call({}, 3);
  assert.deepEqual(calls[3], ["post", "draw", false]);
});

test("a rejected async call rejects for the page and notifies the inspector", async () => {
  const { wrapper } = makeRecording();
  const rejected = [];
  const resolved = [];
  wrapper.onPromiseReject.addListener((object, method, args, id, error) => rejected.push([method, id, error.message]));
  wrapper.onPromiseResolve.addListener((object, method, args, id, value) => resolved.push([method, id, value]));
  const mapAsync = wrapper._wrapMethod("mapAsync", function () {
    return Promise.reject(new Error("buffer destroyed"));
  });
  await assert.rejects(mapAsync.call({}, 1), /buffer destroyed/);
  assert.deepEqual(rejected, [["mapAsync", 7, "buffer destroyed"]]);

  const ok = wrapper._wrapMethod("requestAdapter", function () { return Promise.resolve(42); });
  assert.equal(await ok.call({}), 42);
  assert.deepEqual(resolved, [["requestAdapter", 7, 42]]);
});

test("an inspector error while resolving doesn't change the page's result", async () => {
  const { wrapper } = makeRecording();
  wrapper.onPromiseResolve.addListener(() => { throw new Error("inspector bug"); });
  const original = console.error;
  console.error = () => {};
  try {
    const ok = wrapper._wrapMethod("requestDevice", function () { return Promise.resolve("device"); });
    assert.equal(await ok.call({}), "device");
  } finally {
    console.error = original;
  }
});
