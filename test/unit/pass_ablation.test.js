// Unit tests for live pass ablation: the wrapper hooks that drop a marked
// pass's draws or scissor it (src/utils/gpu_object_wrapper.js), and the
// measurement that drives them (src/utils/pass_ablation.js), against a
// simulated page whose frame time depends on what is ablated.
//
// Run with: node --test "test/unit/*.test.js"

import { test, before } from "node:test";
import assert from "node:assert/strict";

import { classifyAblation, compareSamples, runPassAblation, summarizeSamples } from "../../src/utils/pass_ablation.js";

const GPU_TYPES = [
  "GPU", "GPUAdapter", "GPUDevice", "GPUBuffer", "GPUTexture", "GPUTextureView", "GPUSampler",
  "GPUBindGroupLayout", "GPUBindGroup", "GPUPipelineLayout", "GPUShaderModule",
  "GPUComputePipeline", "GPURenderPipeline", "GPUCommandBuffer", "GPUCommandEncoder",
  "GPUComputePassEncoder", "GPURenderPassEncoder", "GPURenderBundle", "GPURenderBundleEncoder",
  "GPUQueue", "GPUQuerySet", "GPUCanvasContext"
];

let GPUObjectWrapper = null;
let CallKind = null;
let AblationRole = null;

before(async () => {
  for (const name of GPU_TYPES) {
    if (!globalThis[name]) {
      globalThis[name] = class {};
    }
  }
  ({ GPUObjectWrapper, CallKind, AblationRole } = await import("../../src/utils/gpu_object_wrapper.js"));
});

// A wrapper around a fake encoder and pass that log the calls that get through.
function makeWrapped() {
  const wrapper = new GPUObjectWrapper({ getNextId: () => 1 });
  const log = [];
  wrapper._nativeSetScissorRect = function (...args) { log.push(["native setScissorRect", ...args]); };
  const through = (name, kind) => wrapper._wrapMethod(name, function (...args) { log.push([name, ...args]); }, kind);
  const passMethods = {
    draw: through("draw", CallKind.Command),
    drawIndexed: through("drawIndexed", CallKind.Command),
    executeBundles: through("executeBundles", CallKind.Command),
    setScissorRect: through("setScissorRect", CallKind.Command),
    setViewport: through("setViewport", CallKind.Command),
    setVertexBuffer: through("setVertexBuffer", CallKind.Command),
    end: through("end", CallKind.EndPass),
  };
  const encoder = {
    beginRenderPass: wrapper._wrapMethod("beginRenderPass", function () { return Object.create(passMethods); }),
  };
  const bundleDraw = wrapper._wrapMethod("draw", function (...args) { log.push(["bundle draw", ...args]); }, CallKind.Bundle);
  return { wrapper, encoder, log, bundleDraw };
}

function renderFrame(encoder, label) {
  const pass = encoder.beginRenderPass({ label });
  pass.setViewport(0, 0, 8, 8, 0, 1);
  pass.setScissorRect(0, 0, 8, 8);
  pass.setVertexBuffer(0, null);
  pass.draw(3);
  pass.drawIndexed(6);
  pass.executeBundles([]);
  pass.end();
  return pass;
}

test("ablation hooks: nothing changes while no ablation is set", () => {
  const { wrapper, encoder, log } = makeWrapped();
  assert.equal(wrapper.ablation, null);
  const pass = renderFrame(encoder, "main");
  assert.equal(pass.__ablate, undefined);
  assert.deepEqual(log.map((l) => l[0]), ["setViewport", "setScissorRect", "setVertexBuffer", "draw", "drawIndexed", "executeBundles", "end"]);
});

test("ablation hooks: skip-draws drops the matched pass's draws and bundles, and nothing else", () => {
  const { wrapper, encoder, log, bundleDraw } = makeWrapped();
  wrapper.ablation = { active: true, mode: "skip-draws", match: (label) => label === "main", labels: new Map(), hits: 0 };
  const pass = renderFrame(encoder, "main");
  assert.equal(pass.__ablate, AblationRole.Draws);
  assert.deepEqual(log.map((l) => l[0]), ["setViewport", "setScissorRect", "setVertexBuffer", "end"]);
  log.length = 0;
  renderFrame(encoder, "other");
  assert.equal(log.filter((l) => l[0].startsWith("draw")).length, 2, "an unmatched pass draws");
  assert.equal(wrapper.ablation.hits, 1);
  assert.deepEqual([...wrapper.ablation.labels], [["main", 1], ["other", 1]]);
  // Recording into a render bundle is never dropped.
  log.length = 0;
  bundleDraw.call({ __ablate: AblationRole.Draws }, 3);
  assert.deepEqual(log, [["bundle draw", 3]]);
});

test("ablation hooks: scissor gives the pass a 1x1 scissor and drops the page's own", () => {
  const { wrapper, encoder, log } = makeWrapped();
  wrapper.ablation = { active: true, mode: "scissor", match: () => true, labels: new Map(), hits: 0 };
  const pass = renderFrame(encoder, "main");
  assert.equal(pass.__ablate, AblationRole.State);
  assert.deepEqual(log[0], ["native setScissorRect", 0, 0, 1, 1]);
  assert.deepEqual(log.slice(1).map((l) => l[0]), ["setVertexBuffer", "draw", "drawIndexed", "executeBundles", "end"]);
});

test("ablation hooks: an inactive ablation only observes, and clearing it restores every call", () => {
  const { wrapper, encoder, log } = makeWrapped();
  wrapper.ablation = { active: false, mode: "skip-draws", match: () => true, labels: new Map(), hits: 0 };
  renderFrame(encoder, "main");
  assert.equal(log.filter((l) => l[0].startsWith("draw")).length, 2);
  assert.equal(wrapper.ablation.labels.get("main"), 1);
  // A pass marked while the ablation ran draws again once it is cleared.
  wrapper.ablation.active = true;
  const pass = encoder.beginRenderPass({ label: "main" });
  wrapper.ablation = null;
  log.length = 0;
  pass.draw(3);
  assert.deepEqual(log, [["draw", 3]]);
});

test("ablation statistics: medians, noise and classification", () => {
  const base = summarizeSamples([10, 10.2, 9.8, 10.1, 9.9, 10, 30, 10.1, 9.9, 10]);
  assert.equal(base.n, 10);
  assert.equal(base.median, 10, "one dropped frame doesn't move the median");
  const fast = summarizeSamples([6, 6.1, 5.9, 6, 6.2, 5.8, 6, 6.1, 5.9, 6]);
  const saved = compareSamples(base, fast);
  assert.ok(Math.abs(saved.savedMs - 4) < 1e-9);
  assert.equal(saved.significant, true);
  assert.equal(compareSamples(base, summarizeSamples([10, 10.1, 9.9, 10, 10.2, 9.8, 10, 10.1, 9.9, 10.05])).significant, false);
  assert.equal(summarizeSamples([undefined, NaN]), null);

  const s = (savedMs, significant = true) => ({ savedMs, noiseMs: 0.1, significant });
  assert.equal(classifyAblation(s(3.8), s(4)).classification, "fragment-bound");
  assert.equal(classifyAblation(s(0.2, false), s(4)).classification, "geometry-bound");
  assert.equal(classifyAblation(s(1.8), s(4)).classification, "mixed");
  assert.equal(classifyAblation(s(0.01, false), s(0.02, false)).classification, "bandwidth/fixed");
  assert.equal(classifyAblation(null, s(4)).classification, "draw cost measured");
  assert.equal(classifyAblation(s(4), null).classification, "fragment cost measured");
});

// A page with three labeled passes whose cost model is known:
//   "shadow"    geometry-bound: 4 ms of vertex work, nothing to shade
//   "lighting"  fragment-bound: 6 ms of shading
//   "composite" bandwidth-bound: 3 ms that stay whatever is drawn
// Frames are driven by setImmediate; each frame's "GPU latency" is its cost.
function simulatedPage({ wrapper, vsyncMs = 0 }) {
  const sampler = { refs: 0, frames: 0, intervals: [], latencies: [], pending: 0, listeners: new Set() };
  const costs = {
    shadow: { geometry: 4, fragment: 0, fixed: 0.5 },
    lighting: { geometry: 0.2, fragment: 6, fixed: 1 },
    composite: { geometry: 0, fragment: 0.01, fixed: 3 },
  };
  let running = false;
  const passCost = (label) => {
    const c = costs[label];
    const a = wrapper.ablation;
    if (a && a.active && a.match(label)) {
      a.hits++;
      return a.mode === "scissor" ? c.geometry + c.fixed : c.fixed;
    }
    return c.geometry + c.fragment + c.fixed;
  };
  const frame = () => {
    if (!running) {
      return;
    }
    let gpu = 2;
    for (const label of Object.keys(costs)) {
      if (wrapper.ablation?.labels) {
        wrapper.ablation.labels.set(label, (wrapper.ablation.labels.get(label) ?? 0) + 1);
      }
      gpu += passCost(label);
    }
    // A little deterministic jitter, so the statistics have something to do.
    const jitter = ((sampler.frames * 7919) % 13) / 130 - 0.05;
    const slot = sampler.frames++;
    sampler.latencies[slot] = gpu + jitter;
    sampler.intervals[slot] = Math.max(vsyncMs, gpu + 1) + jitter;
    for (const listener of [...sampler.listeners]) {
      listener(slot);
    }
    setImmediate(frame);
  };
  return {
    host: {
      wrapper,
      startSampling: () => { sampler.refs++; running = true; setImmediate(frame); return sampler; },
      stopSampling: () => { sampler.refs--; running = false; },
      refreshMs: () => vsyncMs,
    },
    sampler,
  };
}

test("pass ablation: each pass is classified from what its two ablations save", async () => {
  const wrapper = { ablation: null };
  const { host, sampler } = simulatedPage({ wrapper });
  const result = await runPassAblation(host, { frames: 20, warmupFrames: 5, blockFrames: 5 });
  assert.equal(wrapper.ablation, null, "the ablation is cleared when the run ends");
  assert.equal(sampler.refs, 0);
  assert.deepEqual(result.labelsSeen, ["shadow", "lighting", "composite"]);
  assert.equal(result.framesPerMode, 20);
  const byPass = Object.fromEntries(result.passes.map((p) => [p.pass, p]));
  assert.equal(byPass.shadow.classification, "geometry-bound");
  assert.equal(byPass.lighting.classification, "fragment-bound");
  assert.equal(byPass.composite.classification, "bandwidth/fixed");
  // The frame interval follows the GPU here (no vsync cap), so it is the basis.
  assert.equal(byPass.lighting.basis, "frameIntervalMs");
  const lighting = byPass.lighting.modes;
  assert.ok(Math.abs(lighting.scissor.saved.gpuLatencyMs.savedMs - 6) < 0.2);
  assert.ok(Math.abs(lighting["skip-draws"].saved.gpuLatencyMs.savedMs - 6.2) < 0.2);
  assert.equal(lighting.scissor.saved.gpuLatencyMs.significant, true);
  assert.equal(lighting.scissor.baseline.gpuLatencyMs.frames, 20);
  assert.equal(lighting.scissor.passesAblatedPerFrame, 1);
  assert.ok(Math.abs(byPass.shadow.modes["skip-draws"].saved.frameIntervalMs.savedMs - 4) < 0.2);
  assert.equal(byPass.shadow.modes.scissor.saved.gpuLatencyMs.significant, false);
  assert.equal(result.vsyncCapped, false);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("pass ablation: under a vsync cap the interval doesn't move and GPU latency is the basis", async () => {
  const wrapper = { ablation: null };
  const { host } = simulatedPage({ wrapper, vsyncMs: 33.3 });
  const result = await runPassAblation(host, { pass: "lighting", frames: 20, warmupFrames: 5, blockFrames: 5 });
  assert.equal(result.vsyncCapped, true);
  assert.equal(result.passes.length, 1);
  const [lighting] = result.passes;
  assert.equal(lighting.matchedBy, "exact");
  assert.equal(lighting.basis, "gpuLatencyMs");
  assert.equal(lighting.classification, "fragment-bound");
  assert.equal(lighting.modes.scissor.saved.frameIntervalMs.significant, false);
  assert.ok(result.notes.some((n) => /vsync caps it/.test(n)));
});

test("pass ablation: a regular expression ablates the passes it matches together", async () => {
  const wrapper = { ablation: null };
  const { host } = simulatedPage({ wrapper });
  const result = await runPassAblation(host, { pass: "^(shadow|lighting)$", modes: ["skip-draws"], frames: 10, warmupFrames: 3, blockFrames: 5 });
  const [group] = result.passes;
  assert.equal(group.matchedBy, "regex");
  assert.deepEqual(group.matchedLabels, ["shadow", "lighting"]);
  assert.ok(Math.abs(group.modes["skip-draws"].saved.gpuLatencyMs.savedMs - 10.2) < 0.3);
  assert.equal(group.modes["skip-draws"].passesAblatedPerFrame, 2);
  assert.equal(group.classification, "draw cost measured");
});

test("pass ablation: errors and cancellation restore the page", async () => {
  const wrapper = { ablation: null };
  let page = simulatedPage({ wrapper });
  await assert.rejects(runPassAblation(page.host, { pass: "no such pass", warmupFrames: 2 }), /No render pass label matches "no such pass". Labels seen: "shadow", "lighting", "composite"/);
  assert.equal(wrapper.ablation, null);
  assert.equal(page.sampler.refs, 0);

  page = simulatedPage({ wrapper });
  let frames = 0;
  page.sampler.listeners.add(() => { frames++; });
  await assert.rejects(runPassAblation(page.host, { frames: 20, warmupFrames: 2, blockFrames: 5, isCancelled: () => frames > 12 }), /cancelled/);
  assert.equal(wrapper.ablation, null, "a cancelled run leaves nothing ablated");

  await assert.rejects(runPassAblation(simulatedPage({ wrapper }).host, { modes: ["wireframe"] }), /Unknown ablation mode/);
  wrapper.ablation = {};
  await assert.rejects(runPassAblation(simulatedPage({ wrapper }).host, {}), /already running/);
});
