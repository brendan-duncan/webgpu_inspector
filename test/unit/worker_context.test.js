import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContextIdStride,
  MaxContextIndex,
  SequentialContextIndexLimit,
  contextOfId,
  localObjectId,
  allocateContextIndex,
  resolveWorkerScriptUrl,
  buildWorkerWrapperSource
} from "../../src/utils/worker_context.js";

test("contextOfId: page ids are context 0", () => {
  assert.equal(contextOfId(1), 0);
  assert.equal(contextOfId(123456), 0);
  assert.equal(contextOfId(-7), 0); // canvas texture of context object 7
  assert.equal(contextOfId(-7.5), 0); // its view
  assert.equal(contextOfId(0), 0);
  assert.equal(contextOfId(undefined), 0);
});

test("contextOfId / localObjectId: worker ids, including canvas textures and views", () => {
  const base = 3 * ContextIdStride;
  assert.equal(contextOfId(base + 1), 3);
  assert.equal(localObjectId(base + 1), 1);
  assert.equal(contextOfId(-(base + 9)), 3);
  assert.equal(localObjectId(-(base + 9)), -9);
  assert.equal(contextOfId(-(base + 9) - 0.5), 3);
  assert.equal(localObjectId(-(base + 9) - 0.5), -9.5);
});

test("the largest context's ids stay exact, including .5 view ids", () => {
  const id = MaxContextIndex * ContextIdStride + (ContextIdStride - 1);
  assert.ok(id < 2 ** 52);
  assert.equal(contextOfId(id), MaxContextIndex);
  assert.equal(-id - 0.5 + 0.5, -id);
  assert.equal(contextOfId(-id - 0.5), MaxContextIndex);
});

test("allocateContextIndex: sequential on a top-level page, random range otherwise", () => {
  assert.equal(allocateContextIndex(true, 1), 1);
  assert.equal(allocateContextIndex(true, 42), 42);
  const r0 = allocateContextIndex(false, 1, () => 0);
  const r1 = allocateContextIndex(false, 1, () => 0.999999999);
  assert.equal(r0, SequentialContextIndexLimit);
  assert.ok(r1 <= MaxContextIndex && r1 >= SequentialContextIndexLimit);
  // Past the sequential range, fall back to random.
  assert.ok(allocateContextIndex(true, SequentialContextIndexLimit, () => 0.5) >= SequentialContextIndexLimit);
});

test("resolveWorkerScriptUrl: relative, query, hash, absolute, blob, data", () => {
  const base = "https://example.com/app/index.html?x=1#top";
  assert.equal(resolveWorkerScriptUrl("worker.js", base), "https://example.com/app/worker.js");
  assert.equal(resolveWorkerScriptUrl("./w/worker.js?v=2#h", base), "https://example.com/app/w/worker.js?v=2#h");
  assert.equal(resolveWorkerScriptUrl("../worker.js", base), "https://example.com/worker.js");
  assert.equal(resolveWorkerScriptUrl("/abs.js", base), "https://example.com/abs.js");
  assert.equal(resolveWorkerScriptUrl(new URL("https://cdn.test/x.js"), base), "https://cdn.test/x.js");
  assert.equal(resolveWorkerScriptUrl("blob:https://example.com/1234", base), "blob:https://example.com/1234");
  assert.equal(resolveWorkerScriptUrl("data:text/javascript,1", base), "data:text/javascript,1");
  // A worker's base can be its real script URL.
  assert.equal(resolveWorkerScriptUrl("child.js", "https://example.com/app/workers/parent.js"),
    "https://example.com/app/workers/child.js");
  // Nothing to resolve against.
  assert.equal(resolveWorkerScriptUrl("child.js", "blob:https://example.com/1234"), null);
});

test("buildWorkerWrapperSource: classic worker", () => {
  const info = { index: 2, name: "Worker 2", url: "https://e.com/w.js", srcUrl: "blob:https://e.com/src" };
  const src = buildWorkerWrapperSource({ info, recordStacktraces: true, module: false });
  assert.match(src, /self\.__webgpuInspectorWorkerInfo = \{"index":2/);
  assert.match(src, /__webgpuInspectorRecordStacktraces = true/);
  assert.ok(src.indexOf("importScripts(\"blob:https://e.com/src\")") < src.indexOf("importScripts(\"https://e.com/w.js\")"));
  assert.match(src, /__WebGPUInspectorWorkerLoaded/);
  assert.doesNotThrow(() => new Function(src));
});

test("buildWorkerWrapperSource: module worker buffers messages before the first await", () => {
  const info = { index: 5000, name: "Worker 1.1", url: "https://e.com/m.js", srcUrl: "blob:https://e.com/src" };
  const src = buildWorkerWrapperSource({ info, recordStacktraces: false, module: true });
  const listen = src.indexOf("addEventListener(\"message\"");
  const firstAwait = src.indexOf("await import(");
  assert.ok(listen > 0 && listen < firstAwait);
  assert.ok(src.indexOf("await import(\"blob:https://e.com/src\")") < src.indexOf("await import(\"https://e.com/m.js\")"));
  assert.match(src, /__webgpuInspectorRecordStacktraces = false/);
});

test("cspBlocksBlobWorkers", async () => {
  const { cspBlocksBlobWorkers } = await import("../../src/utils/worker_context.js");
  assert.equal(cspBlocksBlobWorkers([]), false);
  assert.equal(cspBlocksBlobWorkers(["img-src 'self'"]), false);
  assert.equal(cspBlocksBlobWorkers(["worker-src 'self'"]), true);
  assert.equal(cspBlocksBlobWorkers(["worker-src 'self' blob:"]), false);
  assert.equal(cspBlocksBlobWorkers(["default-src 'self'"]), true);
  assert.equal(cspBlocksBlobWorkers(["default-src 'self' blob:"]), false);
  // worker-src allows blob:, but importScripts of the inspector's blob: is script-src.
  assert.equal(cspBlocksBlobWorkers(["worker-src blob:; script-src 'self'"]), true);
  assert.equal(cspBlocksBlobWorkers(["script-src 'self' blob:; child-src 'none'"]), true);
  assert.equal(cspBlocksBlobWorkers(["Worker-Src BLOB:; script-src 'self' blob:"]), false);
  // Every policy is enforced.
  assert.equal(cspBlocksBlobWorkers(["default-src * blob:", "worker-src 'self'"]), true);
});
