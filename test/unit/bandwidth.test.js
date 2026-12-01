// Unit tests for the bandwidth model (src/devtools/bandwidth.js): the bytes a
// frame's render passes load and store, and its texture copies move.
//
// Run with: node --test "test/unit/*.test.js"

import { test } from "node:test";
import assert from "node:assert/strict";

import { attachmentBandwidth, copyBandwidth, summarizeBandwidth } from "../../src/devtools/bandwidth.js";
import { buildFrameRenderGraph } from "../../src/devtools/render_graph.js";

const ref = (id) => ({ __id: id });

function texture(id, width, height, format, sampleCount = 1, label = "") {
    return {
        id, label, width, height, format, sampleCount, dimension: "2d", depthOrArrayLayers: 1, mipLevelCount: 1,
        descriptor: { size: [width, height, 1], format, sampleCount },
        getMipSize: (m) => [Math.max(1, width >> m), Math.max(1, height >> m), 1],
    };
}

test("bandwidth: a color attachment loads and stores pixels x bytes x samples", () => {
    const t = texture(1, 100, 50, "rgba16float");
    const loaded = attachmentBandwidth({ kind: "color", index: 0, texture: t, attachment: { loadOp: "load", storeOp: "store" } });
    assert.equal(loaded.loadBytes, 100 * 50 * 8);
    assert.equal(loaded.storeBytes, 100 * 50 * 8);
    assert.equal(loaded.sampleCount, 1);
    const cleared = attachmentBandwidth({ kind: "color", index: 1, texture: t, attachment: { loadOp: "clear", storeOp: "discard" } });
    assert.equal(cleared.loadBytes, 0);
    assert.equal(cleared.storeBytes, 0);
    assert.equal(cleared.index, 1);
    // A mip level view is sized as the level.
    const mip = attachmentBandwidth({ kind: "color", texture: t, viewDescriptor: { baseMipLevel: 1 }, attachment: { loadOp: "clear", storeOp: "store" } });
    assert.equal(mip.width, 50);
    assert.equal(mip.storeBytes, 50 * 25 * 8);
});

test("bandwidth: a multisampled attachment stores every sample, plus the resolve", () => {
    const msaa = texture(1, 64, 64, "rgba8unorm", 4);
    const resolve = texture(2, 64, 64, "rgba8unorm", 1);
    const a = attachmentBandwidth({
        kind: "color", index: 0, texture: msaa, resolveTexture: resolve,
        attachment: { loadOp: "clear", storeOp: "store", resolveTarget: ref(9) },
    });
    assert.equal(a.sampleCount, 4);
    assert.equal(a.resolve, true);
    assert.equal(a.resolveBytes, 64 * 64 * 4);
    assert.equal(a.storeBytes, 64 * 64 * 4 * 4 + 64 * 64 * 4);
    // Discarding the samples keeps only the resolve write.
    const b = attachmentBandwidth({
        kind: "color", index: 0, texture: msaa, resolveTexture: resolve,
        attachment: { loadOp: "clear", storeOp: "discard", resolveTarget: ref(9) },
    });
    assert.equal(b.storeBytes, 64 * 64 * 4);
});

test("bandwidth: depth and stencil aspects load and store on their own", () => {
    const t = texture(1, 10, 10, "depth24plus-stencil8");
    const a = attachmentBandwidth({
        kind: "depthStencil", texture: t,
        attachment: { depthLoadOp: "load", depthStoreOp: "store", stencilLoadOp: "clear", stencilStoreOp: "discard" },
    });
    assert.equal(a.loadBytes, 100 * 4);
    assert.equal(a.storeBytes, 100 * 4);
    assert.equal(a.loadOp, "load");
    assert.equal(a.storeOp, "store");
    assert.equal(a.depthLoadOp, "load");
    assert.equal(a.stencilStoreOp, "discard");
    // A read-only depth buffer is read from memory and never written back.
    const ro = attachmentBandwidth({ kind: "depthStencil", texture: texture(2, 10, 10, "depth32float"), attachment: { depthReadOnly: true } });
    assert.equal(ro.readOnly, true);
    assert.equal(ro.loadBytes, 100 * 4);
    assert.equal(ro.storeBytes, 0);
});

test("bandwidth: texture copies count the bytes they move", () => {
    const objects = new Map([[1, texture(1, 200, 100, "rgba8unorm")], [2, texture(2, 64, 64, "depth32float")]]);
    const getObject = (id) => objects.get(id) ?? null;
    assert.equal(copyBandwidth("copyTextureToTexture", [{ texture: ref(1) }, { texture: ref(9) }, [200, 100, 1]], getObject).bytes, 200 * 100 * 4);
    assert.equal(copyBandwidth("copyTextureToBuffer", [{ texture: ref(1) }, { buffer: ref(5) }, { width: 20, height: 10 }], getObject).bytes, 20 * 10 * 4);
    assert.equal(copyBandwidth("copyBufferToTexture", [{ buffer: ref(5) }, { texture: ref(2) }, [64, 64]], getObject).bytes, 64 * 64 * 4);
    assert.equal(copyBandwidth("copyBufferToBuffer", [ref(5), 0, ref(6), 0, 16], getObject), null);
});

// A frame through the render graph: a G-buffer pass, a lighting pass that
// reloads depth, a half-resolution pass, a copy and the present.
function frame() {
    const objects = new Map();
    const add = (o) => { objects.set(o.id, o); return o; };
    const view = (id, t) => add({ id, texture: t, descriptor: {}, constructor: { className: "TextureView" } });
    const albedo = add(texture(10, 1280, 720, "rgba8unorm", 1, "albedo"));
    const depth = add(texture(11, 1280, 720, "depth32float", 1, "depth"));
    const hdr = add(texture(12, 1280, 720, "rgba16float", 1, "hdr"));
    const half = add(texture(13, 640, 360, "rgba16float", 1, "bloom"));
    const history = add(texture(14, 1280, 720, "rgba16float", 1, "history"));
    const canvas = add(texture(-5, 1280, 720, "bgra8unorm"));
    view(20, albedo); view(21, depth); view(22, hdr); view(23, half); view(24, canvas);
    void history;
    const resolver = { getObject: (id) => objects.get(id) ?? null, getTextureFromView: (v) => v.texture };
    const V = (id) => ({ __id: id, __class: "GPUTextureView" });
    const pass = (id, descriptor) => [
        { class: "GPUCommandEncoder", object: 100, method: "beginRenderPass", args: [descriptor], result: id },
        { class: "GPURenderPassEncoder", object: id, method: "end", args: [], result: 0 },
    ];
    const commands = [
        { class: "GPUDevice", object: 1, method: "createCommandEncoder", args: [], result: 100 },
        ...pass(101, {
            label: "gbuffer",
            colorAttachments: [{ view: V(20), loadOp: "clear", storeOp: "store" }],
            depthStencilAttachment: { view: V(21), depthLoadOp: "clear", depthStoreOp: "store" },
        }),
        ...pass(102, {
            label: "lighting",
            colorAttachments: [{ view: V(22), loadOp: "clear", storeOp: "store" }],
            depthStencilAttachment: { view: V(21), depthLoadOp: "load", depthStoreOp: "discard" },
        }),
        ...pass(103, { label: "bloom", colorAttachments: [{ view: V(23), loadOp: "clear", storeOp: "store" }] }),
        { class: "GPUCommandEncoder", object: 100, method: "copyTextureToTexture",
          args: [{ texture: { __id: 12 } }, { texture: { __id: 14 } }, [1280, 720, 1]], result: 0 },
        ...pass(104, { label: "present", colorAttachments: [{ view: V(24), loadOp: "clear", storeOp: "store" }] }),
        { class: "GPUCommandEncoder", object: 100, method: "finish", args: [], result: 199 },
        { class: "GPUQueue", object: 2, method: "submit", args: [[{ __id: 199 }]], result: 0 },
    ];
    return buildFrameRenderGraph(commands, resolver);
}

test("bandwidth: the frame totals are bytes and full-screen equivalents of the canvas", () => {
    const graph = frame();
    const full = 1280 * 720;
    const [gbuffer, lighting, bloom, copy] = graph.nodes;
    assert.equal(gbuffer.loadBytes, 0);
    assert.equal(gbuffer.storeBytes, full * (4 + 4));
    assert.equal(lighting.loadBytes, full * 4, "depth is reloaded");
    assert.equal(lighting.storeBytes, full * 8, "hdr is stored, depth discarded");
    assert.equal(bloom.storeBytes, 640 * 360 * 8);
    assert.equal(copy.kind, "transfer");
    assert.equal(copy.copyBytes, full * 8);

    const canvas = { width: 1280, height: 720, format: "bgra8unorm" };
    const b = summarizeBandwidth(graph.nodes, { canvas });
    assert.equal(b.loadBytes, full * 4);
    assert.equal(b.storeBytes, full * (8 + 8 + 4) + 640 * 360 * 8);
    assert.equal(b.copyBytes, full * 8);
    assert.equal(b.totalBytes, b.loadBytes + b.storeBytes + 2 * b.copyBytes);
    assert.deepEqual(b.color, { loadBytes: 0, storeBytes: full * (4 + 8 + 4) + 640 * 360 * 8 });
    assert.deepEqual(b.depthStencil, { loadBytes: full * 4, storeBytes: full * 4 });
    assert.deepEqual(b.reference, { width: 1280, height: 720, bytesPerPixel: 4, format: "bgra8unorm", source: "canvas" });
    // One equivalent is one 4-byte full-screen load or store.
    assert.equal(b.fullScreenEquivalents.load, 1);
    assert.equal(b.fullScreenEquivalents.store, 5.5);
    assert.equal(b.fullScreenEquivalents.copy, 4);
    assert.equal(b.fullScreenEquivalents.total, 10.5);
    // The half-resolution pass is not full-screen.
    assert.equal(b.fullScreenPasses.count, 3);
    assert.deepEqual(b.fullScreenPasses.passes.map((p) => p.node.label), ["gbuffer", "lighting", "present"]);
    assert.equal(b.passes[0].node.label, "copyTextureToTexture → \"history\"", "largest first: the copy is read and written");
});

test("bandwidth: without a canvas the largest color target is the reference", () => {
    const graph = frame();
    const b = summarizeBandwidth(graph.nodes, {});
    assert.equal(b.reference.source, "largest target");
    assert.equal(b.reference.width, 1280);
    assert.equal(b.reference.format, "rgba8unorm");
    assert.equal(b.fullScreenPasses.count, 3);
});
