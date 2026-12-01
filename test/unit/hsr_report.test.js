// Unit tests for the hidden-surface-removal report (src/devtools/hsr_report.js)
// and what the GPU Bottlenecks rules make of it, of multisampled targets and
// of timestamps that can't be ranked.
//
// Run with: node --test "test/unit/*.test.js"

import { test } from "node:test";
import assert from "node:assert/strict";

import { analyzePassHsr, fragmentFeatures, hsrFindings } from "../../src/devtools/hsr_report.js";
import { analyzePasses, collectPassStats } from "../../src/devtools/bottleneck_report.js";
import { analyzeFrameIssues } from "../../src/devtools/frame_issues.js";

const ref = (id) => ({ __id: id });

const OPAQUE = "@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }";
const ALPHA_TEST = `
fn alphaTest(a : f32) { if (a < 0.5) { discard; } }
fn shade(a : f32) -> vec4f { alphaTest(a); return vec4f(a); }
@fragment fn fs(@location(0) uv : vec2f) -> @location(0) vec4f { return shade(uv.x); }`;

test("hsr: discard is found through calls from the entry point", () => {
    assert.deepEqual(fragmentFeatures({ code: ALPHA_TEST }, "fs"), { discard: true, fragDepth: false, method: "ast" });
    assert.deepEqual(fragmentFeatures({ code: OPAQUE }, "fs"), { discard: false, fragDepth: false, method: "ast" });
    // The entry point defaults to the module's @fragment function.
    assert.equal(fragmentFeatures({ descriptor: { code: ALPHA_TEST } }).discard, true);
});

test("hsr: a discard the entry point never reaches, or in a comment, doesn't count", () => {
    const code = `
fn unused() { discard; }
// discard is mentioned here, and frag_depth too
@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }
@fragment fn cutout() -> @location(0) vec4f { discard; }`;
    assert.equal(fragmentFeatures({ code }, "fs").discard, false);
    assert.equal(fragmentFeatures({ code }, "fs").fragDepth, false);
    assert.equal(fragmentFeatures({ code }, "cutout").discard, true);
});

test("hsr: frag_depth is found as a return value or a member of the returned struct", () => {
    const direct = "@fragment fn fs() -> @builtin(frag_depth) f32 { return 0.5; }";
    const struct = `
struct Out { @location(0) color : vec4f, @builtin(frag_depth) depth : f32 }
@fragment fn fs() -> Out { var o : Out; o.color = vec4f(1.0); o.depth = 0.5; return o; }`;
    assert.equal(fragmentFeatures({ code: direct }, "fs").fragDepth, true);
    assert.equal(fragmentFeatures({ code: struct }, "fs").fragDepth, true);
    assert.equal(fragmentFeatures({ code: struct }, "fs").discard, false);
});

test("hsr: a shader that doesn't parse falls back to a text search", () => {
    const broken = "@fragment fn fs( -> { discard; ";
    assert.deepEqual(fragmentFeatures({ code: broken }, "fs"), { discard: true, fragDepth: false, method: "text" });
    assert.equal(fragmentFeatures({ code: "@fragment fn fs( -> { // discard\n" }, "fs").discard, false, "comments are stripped first");
});

function world() {
    const objects = new Map();
    const add = (o) => { objects.set(o.id, o); return o; };
    add({ id: 1, code: OPAQUE });
    add({ id: 2, code: ALPHA_TEST });
    const pipeline = (id, module, extra = {}) => add({
        id,
        descriptor: {
            primitive: { topology: "triangle-list" },
            fragment: { module: ref(module), entryPoint: "fs", targets: [{ format: "rgba8unorm" }, { format: "rgba8unorm" }] },
            depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
            ...extra,
        },
    });
    pipeline(40, 1);                                              // opaque
    pipeline(41, 2);                                              // alpha tested
    pipeline(42, 1, { multisample: { count: 4, alphaToCoverageEnabled: true } });
    pipeline(43, 1, { fragment: { module: ref(1), entryPoint: "fs", targets: [{ format: "rgba8unorm", blend: {} }, { format: "rgba8unorm" }] },
        depthStencil: { format: "depth32float", depthWriteEnabled: false, depthCompare: "less" } });   // blended
    pipeline(44, 1, { fragment: { module: ref(1), entryPoint: "fs", targets: [{ format: "rgba8unorm" }, { format: "rgba8unorm", writeMask: 0 }] } });
    const textures = {
        20: { id: 10, width: 100, height: 100, sampleCount: 1, format: "rgba8unorm" },
        21: { id: 11, width: 100, height: 100, sampleCount: 1, format: "depth32float" },
        // A multisampled color target and what it resolves into.
        22: { id: 12, width: 100, height: 100, sampleCount: 4, format: "rgba16float" },
        23: { id: 13, width: 100, height: 100, sampleCount: 1, format: "rgba16float" },
    };
    return {
        getObject: (id) => objects.get(id) ?? null,
        // As the capture's helpers do: the resolve target when there is one.
        getTextureFromAttachment: (a) => textures[(a.resolveTarget ?? a.view).__id] ?? null,
    };
}

const DESCRIPTOR = {
    label: "gbuffer",
    colorAttachments: [{ view: ref(20), loadOp: "clear", storeOp: "store" }, { view: ref(20), loadOp: "clear", storeOp: "store" }],
    depthStencilAttachment: { view: ref(21), depthLoadOp: "clear", depthStoreOp: "store" },
};

function passCommands(pipelines) {
    const out = [];
    for (const id of pipelines) {
        out.push({ method: "setPipeline", args: [ref(id)] });
        out.push({ method: "draw", args: [300] });
    }
    return out;
}

test("hsr: a pass counts the draws that can discard, and flags opaque draws after them", () => {
    const hsr = analyzePassHsr(DESCRIPTOR, passCommands([40, 41, 41, 40, 43, 42]), world());
    assert.equal(hsr.depthWrites, true);
    assert.equal(hsr.draws, 6);
    assert.equal(hsr.lateDraws, 3, "two alpha-tested and one alpha-to-coverage");
    assert.deepEqual(hsr.byFeature, { discard: 2, fragDepth: 0, alphaToCoverage: 1 });
    assert.equal(hsr.lateShare, 0.5);
    // The opaque draw after the alpha-tested ones; the blended draw is expected there.
    assert.equal(hsr.opaqueAfterAlphaTest, 1);
    const rules = hsrFindings(hsr, "gbuffer").map((f) => f.rule);
    assert.deepEqual(rules, ["opaque-after-alpha-test"], "half the draws is not more than half");
});

test("hsr: discard-in-opaque-pass when most draws of a depth-writing pass can discard", () => {
    const hsr = analyzePassHsr(DESCRIPTOR, passCommands([41, 41, 41, 40]), world());
    hsr.rasterized = 1000;
    hsr.rasterizedLate = 900;
    const findings = hsrFindings(hsr, "gbuffer");
    const f = findings.find((x) => x.rule === "discard-in-opaque-pass");
    assert.ok(f);
    assert.match(f.message, /3 of 4 draws \(75%\)/);
    assert.match(f.message, /rasterize 90% of the pass's fragments/);
    assert.equal(f.commands.length, 3);
    assert.ok(findings.find((x) => x.rule === "opaque-after-alpha-test"));
    // Without depth writes (a read-only depth attachment) neither applies.
    const readOnly = { ...DESCRIPTOR, depthStencilAttachment: { view: ref(21), depthReadOnly: true } };
    assert.deepEqual(hsrFindings(analyzePassHsr(readOnly, passCommands([41, 41]), world()), "decals"), []);
});

test("hsr: bound-never-written when every draw masks a color attachment out", () => {
    const hsr = analyzePassHsr(DESCRIPTOR, passCommands([44, 44]), world());
    assert.deepEqual(hsr.neverWritten, [{ index: 1 }]);
    const f = hsrFindings(hsr, "gbuffer").find((x) => x.rule === "bound-never-written");
    assert.ok(f);
    assert.match(f.message, /color attachment 1 is bound/);
    // One draw that writes it is enough.
    assert.deepEqual(analyzePassHsr(DESCRIPTOR, passCommands([44, 40]), world()).neverWritten, []);
    // A pass without draws only clears; it is not this rule's case.
    assert.deepEqual(analyzePassHsr(DESCRIPTOR, [], world()).neverWritten, []);
});

function frame(descriptor, pipelines, extra = {}) {
    const R = (method, args) => ({ class: "GPURenderPassEncoder", object: 101, method, args });
    return [
        { class: "GPUDevice", object: 0, method: "createCommandEncoder", args: [], result: 100 },
        { class: "GPUCommandEncoder", object: 100, method: "beginRenderPass", result: 101, args: [descriptor], ...extra },
        ...passCommands(pipelines).map((c) => R(c.method, c.args)),
        R("end", []),
        { class: "GPUCommandEncoder", object: 100, method: "finish", args: [], result: 103 },
        { class: "GPUQueue", object: 2, method: "submit", args: [[ref(103)]] },
    ];
}

test("bottlenecks: the hidden-surface-removal findings are raised on a tile-based GPU", () => {
    const passes = collectPassStats(frame(DESCRIPTOR, [41, 41, 41, 40]), world());
    assert.equal(passes[0].hsr.lateDraws, 3);
    const plain = analyzePasses(passes).issues.find((f) => f.rule === "discard-in-opaque-pass");
    assert.equal(plain.severity, "medium");
    const tiled = analyzePasses(collectPassStats(frame(DESCRIPTOR, [41, 41, 41, 40]), world()), { tileBased: true });
    assert.equal(tiled.issues.find((f) => f.rule === "discard-in-opaque-pass").severity, "high");
    assert.equal(tiled.issues.find((f) => f.rule === "opaque-after-alpha-test").severity, "high");
});

test("bottlenecks: a multisampled pass is measured on its own texture, not its resolve target", () => {
    const descriptor = {
        label: "forward",
        colorAttachments: [{ view: ref(22), resolveTarget: ref(23), loadOp: "clear", storeOp: "discard" }],
    };
    const [pass] = collectPassStats(frame(descriptor, [40]), world());
    assert.equal(pass.sampleCount, 4);
    assert.equal(pass.bytesPerPixel, 8);
    const { issues } = analyzePasses([pass]);
    const heavy = issues.find((f) => f.title === "Heavy render targets");
    assert.ok(heavy, "8 bytes per pixel at 4x MSAA is 32 bytes per pixel");
    assert.match(heavy.message, /at 4x MSAA \(32 bytes per pixel\)/);
});

test("bottlenecks: unreliable timestamps are not ranked by; modeled workload is", () => {
    const world2 = world();
    const R = (object, method, args) => ({ class: "GPURenderPassEncoder", object, method, args });
    const pass = (id, label, timing, view) => [
        { class: "GPUCommandEncoder", object: 100, method: "beginRenderPass", result: id, ...timing,
          args: [{ label, colorAttachments: [{ view: ref(view), loadOp: "clear", storeOp: "store" }] }] },
        R(id, "setPipeline", [ref(40)]),
        R(id, "draw", [3]),
        R(id, "end", []),
    ];
    const commands = [
        { class: "GPUDevice", object: 0, method: "createCommandEncoder", args: [], result: 100 },
        // Spans that overlap, as on a tile-based GPU.
        ...pass(101, "small", { duration: 9.111111, startTime: 0, endTime: 9.111111 }, 20),
        ...pass(102, "big", { duration: 8.222222, startTime: 0.5, endTime: 8.722222 }, 23),
        ...pass(103, "small too", { duration: 8.333333, startTime: 1, endTime: 9.333333 }, 20),
        { class: "GPUCommandEncoder", object: 100, method: "finish", args: [], result: 199 },
        { class: "GPUQueue", object: 2, method: "submit", args: [[ref(199)]] },
    ];
    const result = analyzePasses(collectPassStats(commands, world2));
    assert.equal(result.timing.reliable, false);
    assert.ok(result.passes.every((p) => p.share === null), "no share of GPU time is claimed");
    assert.ok(!result.issues.some((f) => f.title === "Largest pass" || f.title === "Heavy compute"));
    const big = result.passes.find((p) => p.label === "big");
    assert.equal(big.workloadShare, 0.5, "rgba16float is twice the bytes of each rgba8unorm pass");
    // The same frame with serialized spans is ranked by time as before.
    for (const [i, c] of commands.filter((c) => c.method === "beginRenderPass").entries()) {
        c.startTime = i * 10;
        c.endTime = c.startTime + c.duration;
    }
    const ok = analyzePasses(collectPassStats(commands, world2));
    assert.equal(ok.timing.reliable, true);
    assert.ok(ok.passes.every((p) => p.share > 0.3));
});

test("frame issues: the hidden-surface-removal rules name their commands", () => {
    const commands = frame(DESCRIPTOR, [41, 41, 41, 40]);
    const w = world();
    const resolver = { getObject: w.getObject, getTextureFromView: () => null };
    const { findings } = analyzeFrameIssues(commands, resolver);
    const f = findings.find((x) => x.rule === "discard-in-opaque-pass");
    assert.ok(f);
    assert.equal(f.severity, "medium");
    assert.equal(f.command.method, "beginRenderPass");
    assert.equal(f.commands.filter((c) => c.method === "draw").length, 3);
    const tiled = analyzeFrameIssues(commands, resolver, { tileBased: true }).findings.find((x) => x.rule === "discard-in-opaque-pass");
    assert.equal(tiled.severity, "high");
});
