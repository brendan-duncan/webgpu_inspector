// Unit tests for the frame render graph (src/devtools/render_graph.js).
//
// Run with: node --test test/unit/

import { test } from "node:test";
import assert from "node:assert/strict";

import {
    analyzeRenderGraph,
    buildFrameRenderGraph,
    executionOrder,
    groupResourceRows,
} from "../../src/devtools/render_graph.js";

// ---------------------------------------------------------------------------
// Fixtures: minimal stand-ins for the devtools GPU objects.
// ---------------------------------------------------------------------------

class Texture {
    constructor(id, { label = "", width = 256, height = 256, format = "rgba8unorm", mips = 1, layers = 1, sampleCount = 1 } = {}) {
        this.id = id;
        this.label = label;
        this.descriptor = { size: [width, height, layers], format, mipLevelCount: mips, sampleCount };
    }
    get format() { return this.descriptor.format; }
    get dimension() { return "2d"; }
    get width() { return this.descriptor.size[0]; }
    get height() { return this.descriptor.size[1]; }
    get depthOrArrayLayers() { return this.descriptor.size[2]; }
    get mipLevelCount() { return this.descriptor.mipLevelCount; }
    get sampleCount() { return this.descriptor.sampleCount; }
    get resolutionString() { return `${this.width}x${this.height}`; }
    getMipSize(m) { return [this.width >> m, this.height >> m, this.depthOrArrayLayers]; }
    getGpuSize() { return this.width * this.height * 4; }
}
Texture.className = "Texture";

class TextureView {
    constructor(id, texture, descriptor = {}) {
        this.id = id;
        this.texture = texture;
        this.descriptor = descriptor;
    }
}
TextureView.className = "TextureView";

class Buffer {
    constructor(id, size, usage = 0, label = "") {
        this.id = id;
        this.label = label;
        this.descriptor = { size, usage };
    }
}
Buffer.className = "Buffer";

class BindGroup {
    constructor(id, entries, layout = null) {
        this.id = id;
        this.descriptor = { entries, layout: layout ? { __id: layout } : undefined };
    }
}
BindGroup.className = "BindGroup";

class BindGroupLayout {
    constructor(id, entries) {
        this.id = id;
        this.descriptor = { entries };
    }
}

class Pipeline {
    constructor(id, descriptor) {
        this.id = id;
        this.descriptor = descriptor;
    }
}

function makeWorld() {
    const objects = new Map();
    const add = (o) => { objects.set(o.id, o); return o; };
    const resolver = {
        getObject: (id) => objects.get(id) ?? null,
        getTextureFromView: (view) => view.texture,
    };
    return { objects, add, resolver };
}

const ref = (id, cls) => ({ __id: id, __class: cls });

// Command record helpers, shaped like the inspector's capture records.
function encoderCommands(encoderId, body, commandBufferId) {
    return [
        { class: "GPUDevice", object: 1, method: "createCommandEncoder", args: [], result: encoderId },
        ...body,
        { class: "GPUCommandEncoder", object: encoderId, method: "finish", args: [], result: commandBufferId },
    ];
}

function renderPass(encoderId, passId, descriptor, body = []) {
    return [
        { class: "GPUCommandEncoder", object: encoderId, method: "beginRenderPass", args: [descriptor], result: passId },
        ...body.map((c) => ({ class: "GPURenderPassEncoder", object: passId, result: 0, ...c })),
        { class: "GPURenderPassEncoder", object: passId, method: "end", args: [], result: 0 },
    ];
}

function computePass(encoderId, passId, body = [], label) {
    return [
        { class: "GPUCommandEncoder", object: encoderId, method: "beginComputePass", args: [label ? { label } : {}], result: passId },
        ...body.map((c) => ({ class: "GPUComputePassEncoder", object: passId, result: 0, ...c })),
        { class: "GPUComputePassEncoder", object: passId, method: "end", args: [], result: 0 },
    ];
}

function submit(...commandBuffers) {
    return { class: "GPUQueue", object: 2, method: "submit", args: [commandBuffers.map((id) => ref(id, "GPUCommandBuffer"))], result: 0 };
}

function colorAttachment(viewId, loadOp = "clear", storeOp = "store", extra = {}) {
    return { view: ref(viewId, "GPUTextureView"), loadOp, storeOp, ...extra };
}

// A G-buffer pass followed by a lighting pass that samples it and draws to the
// canvas; the depth buffer is stored but never read.
function deferredFrame() {
    const { add, resolver } = makeWorld();
    const albedo = add(new Texture(10, { label: "albedo" }));
    const depth = add(new Texture(11, { label: "depth", format: "depth24plus" }));
    const canvas = add(new Texture(-5, { format: "bgra8unorm" }));
    add(new TextureView(20, albedo));
    add(new TextureView(21, depth));
    add(new TextureView(22, canvas));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));

    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, {
                label: "GBuffer",
                colorAttachments: [colorAttachment(20)],
                depthStencilAttachment: { view: ref(21, "GPUTextureView"), depthLoadOp: "clear", depthStoreOp: "store" },
            }, [
                { method: "setPipeline", args: [ref(40, "GPURenderPipeline")] },
                { method: "draw", args: [3] },
            ]),
            ...renderPass(100, 102, {
                label: "Lighting",
                colorAttachments: [colorAttachment(22)],
            }, [
                { method: "setPipeline", args: [ref(40, "GPURenderPipeline")] },
                { method: "setBindGroup", args: [0, ref(30, "GPUBindGroup")] },
                { method: "draw", args: [3] },
            ]),
        ], 103),
        submit(103),
    ];
    return { commands, resolver };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("render graph: a sampled attachment becomes an edge between passes", () => {
    const { commands, resolver } = deferredFrame();
    const graph = buildFrameRenderGraph(commands, resolver);

    assert.deepEqual(graph.nodes.map((n) => n.label), ["GBuffer", "Lighting"]);
    const [gbuffer, lighting] = graph.nodes;
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].from, gbuffer);
    assert.equal(graph.edges[0].to, lighting);
    assert.equal(graph.edges[0].usage, "sampled");
    assert.equal(gbuffer.draws, 1);

    // The lighting pass writes the canvas, which is presented; the G-buffer
    // pass's albedo is read, so neither pass is unread.
    assert.equal(lighting.unread, false);
    assert.equal(gbuffer.unread, false);
    assert.equal(graph.externalInputs.length, 0);
});

test("render graph: unread-store flags a stored depth buffer nothing reads", () => {
    const { commands, resolver } = deferredFrame();
    const graph = buildFrameRenderGraph(commands, resolver);
    const { findings } = analyzeRenderGraph(graph);
    const unread = findings.find((f) => f.rule === "unread-store");
    assert.ok(unread, "expected an unread-store finding");
    assert.equal(unread.count, 1);
    assert.match(unread.message, /"depth"/);
    assert.equal(unread.node.label, "GBuffer");
});

test("render graph: passes follow submit order, not recording order", () => {
    const { add, resolver } = makeWorld();
    const a = add(new Texture(10, { label: "A" }));
    add(new TextureView(20, a));
    const commands = [
        ...encoderCommands(100, renderPass(100, 101, { label: "first recorded", colorAttachments: [colorAttachment(20)] }), 103),
        ...encoderCommands(200, renderPass(200, 201, { label: "second recorded", colorAttachments: [colorAttachment(20)] }), 203),
        submit(203, 103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.deepEqual(graph.nodes.map((n) => n.label), ["second recorded", "first recorded"]);

    const order = executionOrder(commands).map((e) => e.command.method);
    assert.equal(order[0], "beginRenderPass");
});

test("render graph: an unsubmitted encoder is placed last with a warning", () => {
    const { add, resolver } = makeWorld();
    const a = add(new Texture(10));
    add(new TextureView(20, a));
    const commands = [
        ...encoderCommands(100, renderPass(100, 101, { label: "never submitted", colorAttachments: [colorAttachment(20)] }), 103),
        ...encoderCommands(200, renderPass(200, 201, { label: "submitted", colorAttachments: [colorAttachment(20, "load")] }), 203),
        submit(203),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.deepEqual(graph.nodes.map((n) => n.label), ["submitted", "never submitted"]);
    assert.ok(graph.warnings.some((w) => /not submitted/.test(w)));
});

test("render graph: a mip chain keys edges per mip, with no self-loop", () => {
    const { add, resolver } = makeWorld();
    const bloom = add(new Texture(10, { label: "bloom", mips: 3 }));
    add(new TextureView(20, bloom, { baseMipLevel: 0, mipLevelCount: 1 }));
    add(new TextureView(21, bloom, { baseMipLevel: 1, mipLevelCount: 1 }));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));

    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, { label: "mip0", colorAttachments: [colorAttachment(20)] }),
            ...renderPass(100, 102, { label: "mip1", colorAttachments: [colorAttachment(21)] }, [
                { method: "setPipeline", args: [ref(40, "GPURenderPipeline")] },
                { method: "setBindGroup", args: [0, ref(30, "GPUBindGroup")] },
                { method: "draw", args: [3] },
            ]),
        ], 103),
        submit(103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].from.label, "mip0");
    assert.equal(graph.edges[0].to.label, "mip1");
    assert.equal(graph.edges[0].version.resource.label, "\"bloom\" mip 0");

    // Both mips are one row in the chart.
    const rows = groupResourceRows(graph.resources);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].subresources.length, 2);
});

test("render graph: a queue.writeBuffer upload is a host input, not an edge", () => {
    const { add, resolver } = makeWorld();
    add(new Buffer(50, 1024));
    add(new BindGroupLayout(60, [{ binding: 0, buffer: { type: "read-only-storage" } }]));
    add(new BindGroup(30, [{ binding: 0, resource: { buffer: ref(50, "GPUBuffer") } }], 60));
    add(new Pipeline(40, { compute: {} }));

    const commands = [
        { class: "GPUQueue", object: 2, method: "writeBuffer", args: [ref(50, "GPUBuffer"), 0, "Uint8Array 1024"], result: 0 },
        ...encoderCommands(100, computePass(100, 101, [
            { method: "setPipeline", args: [ref(40, "GPUComputePipeline")] },
            { method: "setBindGroup", args: [0, ref(30, "GPUBindGroup")] },
            { method: "dispatchWorkgroups", args: [4] },
        ], "simulate"), 103),
        submit(103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.edges.length, 0);
    assert.equal(graph.hostInputs.length, 1);
    assert.equal(graph.externalInputs.length, 0);
    assert.equal(graph.nodes[0].reads[0].usage, "storage (read-only)");
});

test("render graph: overwritten-before-read flags a result cleared away unread", () => {
    const { add, resolver } = makeWorld();
    const t = add(new Texture(10, { label: "scratch" }));
    add(new TextureView(20, t));
    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, { label: "wasted", colorAttachments: [colorAttachment(20)] }),
            ...renderPass(100, 102, { label: "replaces", colorAttachments: [colorAttachment(20)] }),
        ], 103),
        submit(103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    const { findings } = analyzeRenderGraph(graph);
    const f = findings.find((x) => x.rule === "overwritten-before-read");
    assert.ok(f);
    assert.equal(f.node.label, "wasted");
    assert.equal(findings[0].rule, "overwritten-before-read", "high severity sorts first");
});

test("render graph: read-after-discard flags sampling a discarded attachment", () => {
    const { add, resolver } = makeWorld();
    const t = add(new Texture(10, { label: "shadow" }));
    const canvas = add(new Texture(-5));
    add(new TextureView(20, t));
    add(new TextureView(22, canvas));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, { label: "shadows", colorAttachments: [colorAttachment(20, "clear", "discard")] }),
            ...renderPass(100, 102, { label: "main", colorAttachments: [colorAttachment(22)] }, [
                { method: "setPipeline", args: [ref(40, "GPURenderPipeline")] },
                { method: "setBindGroup", args: [0, ref(30, "GPUBindGroup")] },
                { method: "draw", args: [3] },
            ]),
        ], 103),
        submit(103),
    ];
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    const f = findings.find((x) => x.rule === "read-after-discard");
    assert.ok(f);
    assert.equal(f.node.label, "main");
});

test("render graph: mergeable-passes flags a pass that loads what the previous stored", () => {
    const { add, resolver } = makeWorld();
    const canvas = add(new Texture(-5));
    add(new TextureView(22, canvas));
    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, { label: "opaque", colorAttachments: [colorAttachment(22)] }),
            ...renderPass(100, 102, { label: "transparent", colorAttachments: [colorAttachment(22, "load")] }),
        ], 103),
        submit(103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.equal(graph.edges.length, 1);
    const { findings } = analyzeRenderGraph(graph);
    const f = findings.find((x) => x.rule === "mergeable-passes");
    assert.ok(f);
    assert.equal(f.node.label, "transparent");
});

test("render graph: msaa-store flags a resolved MSAA attachment that is also stored", () => {
    const { add, resolver } = makeWorld();
    const msaa = add(new Texture(10, { label: "msaa", sampleCount: 4 }));
    const canvas = add(new Texture(-5));
    add(new TextureView(20, msaa));
    add(new TextureView(22, canvas));
    const commands = [
        ...encoderCommands(100, renderPass(100, 101, {
            label: "main",
            colorAttachments: [colorAttachment(20, "clear", "store", { resolveTarget: ref(22, "GPUTextureView") })],
        }), 103),
        submit(103),
    ];
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    assert.ok(findings.find((x) => x.rule === "msaa-store"));
    assert.ok(!findings.find((x) => x.rule === "unread-store"), "the resolved attachment is msaa-store's case, not unread-store's");
});

test("render graph: copies are transfer nodes, and MAP_READ destinations are consumed", () => {
    const { add, resolver } = makeWorld();
    const t = add(new Texture(10, { label: "result", width: 16, height: 16 }));
    add(new TextureView(20, t));
    add(new Buffer(50, 1024, 0x0001 | 0x0008, "readback"));
    const commands = [
        ...encoderCommands(100, [
            ...renderPass(100, 101, { label: "draw", colorAttachments: [colorAttachment(20)] }),
            { class: "GPUCommandEncoder", object: 100, method: "copyTextureToBuffer",
              args: [{ texture: ref(10, "GPUTexture") }, { buffer: ref(50, "GPUBuffer"), bytesPerRow: 256 }, [16, 16, 1]], result: 0 },
        ], 103),
        submit(103),
    ];
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.deepEqual(graph.nodes.map((n) => n.kind), ["render", "transfer"]);
    assert.equal(graph.nodes[1].label, "copyTextureToBuffer → \"readback\"");
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.unreadNodes.length, 0, "a MAP_READ buffer is read back by the host");
});

test("render graph: critical path follows measured pass durations", () => {
    const { commands, resolver } = deferredFrame();
    commands.find((c) => c.args?.[0]?.label === "GBuffer").duration = 2;
    commands.find((c) => c.args?.[0]?.label === "Lighting").duration = 1.5;
    const graph = buildFrameRenderGraph(commands, resolver);
    assert.deepEqual(graph.criticalPath.map((n) => n.label), ["GBuffer", "Lighting"]);
    assert.equal(graph.criticalPathMs, 3.5);
});

// ---------------------------------------------------------------------------
// Bandwidth rules: mergeable-passes (widened), reopened-target, copy-through-pass
// ---------------------------------------------------------------------------

const PIXELS = 256 * 256;

function depthAttachment(viewId, loadOp = "clear", storeOp = "store", extra = {}) {
    return { view: ref(viewId, "GPUTextureView"), depthLoadOp: loadOp, depthStoreOp: storeOp, ...extra };
}

function draws(pipelineId, vertexCount, bindGroupId) {
    const body = [{ method: "setPipeline", args: [ref(pipelineId, "GPURenderPipeline")] }];
    if (bindGroupId !== undefined) {
        body.push({ method: "setBindGroup", args: [0, ref(bindGroupId, "GPUBindGroup")] });
    }
    body.push({ method: "draw", args: [vertexCount] });
    return body;
}

function frameOf(passes) {
    return [...encoderCommands(100, passes.flat(), 199), submit(199)];
}

test("render graph: mergeable-passes accepts a pass whose attachments are a subset of the next", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "albedo" }))));
    add(new TextureView(21, add(new Texture(11, { label: "depth", format: "depth32float" }))));
    add(new TextureView(22, add(new Texture(-5))));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, { label: "prepass", depthStencilAttachment: depthAttachment(21) }, draws(40, 300)),
        renderPass(100, 102, {
            label: "gbuffer",
            colorAttachments: [colorAttachment(20)],
            depthStencilAttachment: depthAttachment(21, "load", "discard"),
        }, draws(40, 300)),
        renderPass(100, 103, { label: "present", colorAttachments: [colorAttachment(22)] }, draws(40, 3, 30)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    const f = findings.find((x) => x.rule === "mergeable-passes");
    assert.ok(f, "a depth prepass and the pass that loads its depth merge");
    assert.equal(f.details.length, 1);
    assert.equal(f.details[0].earlier.label, "prepass");
    assert.equal(f.details[0].later.label, "gbuffer");
    // The store of the prepass's depth and the load of it again: 4 bytes a pixel each.
    assert.equal(f.details[0].bytesSaved, 2 * PIXELS * 4);
    assert.equal(f.bytes, 2 * PIXELS * 4);
    assert.equal(f.details[0].moved.length, 0);
    assert.match(f.message, /writeMask 0/, "the pipelines of the smaller pass need the extra attachments");
    assert.ok(!findings.find((x) => x.rule === "reopened-target"), "what merges is not also reported as reopened");
});

test("render graph: mergeable-passes looks past a pass in between that uses none of the attachments", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "scene" }))));
    add(new TextureView(21, add(new Texture(11, { label: "shadow map", format: "depth32float" }))));
    add(new TextureView(22, add(new Texture(-5))));
    add(new BindGroup(30, [{ binding: 0, resource: ref(21, "GPUTextureView") }]));
    add(new BindGroup(31, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, { label: "opaque", colorAttachments: [colorAttachment(20)] }, draws(40, 300)),
        // Between the two, and the second pass depends on it; it reads nothing the first wrote.
        renderPass(100, 102, { label: "shadows", depthStencilAttachment: depthAttachment(21) }, draws(40, 300)),
        renderPass(100, 103, { label: "lit", colorAttachments: [colorAttachment(20, "load")] }, draws(40, 300, 30)),
        renderPass(100, 104, { label: "present", colorAttachments: [colorAttachment(22)] }, draws(40, 3, 31)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    const f = findings.find((x) => x.rule === "mergeable-passes");
    assert.ok(f);
    const [detail] = f.details;
    assert.equal(detail.earlier.label, "opaque");
    assert.equal(detail.later.label, "lit");
    assert.deepEqual(detail.moved.map((m) => [m.node.label, m.where]), [["shadows", "before"]]);
    assert.match(f.message, /move shadows before opaque/);
    assert.equal(detail.bytesSaved, 2 * PIXELS * 4);
    assert.ok(!findings.find((x) => x.rule === "reopened-target"));
});

test("render graph: reopened-target names the pass in between that samples the attachment", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "albedo" }))));
    add(new TextureView(21, add(new Texture(11, { label: "depth", format: "depth32float" }))));
    add(new TextureView(23, add(new Texture(12, { label: "ao", format: "r8unorm" }))));
    add(new TextureView(22, add(new Texture(-5))));
    add(new BindGroup(30, [{ binding: 0, resource: ref(21, "GPUTextureView") }]));   // samples depth
    add(new BindGroup(31, [{ binding: 0, resource: ref(23, "GPUTextureView") }]));   // samples ao
    add(new BindGroup(32, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));   // samples albedo
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, {
            label: "gbuffer",
            colorAttachments: [colorAttachment(20)],
            depthStencilAttachment: depthAttachment(21),
        }, draws(40, 300)),
        renderPass(100, 102, { label: "ssao", colorAttachments: [colorAttachment(23)] }, draws(40, 3, 30)),
        renderPass(100, 103, {
            label: "forward",
            colorAttachments: [colorAttachment(20, "load")],
            depthStencilAttachment: depthAttachment(21, "load", "discard"),
        }, draws(40, 300, 31)),
        renderPass(100, 104, { label: "present", colorAttachments: [colorAttachment(22)] }, draws(40, 3, 32)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    assert.ok(!findings.find((x) => x.rule === "mergeable-passes"), "ssao can't move: it reads the gbuffer depth, and forward reads its ao");
    const f = findings.find((x) => x.rule === "reopened-target");
    assert.ok(f);
    assert.equal(f.node.label, "forward");
    const [detail] = f.details;
    assert.equal(detail.reason, "intervening-pass");
    assert.equal(detail.blockedBy.label, "ssao");
    assert.match(detail.reasonText, /ssao samples "depth" in between/);
    // The reload: albedo (4 bytes) and depth (4 bytes) per pixel.
    assert.equal(detail.reloadBytes, 2 * PIXELS * 4);
    assert.equal(f.bytes, 2 * PIXELS * 4);
});

test("render graph: reopened-target says when the later pass samples what the earlier renders to", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "albedo" }))));
    add(new TextureView(21, add(new Texture(11, { label: "depth", format: "depth32float" }))));
    add(new TextureView(22, add(new Texture(-5))));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, {
            label: "gbuffer",
            colorAttachments: [colorAttachment(20)],
            depthStencilAttachment: depthAttachment(21),
        }, draws(40, 300)),
        // Lights the canvas from the G-buffer, depth-tested against the same depth.
        renderPass(100, 102, {
            label: "lighting",
            colorAttachments: [colorAttachment(22)],
            depthStencilAttachment: depthAttachment(21, "load", "discard"),
        }, draws(40, 3, 30)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    assert.ok(!findings.find((x) => x.rule === "mergeable-passes"));
    const f = findings.find((x) => x.rule === "reopened-target");
    assert.ok(f);
    assert.equal(f.details[0].reason, "samples-earlier-attachment");
    assert.match(f.details[0].reasonText, /it samples "albedo", which gbuffer renders to/);
    assert.equal(f.details[0].reloadBytes, PIXELS * 4, "only depth is reloaded");
});

test("render graph: reopened-target reports differing attachment sets", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "color" }))));
    add(new TextureView(21, add(new Texture(11, { label: "normals" }))));
    add(new TextureView(23, add(new Texture(12, { label: "velocity" }))));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, { label: "first", colorAttachments: [colorAttachment(20), colorAttachment(21)] }, draws(40, 300)),
        renderPass(100, 102, { label: "second", colorAttachments: [colorAttachment(20, "load"), colorAttachment(23)] }, draws(40, 300)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    assert.ok(!findings.find((x) => x.rule === "mergeable-passes"));
    const f = findings.find((x) => x.rule === "reopened-target");
    assert.ok(f);
    assert.equal(f.details[0].reason, "different-attachments");
    assert.match(f.details[0].reasonText, /only first has "normals"; only second has "velocity"/);
});

test("render graph: copy-through-pass flags a single full-target draw into a new same-format target", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(20, add(new Texture(10, { label: "hdr" }))));
    add(new TextureView(21, add(new Texture(11, { label: "graded" }))));
    add(new TextureView(23, add(new Texture(12, { label: "half", width: 128, height: 128 }))));
    add(new TextureView(22, add(new Texture(-5, { format: "bgra8unorm" }))));
    add(new BindGroup(30, [{ binding: 0, resource: ref(20, "GPUTextureView") }]));
    add(new BindGroup(31, [{ binding: 0, resource: ref(21, "GPUTextureView") }]));
    add(new Pipeline(40, { vertex: {}, fragment: {} }));
    const commands = frameOf([
        renderPass(100, 101, { label: "scene", colorAttachments: [colorAttachment(20)] }, draws(40, 300)),
        // Same size and format as what it samples, cleared, one triangle.
        renderPass(100, 102, { label: "grade", colorAttachments: [colorAttachment(21)] }, draws(40, 3, 30)),
        // A downsample is a different size, and the present a different format: neither is a copy-through.
        renderPass(100, 103, { label: "downsample", colorAttachments: [colorAttachment(23)] }, draws(40, 3, 31)),
        renderPass(100, 104, { label: "present", colorAttachments: [colorAttachment(22)] }, draws(40, 3, 31)),
    ]);
    const { findings } = analyzeRenderGraph(buildFrameRenderGraph(commands, resolver));
    const f = findings.find((x) => x.rule === "copy-through-pass");
    assert.ok(f);
    assert.deepEqual(f.nodes.map((n) => n.label), ["grade"]);
    assert.equal(f.details[0].source, "\"hdr\"");
    assert.equal(f.details[0].storeBytes, PIXELS * 4);
    assert.equal(f.severity, "low");
});

test("render graph: on a tile-based GPU the bandwidth rules are raised one level", () => {
    const { add, resolver } = makeWorld();
    add(new TextureView(22, add(new Texture(-5))));
    const commands = frameOf([
        renderPass(100, 101, { label: "opaque", colorAttachments: [colorAttachment(22)] }),
        renderPass(100, 102, { label: "transparent", colorAttachments: [colorAttachment(22, "load")] }),
    ]);
    const graph = buildFrameRenderGraph(commands, resolver);
    const plain = analyzeRenderGraph(graph).findings.find((x) => x.rule === "mergeable-passes");
    const tiled = analyzeRenderGraph(graph, { tileBased: true }).findings.find((x) => x.rule === "mergeable-passes");
    assert.equal(plain.severity, "medium");
    assert.equal(tiled.severity, "high");
    assert.equal(tiled.raisedForTileBasedGpu, true);
});

test("render graph: execution order is recovered without the class of each command", () => {
    // Two encoders recorded in one order and submitted in the other, as a
    // capture loaded by a build that did not keep `class` has them.
    const { add, resolver } = makeWorld();
    add(new TextureView(22, add(new Texture(-5))));
    const strip = (list) => list.map(({ class: _class, ...rest }) => rest);
    const a = encoderCommands(100, renderPass(100, 101, { label: "A", colorAttachments: [colorAttachment(22)] }), 103);
    const b = encoderCommands(200, renderPass(200, 201, { label: "B", colorAttachments: [colorAttachment(22)] }), 203);
    const frame = strip([...a, ...b, submit(203, 103)]);
    const order = executionOrder(frame).filter((e) => e.command.method === "beginRenderPass").map((e) => e.command.args[0].label);
    assert.deepEqual(order, ["B", "A"]);
    assert.deepEqual(buildFrameRenderGraph(frame, resolver).nodes.map((n) => n.label), ["B", "A"]);
});
