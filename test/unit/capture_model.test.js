// Unit tests for the capture models shared by the analyses
// (src/devtools/capture_model.js): format sizes, GPU classification, timing
// reliability, frame segmentation, and how the page-side capture store
// records frame boundaries.
//
// Run with: node --test "test/unit/*.test.js"

import { test } from "node:test";
import assert from "node:assert/strict";

import {
    analyzeTimingReliability,
    captureCanvas,
    captureFrames,
    captureGpu,
    classifyGpu,
    formatBytes,
    hasFrameBoundaries,
    raiseSeverity,
    rasterAttachment,
    selectFrame,
    timedPassSpans,
} from "../../src/devtools/capture_model.js";
import { LocalCaptureStore } from "../../src/utils/local_capture.js";
import { frameRecords } from "../../src/devtools/capture_data.js";
import { Actions } from "../../src/utils/actions.js";

// Every texture format WebGPU can render to (core, plus the tier-1 16-bit
// normalized formats), with its bytes per pixel.
const RENDERABLE = {
    r8unorm: 1, r8uint: 1, r8sint: 1, rg8unorm: 2, rg8uint: 2, rg8sint: 2,
    rgba8unorm: 4, "rgba8unorm-srgb": 4, rgba8uint: 4, rgba8sint: 4, bgra8unorm: 4, "bgra8unorm-srgb": 4,
    r16uint: 2, r16sint: 2, r16float: 2, r16unorm: 2, r16snorm: 2,
    rg16uint: 4, rg16sint: 4, rg16float: 4, rg16unorm: 4, rg16snorm: 4,
    rgba16uint: 8, rgba16sint: 8, rgba16float: 8, rgba16unorm: 8, rgba16snorm: 8,
    r32uint: 4, r32sint: 4, r32float: 4, rg32uint: 8, rg32sint: 8, rg32float: 8,
    rgba32uint: 16, rgba32sint: 16, rgba32float: 16,
    rgb10a2unorm: 4, rgb10a2uint: 4, rg11b10ufloat: 4,
    r8snorm: 1, rg8snorm: 2, rgba8snorm: 4,
};

test("capture model: every renderable color format has its bytes per pixel", () => {
    for (const [format, bytes] of Object.entries(RENDERABLE)) {
        const b = formatBytes(format);
        assert.equal(b.known, true, format);
        assert.equal(b.color, bytes, format);
        assert.equal(b.total, bytes, format);
    }
});

test("capture model: depth and stencil aspects are sized apart", () => {
    assert.deepEqual(formatBytes("depth16unorm"), { color: 0, depth: 2, stencil: 0, total: 2, known: true });
    assert.deepEqual(formatBytes("depth24plus"), { color: 0, depth: 4, stencil: 0, total: 4, known: true });
    assert.deepEqual(formatBytes("depth32float"), { color: 0, depth: 4, stencil: 0, total: 4, known: true });
    assert.deepEqual(formatBytes("depth24plus-stencil8"), { color: 0, depth: 4, stencil: 1, total: 5, known: true });
    assert.deepEqual(formatBytes("depth32float-stencil8"), { color: 0, depth: 4, stencil: 1, total: 5, known: true });
    assert.deepEqual(formatBytes("stencil8"), { color: 0, depth: 0, stencil: 1, total: 1, known: true });
    // Block-compressed formats can't be attachments; unknown names are not guessed.
    assert.equal(formatBytes("bc7-rgba-unorm").known, false);
    assert.equal(formatBytes("made-up-format").known, false);
});

test("capture model: tile-based GPUs are recognized from the adapter info Chrome reports", () => {
    assert.equal(classifyGpu({ vendor: "apple", architecture: "metal-3" }).tileBased, true);
    assert.equal(classifyGpu({ vendor: "arm", architecture: "valhall" }).tileBased, true);
    assert.equal(classifyGpu({ vendor: "qualcomm", architecture: "adreno-7xx" }).tileBased, true);
    assert.equal(classifyGpu({ vendor: "img-tec", architecture: "" }).tileBased, true);
    assert.equal(classifyGpu({ vendor: "", architecture: "", description: "Apple M1 Pro" }).tileBased, true);
    assert.equal(classifyGpu({ vendor: "", architecture: "", device: "Mali-G78" }).tileBased, true);
    // Desktop vendors render in immediate mode.
    assert.equal(classifyGpu({ vendor: "nvidia", architecture: "lovelace" }).tileBased, false);
    assert.equal(classifyGpu({ vendor: "intel", architecture: "gen-12lp" }).tileBased, false);
    assert.equal(classifyGpu({ vendor: "amd", architecture: "" }).tileBased, false);
    // Unknown is not "no": masked or software adapters are left undecided.
    assert.equal(classifyGpu({ vendor: "", architecture: "" }).tileBased, null);
    assert.equal(classifyGpu({ vendor: "google", architecture: "swiftshader" }).tileBased, null);
    assert.equal(classifyGpu({ vendor: "samsung", architecture: "rdna-2" }).tileBased, null);
    assert.equal(classifyGpu(null), null);
    const gpu = classifyGpu({ vendor: "apple", architecture: "metal-3", limits: {}, features: [] });
    assert.deepEqual(Object.keys(gpu).sort(), ["architecture", "family", "tileBased", "vendor"]);
});

test("capture model: the capture's GPU and canvas come from its Adapter and CanvasContext records", () => {
    const data = {
        objects: {
            3: { type: "Adapter", descriptor: { vendor: "apple", architecture: "metal-3", description: "" } },
            6: { type: "CanvasContext", descriptor: { format: "bgra8unorm", width: 300, height: 150, cssWidth: 640, cssHeight: 360, devicePixelRatio: 2 } },
            // The canvas texture the frame acquired: the context's id, negated.
            "-6": { type: "Texture", descriptor: { size: [1280, 720, 1], format: "bgra8unorm" } },
        },
    };
    assert.deepEqual(captureGpu(data), { vendor: "apple", architecture: "metal-3", tileBased: true, family: "Apple GPU" });
    // The size recorded at configure() (300x150) is stale; the texture's is used.
    assert.deepEqual(captureCanvas(data), { contextId: 6, width: 1280, height: 720, format: "bgra8unorm", cssWidth: 640, cssHeight: 360, devicePixelRatio: 2 });
    assert.equal(captureGpu({ objects: {} }), null);
    assert.equal(captureCanvas({ objects: {} }), null);
});

test("capture model: timestamps that overlap or sum past the frame are not reliable", () => {
    // Serialized passes: reliable.
    const serial = [
        { durationMs: 1.234567, startMs: 0, endMs: 1.234567 },
        { durationMs: 2.345678, startMs: 1.3, endMs: 3.645678 },
        { durationMs: 0.456789, startMs: 3.7, endMs: 4.156789 },
    ];
    assert.deepEqual(analyzeTimingReliability(serial).reliable, true);

    // A tile-based GPU: every pass spans most of the frame.
    const overlapping = [
        { durationMs: 7.111111, startMs: 0, endMs: 7.111111 },
        { durationMs: 6.222222, startMs: 1, endMs: 7.222222 },
        { durationMs: 6.333333, startMs: 1.5, endMs: 7.833333 },
    ];
    const t = analyzeTimingReliability(overlapping);
    assert.equal(t.reliable, false);
    assert.equal(t.checks.overlappingPasses, 2);
    assert.match(t.reason, /overlap/);
    assert.match(t.reason, /sum to 19.667 ms, 2.5x the 7.833 ms the passes span/);

    // No spans, but the durations sum to far more than the frame interval.
    const long = [{ durationMs: 12.3456 }, { durationMs: 14.5678 }, { durationMs: 13.1234 }];
    assert.equal(analyzeTimingReliability(long, { frameIntervalMs: 16.7 }).reliable, false);
    assert.equal(analyzeTimingReliability(long, { frameIntervalMs: 50 }).reliable, true);
    assert.equal(analyzeTimingReliability([{ durationMs: 1 }]), null, "one pass is nothing to judge");
});

test("capture model: quantized timestamps are not reliable", () => {
    // Multiples of 100 microseconds.
    const quantized = [{ durationMs: 0.1 }, { durationMs: 0.3 }, { durationMs: 1.2 }, { durationMs: 0.7 }];
    const q = analyzeTimingReliability(quantized);
    assert.equal(q.reliable, false);
    assert.equal(q.checks.quantumUs, 100);
    assert.match(q.reason, /multiple of 100 µs/);
    // More than 30% exact zeros.
    const zeros = [{ durationMs: 0 }, { durationMs: 0 }, { durationMs: 1.234567 }, { durationMs: 2.345678 }];
    const z = analyzeTimingReliability(zeros);
    assert.equal(z.reliable, false);
    assert.match(z.reason, /2 of 4 timed passes have a duration of exactly 0/);
    // Whole microseconds with no common quantum of 50 or more are fine.
    const fine = [{ durationMs: 0.123 }, { durationMs: 0.457 }, { durationMs: 1.201 }];
    assert.equal(analyzeTimingReliability(fine).reliable, true);
});

test("capture model: timed pass spans are read from the begin commands", () => {
    const spans = timedPassSpans([
        { method: "beginRenderPass", duration: 2, startTime: 10, endTime: 12 },
        { method: "draw" },
        null,
        { method: "beginComputePass", duration: 1, startTime: 12, endTime: 13 },
        { method: "beginRenderPass" },
    ]);
    assert.deepEqual(spans, [{ durationMs: 2, startMs: 10, endMs: 12 }, { durationMs: 1, startMs: 12, endMs: 13 }]);
});

test("capture model: frames are command ranges, and a capture without them is one frame", () => {
    const commands = new Array(10).fill({ method: "draw" });
    const old = { frame: 7, commands };
    assert.equal(hasFrameBoundaries(old), false);
    assert.deepEqual(captureFrames(old), [{ index: 0, frame: 7, commandStart: 0, commandEnd: 10 }]);
    assert.throws(() => selectFrame(old, 1), /records no frame boundaries/);

    const data = { frame: 40, commands, frames: [{ frame: 40, commandStart: 0, commandCount: 4 }, { frame: 41, commandStart: 4, commandCount: 6 }] };
    assert.equal(hasFrameBoundaries(data), true);
    assert.deepEqual(captureFrames(data), [
        { index: 0, frame: 40, commandStart: 0, commandEnd: 4 },
        { index: 1, frame: 41, commandStart: 4, commandEnd: 10 },
    ]);
    assert.deepEqual(selectFrame(data, 1), { index: 1, frame: 41, commandStart: 4, commandEnd: 10 });
    assert.throws(() => selectFrame(data, 2), /frames 0 to 1/);
});

test("capture model: the page-side store records where each captured frame starts", () => {
    const store = new LocalCaptureStore();
    const send = (frame, count, frameStarts) => {
        store.processMessage({ action: Actions.CaptureFrameResults, frame, serial: 1, count, batches: 1, frameStarts });
        store.processMessage({
            action: Actions.CaptureFrameCommands, frame, index: 0, count,
            commands: Array.from({ length: count }, (_, i) => ({ method: "draw", commandId: i, args: [] })),
        });
    };
    // Two begin/endFrameCapture pairs (one message each), then one message that
    // carries two frames (the panel's multi-frame capture).
    send(100, 3, [0]);
    send(101, 5, [0]);
    send(102, 6, [0, 2]);
    const { metadata } = store.buildCaptureStream("test");
    assert.deepEqual(metadata.frames, [
        { frame: 100, commandStart: 0, commandCount: 3 },
        { frame: 101, commandStart: 3, commandCount: 5 },
        { frame: 102, commandStart: 8, commandCount: 2 },
        { frame: 103, commandStart: 10, commandCount: 4 },
    ]);
    assert.equal(captureFrames(metadata).length, 4);
    assert.equal(captureFrames(metadata)[3].commandEnd, 14);
    // A message from a page script that doesn't send frameStarts is one frame.
    store.resetCaptures();
    send(5, 2, undefined);
    assert.deepEqual(store.buildCaptureStream("test").metadata.frames, [{ frame: 5, commandStart: 0, commandCount: 2 }]);
    // The panel's records for one message.
    assert.deepEqual(frameRecords(9, [0, 4], 0, 10), [
        { frame: 9, commandStart: 0, commandCount: 4 },
        { frame: 10, commandStart: 4, commandCount: 6 },
    ]);
});

test("capture model: severity is raised one level, and a raster attachment drops its resolve target", () => {
    assert.deepEqual(["info", "low", "medium", "high"].map(raiseSeverity), ["low", "medium", "high", "high"]);
    const attachment = { view: { __id: 1 }, resolveTarget: { __id: 2 }, loadOp: "clear" };
    assert.deepEqual(rasterAttachment(attachment), { view: { __id: 1 }, loadOp: "clear" });
    assert.equal(rasterAttachment(null), null);
});
