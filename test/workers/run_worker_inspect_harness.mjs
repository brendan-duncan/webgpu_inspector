// Drives test/workers/worker_inspect_harness.html in headless Chrome with the built
// inspector injected the way the extension loader does it with "Inspect Workers" on,
// and checks worker inspection end to end. Run `npm run build` first, then:
//   node test/workers/run_worker_inspect_harness.mjs
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const puppeteer = createRequire(path.join(root, "claude-plugin/server/index.js"))("puppeteer-core");

const ContextIdStride = 2 ** 32;
const contextOfId = (id) => Math.floor(Math.abs(id) / ContextIdStride);

const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/test/workers/`;

const chromePaths = [
  process.env.WEBGPU_BRIDGE_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  process.env.LOCALAPPDATA + "/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const executablePath = chromePaths.find((p) => p && fs.existsSync(p));
if (!executablePath) {
  console.error("Chrome not found");
  process.exit(1);
}

// What webgpu_inspector_loader.js does: set the flags, install __webgpu_src, run it.
const inspectorSource = fs.readFileSync(process.env.WEBGPU_INSPECTOR_JS || path.join(root, "extensions/chrome/webgpu_inspector.js"), "utf-8");
const injected = `self.__webgpuInspectorInspectWorkers = true;
self.__webgpuInspectorRecordStacktraces = false;
self.__webgpu_src = function () {
${inspectorSource}
};
self.__webgpu_src();`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ["--enable-unsafe-webgpu", "--enable-features=WebGPU", "--no-sandbox"],
});

async function openHarness() {
  const page = await browser.newPage();
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warn") {
      console.log("[page]", msg.type(), msg.text());
    }
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluateOnNewDocument(injected);
  await page.goto(base + "worker_inspect_harness.html");
  return { page, errors };
}

const waitFor = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, { timeout }, arg).catch(() => null);
const appMessage = (page, tag, type) => waitFor(page,
  ([tag, type]) => window.__appMessages.find((m) => m && m.tag === tag && m.type === type),
  [tag, type]).then(() => page.evaluate(([tag, type]) =>
  window.__appMessages.filter((m) => m && m.tag === tag && m.type === type).pop() ?? null, [tag, type]));

try {
  // ---- Classic, module, blob (revoked), nested, immediate-message module ----
  {
    const { page, errors } = await openHarness();
    await page.evaluate(() => {
      startClassic("c1");
      startClassic("c2");
      startModule("m1");
      startClassic("n1", "&nested=1");
      startModuleWithImmediateMessage("mi");
      return startBlob("b1");
    });

    for (const tag of ["c1", "c2", "m1", "n1", "b1"]) {
      const ready = await appMessage(page, tag, "ready");
      check(`${tag}: worker loaded and created a device`, ready, ready ?? "timeout");
      if (tag !== "b1") {
        check(`${tag}: relative fetch resolves against the script`, ready?.fetchOk === true);
      }
    }
    const immediate = await appMessage(page, "mi", "status");
    check("module worker: message posted right after construction is delivered", immediate);

    const childReady = await waitFor(page, () => window.__appMessages.find((m) => m.type === "fromChild" && m.data.type === "ready"));
    check("nested worker with a relative URL loads", childReady);

    for (const tag of ["c1", "m1", "n1"]) {
      await page.evaluate((tag) => window.__workers[tag].postMessage({ type: "status" }), tag);
      const status = await appMessage(page, tag, "status");
      check(`${tag}: self.location is the real script URL`, status?.location?.startsWith(base + "gpu_worker.js?tag=" + tag), status?.location);
      check(`${tag}: new URL(x, self.location) resolves against the script`, status?.relativeUrl === base + "data.bin", status?.relativeUrl);
      check(`${tag}: worker handlers saw no inspector messages`, status?.leaked === 0, status?.leaked);
    }
    await page.evaluate(() => window.__workers.n1.postMessage({ type: "toChild", msg: { type: "status" } }));
    await waitFor(page, () => window.__appMessages.find((m) => m.type === "fromChild" && m.data.type === "status"));
    const childStatus = await page.evaluate(() => window.__appMessages.find((m) => m.type === "fromChild" && m.data.type === "status")?.data);
    check("nested child: self.location is the real script URL", childStatus?.location === base + "gpu_worker.js?tag=n1.child", childStatus?.location);
    check("nested child: handlers saw no inspector messages", childStatus?.leaked === 0);

    // Object ids: every worker's objects are reported, under distinct contexts.
    await new Promise((r) => setTimeout(r, 500));
    const added = await page.evaluate(() => window.__inspectorMessages
      .filter((m) => m.action === "webgpu_inspect_add_object")
      .map((m) => ({ id: m.id, type: m.type, label: (() => { try { return JSON.parse(m.descriptor)?.label ?? ""; } catch (e) { return ""; } })(), worker: m.__webgpuInspectorWorker })));
    const buffers = new Map(added.filter((o) => o.type === "Buffer").map((o) => [o.label.split(" ")[0], o]));
    const tags = ["c1", "c2", "m1", "n1", "b1", "n1.child"];
    const contexts = tags.map((t) => buffers.get(t) ? contextOfId(buffers.get(t).id) : -1);
    check("every worker's objects reached the page", contexts.every((c) => c > 0), Object.fromEntries(tags.map((t, i) => [t, contexts[i]])));
    check("each worker has its own context", new Set(contexts).size === contexts.length);
    const ids = added.map((o) => o.id);
    check("object ids are unique across workers", new Set(ids).size === ids.length, `${ids.length} objects`);
    check("objects from workers are tagged as worker messages", added.every((o) => o.worker === true));
    check("nested worker context is in the random range", contexts[5] >= 4096);

    const created = await page.evaluate(() => window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_worker_created")
      .map((m) => ({ context: m.context, parent: m.parent, name: m.name, url: m.url })));
    check("WorkerCreated for each worker (7 incl. nested)", created.length === 7, created.map((c) => `${c.name}@${c.context}<${c.parent}`).join(" "));
    const nestedCreated = created.find((c) => c.context === contexts[5]);
    check("nested WorkerCreated names its parent", nestedCreated && nestedCreated.parent === contexts[3], nestedCreated);

    // Terminate / close.
    await page.evaluate(() => window.__workers.c1.terminate());
    await page.evaluate(() => window.__workers.m1.postMessage({ type: "close" }));
    await waitFor(page, (n) => window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_worker_terminated").length >= n, 2);
    const terminated = await page.evaluate(() => window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_worker_terminated").map((m) => m.context));
    check("terminate() reports WorkerTerminated", terminated.includes(contexts[0]), terminated);
    check("self.close() reports WorkerTerminated", terminated.includes(contexts[2]), terminated);

    // The app's revocation of the blob: URL was deferred until the worker loaded, then applied.
    const blobRevoked = await page.evaluate(async () => {
      try {
        await fetch(window.__blobUrl);
        return false;
      } catch (e) {
        return true;
      }
    });
    check("blob: worker URL revoked once the worker loaded", blobRevoked);

    // A texture request is answered only by the worker that owns the texture.
    const c2Texture = added.find((o) => o.type === "Texture" && o.label === "c2 target") ?? { id: -1 };
    await page.evaluate((id) => {
      window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
        __webgpuInspector: true, action: "webgpu_inspect_request_texture", id, mipLevel: 0 } }));
    }, c2Texture.id);
    await new Promise((r) => setTimeout(r, 100));
    await page.evaluate(() => { for (const tag of ["c2", "n1", "b1"]) { window.__workers[tag].postMessage({ type: "render" }); } });
    await waitFor(page, () => window.__inspectorMessages.find((m) => m.action === "webgpu_inspect_capture_texture_data"));
    await new Promise((r) => setTimeout(r, 300));
    const textureReplies = await page.evaluate(() => window.__inspectorMessages
      .filter((m) => m.action === "webgpu_inspect_capture_texture_frames" || m.action === "webgpu_inspect_capture_texture_data")
      .map((m) => ({ action: m.action, id: m.id })));
    check("RequestTexture answered by the owning worker only",
      textureReplies.length > 0 && textureReplies.filter((r) => r.action.endsWith("_data")).every((r) => r.id === c2Texture.id),
      textureReplies);

    const leaks = await page.evaluate(() => window.__appLeaks);
    check("page worker handlers (onmessage + addEventListener) saw no inspector messages", leaks === 0, leaks);
    check("no page errors", errors.length === 0, errors);
    const workerErrors = await page.evaluate(() => window.__appMessages.filter((m) => m.type === "workerError" || m.type === "error"));
    check("no worker errors", workerErrors.length === 0, workerErrors);
    await page.close();
  }

  // ---- Capture in a setTimeout-driven worker (no requestAnimationFrame) ----
  for (const mode of ["timeout", "message"]) {
    const { page, errors } = await openHarness();
    await page.evaluate((mode) => startClassic("t1", mode === "timeout" ? "&loop=timeout" : ""), mode);
    await appMessage(page, "t1", "ready");
    // Past the start-up grace period during which frames aren't inferred from submits.
    await new Promise((r) => setTimeout(r, 1300));
    await page.evaluate(() => {
      const data = JSON.stringify({ frame: -1, captureFrameCount: 1 });
      window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
        __webgpuInspector: true, __webgpuInspectorPanel: true, action: "webgpu_inspector_capture", data } }));
    });
    if (mode === "message") {
      await new Promise((r) => setTimeout(r, 100));
      await page.evaluate(() => window.__workers.t1.postMessage({ type: "render" }));
    }
    const done = await waitFor(page, () => window.__inspectorMessages.find((m) => m.action === "webgpu_inspect_capture_frame_commands"), undefined, 10000);
    const capture = await page.evaluate(() => {
      const results = window.__inspectorMessages.find((m) => m.action === "webgpu_inspect_capture_frame_results");
      const commands = window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_capture_frame_commands");
      return { results: results ? { count: results.count, worker: results.__webgpuInspectorWorker } : null,
        methods: commands.flatMap((c) => (c.commands || []).map((x) => x.method)) };
    });
    check(`capture completes in a ${mode}-driven worker`, done && capture.results?.worker && capture.results.count > 0, capture.results);
    check(`${mode}-driven capture contains the frame's submit`, capture.methods.includes("submit") && capture.methods.includes("beginRenderPass"), capture.methods.join(","));
    check(`${mode}: no page errors`, errors.length === 0, errors);
    await page.close();
  }

  // ---- A CSP that blocks blob: workers: the worker still runs, uninspected ----
  {
    const page = await browser.newPage();
    const warnings = [];
    page.on("console", (msg) => { if (msg.type() === "warn") warnings.push(msg.text()); });
    await page.evaluateOnNewDocument(injected);
    await page.goto(base + "worker_csp_harness.html");
    const ready = await waitFor(page, () => window.__appMessages.find((m) => m.type === "ready"));
    const messages = await page.evaluate(() => window.__appMessages);
    check("CSP blocks blob: workers: worker runs uninspected", ready, messages);
    check("CSP blocks blob: workers: a warning explains why", warnings.some((w) => w.includes("Could not inject the inspector")), warnings);
    await page.close();
  }

  // ---- Regression: a rAF-driven page keeps its own frames and page-context ids ----
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.evaluateOnNewDocument(injected);
    await page.evaluateOnNewDocument(() => {
      window.__inspectorMessages = [];
      window.addEventListener("__WebGPUInspector", (event) => {
        const d = event.detail;
        if (d && d.__webgpuInspector) {
          window.__inspectorMessages.push(...(d.__webgpuInspectorBatch || [d]));
        }
      });
    });
    await page.goto(base + "../triangle.html");
    await new Promise((r) => setTimeout(r, 1500));
    // Request the capture the way content_script.js does: store the request (for a reload)
    // and send the Capture event.
    await page.evaluate(() => {
      const data = JSON.stringify({ frame: -1, captureFrameCount: 1 });
      sessionStorage.setItem("WEBGPU_INSPECTOR_CAPTURE_FRAME", data);
      window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
        __webgpuInspector: true, __webgpuInspectorPanel: true, action: "webgpu_inspector_capture", data } }));
    });
    await waitFor(page, () => window.__inspectorMessages.find((m) => m.action === "webgpu_inspect_capture_frame_commands"), undefined, 10000);
    const info = await page.evaluate(() => ({
      deltas: window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_delta_time").length,
      ids: window.__inspectorMessages.filter((m) => m.action === "webgpu_inspect_add_object").map((m) => m.id),
      capture: window.__inspectorMessages.find((m) => m.action === "webgpu_inspect_capture_frame_results")?.count ?? 0
    }));
    check("rAF page: frames counted", info.deltas > 10, info.deltas);
    check("rAF page: object ids unchanged (context 0)", info.ids.length > 0 && info.ids.every((id) => contextOfId(id) === 0), info.ids.slice(0, 8));
    check("rAF page: capture completes", info.capture > 0, info.capture);
    check("rAF page: no page errors", errors.length === 0, errors);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
