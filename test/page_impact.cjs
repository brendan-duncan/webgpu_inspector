// Run after npm run build and npm run plugin:deps. Pass a Chrome for Testing
// executable path as argv[2] or set CHROME_PATH. Each launch uses a fresh profile.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const puppeteer = require("../claude-plugin/server/node_modules/puppeteer-core");

const executablePath = process.argv[2] || process.env.CHROME_PATH;
const fixture = fs.readFileSync(path.join(__dirname, "inspector_overhead_benchmark.html"), "utf8")
  .replace('value="500"', 'value="5"');
const idle = '<iframe src="/blank"></iframe>'.repeat(12);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/" ? fixture : req.url === "/idle" ? idle : "");
});

async function checkPageBehavior(app, root) {
  const bundle = file => path.resolve(__dirname, "../extensions/chrome", file);
  await app.goto(root + "blank");
  await app.addScriptTag({ path: bundle("webgpu_inspector.js") });
  const result = await app.evaluate(async () => {
    const inspector = self.webgpuInspector;
    inspector.initialize();
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice(undefined);
    const before = inspector._trackedObjects.size;
    for (let i = 0; i < 500; i++) document.createElement("canvas").getContext("2d");
    const canvasGrowth = inspector._trackedObjects.size - before;
    const buffer = device.createBuffer(Object.freeze({ size: 6, usage: GPUBufferUsage.INDEX }));
    device.pushErrorScope("validation");
    device.createShaderModule({ code: "invalid" });
    const applicationCaughtError = !!(await device.popErrorScope());

    device.pushErrorScope("validation");
    const texture = device.createTexture(Object.freeze({
      format: "rgba8unorm", size: [8, 8], sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT
    }));
    inspector.beginFrameCapture();
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{
      view: texture.createView(), loadOp: "clear", clearValue: [1, 0, 0, 1], storeOp: "store"
    }] });
    pass.setVertexBuffer(0, null);
    pass.setIndexBuffer(buffer, "uint16");
    pass.end();
    const command = encoder.finish();
    device.queue.submit([]);
    await device.queue.onSubmittedWorkDone();
    device.queue.submit([command]);
    inspector.endFrameCapture();
    await inspector._waitForCapturedReadbacks();
    const pixel = inspector._localCapture._objects.get(texture.__id).imageData[0].slice(0, 4);
    const reading = inspector.readBuffer(buffer.__id, 0, 6);
    const intervening = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM });
    const observed = !!intervening.__id;
    const read = await reading;
    const live = await inspector.readTexture(texture.__id, { width: 1, height: 1 });
    return { canvasGrowth, applicationCaughtError, observed, bytes: read.byteLength, pixel: Array.from(pixel),
      live: Array.from(atob(live.base64).slice(0, 4), c => c.charCodeAt(0)),
      validation: (await device.popErrorScope())?.message ?? null };
  });
  const red = [255, 0, 0, 255];
  assert.deepEqual(result, { canvasGrowth: 0, applicationCaughtError: true, observed: true, bytes: 4,
    pixel: red, live: red, validation: null });

  await app.goto(root + "blank");
  await app.evaluate(() => {
    self.fetch = async (input, init) => new Request(input, init).method;
    sessionStorage.setItem("WEBGPU_RECORDER_LOADED", "1%test%false%2%%true%binary");
  });
  await app.addScriptTag({ path: bundle("webgpu_recorder_loader.js") });
  const recorded = await app.evaluate(async () => {
    const method = await fetch(new Request(location.href, { method: "POST", body: "test" }));
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const buffer = device.createBuffer(Object.freeze({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
    buffer.destroy();
    const rejection = await Promise.race([
      buffer.mapAsync(GPUMapMode.READ).then(() => "resolved", e => e.name),
      new Promise(resolve => setTimeout(() => resolve("pending"), 2000))
    ]);
    const uniform = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM });
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {} }] });
    self.keepAlive = { device, uniform, layout };
    self.groups = Array.from({ length: 5000 }, () => new WeakRef(device.createBindGroup({
      layout, entries: [{ binding: 0, resource: { buffer: uniform } }]
    })));
    await device.queue.onSubmittedWorkDone();
    return { method, rejection, loaded: !!self.__webgpu_src };
  });
  assert.deepEqual(recorded, { method: "POST", rejection: "OperationError", loaded: true });
  const cdp = await app.createCDPSession();
  for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
  const retained = await app.evaluate(() => self.groups.filter(ref => ref.deref()).length);
  assert.equal(retained, 0, "waiting recorder retained temporary bind groups");
  console.log("Page behavior, MSAA pixels, live reads and recorder garbage collection passed");
}

async function exercisePanel(browser, worker, app, root) {
  await app.goto(root);
  await app.bringToFront();
  const tabId = await worker.evaluate(async () =>
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
  const panel = await browser.newPage();
  // The real panel is opened in an extension tab. Supply the inspected tab id
  // normally provided by DevTools and observe messages on the real runtime port.
  await panel.evaluateOnNewDocument(id => {
    chrome.devtools = { inspectedWindow: { tabId: id } };
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    window.stats = {};
    chrome.runtime.connect = (...args) => {
      const port = window.testPort = connect(...args);
      port.onMessage.addListener(m => {
        window.stats[m.action] = (window.stats[m.action] ?? 0) + 1;
      });
      return port;
    };
  }, tabId);
  await panel.goto(worker.url().replace("/background.js", "/webgpu_inspector_panel.html"));
  await panel.waitForFunction(() => !!window.testPort);
  await app.bringToFront();
  const post = message => panel.evaluate(m => window.testPort.postMessage({
    ...m, __webgpuInspector: true, __webgpuInspectorPanel: true, tabId: chrome.devtools.inspectedWindow.tabId
  }), message);
  await Promise.all([app.waitForNavigation(), post({ action: "webgpu_initialize_inspector" })]);
  await app.waitForFunction(() => !!self.webgpuInspector && samples.length > 0);
  for (let n = 1; n <= 2; n++) {
    await post({ action: "webgpu_inspector_capture", frame: -1, requestId: "test" + n,
      captureFrameCount: 1, captureTimestamps: true });
    await panel.waitForFunction(count => window.stats.webgpu_inspect_capture_frame_results >= count &&
      window.stats.webgpu_inspect_capture_texture_data >= count, { polling: 50 }, n);
  }
  await panel.waitForFunction(() => document.querySelectorAll(".capture_pass_texture").length >= 2, { polling: 50 });
  assert.equal(await panel.evaluate(() => window.stats.webgpu_inspect_capture_started), 2);

  await Promise.all([app.waitForNavigation(), post({ action: "webgpu_initialize_recorder", frames: 1,
    download: false, recordMode: 2, recordFrame: "", continuous: true, output: "binary", filename: "test" })]);
  await app.waitForFunction(() => samples.length > 0);
  for (let n = 1; n <= 2; n++) {
    await post({ action: "webgpu_record_frame" });
    await panel.waitForFunction(count => window.stats.webgpu_record_binary >= count &&
      document.body.textContent.includes("Initialize Commands"), { polling: 50 }, n);
  }
  const messages = await panel.evaluate(() => window.stats);
  assert.equal(messages.webgpu_record_binary, 2);
  assert.equal(messages.webgpu_record_command, undefined);
  assert.equal(messages.webgpu_inspect_capture_read_failed, undefined);
  // Intercept the browser download in the fixture so the test writes no files.
  await app.evaluateOnNewDocument(() => {
    HTMLAnchorElement.prototype.click = async function () {
      if (this.download.endsWith(".wgpu")) {
        const file = await (await fetch(this.href)).blob();
        window.recordingHeader = await file.slice(0, 4).text();
      }
    };
  });
  await Promise.all([app.waitForNavigation(), post({ action: "webgpu_initialize_recorder", frames: 1,
    download: true, recordMode: 2, recordFrame: "", continuous: true, output: "binary", filename: "download" })]);
  await app.waitForFunction(() => samples.length > 0);
  await post({ action: "webgpu_record_frame" });
  await app.waitForFunction(() => !!window.recordingHeader);
  assert.equal(await app.evaluate(() => window.recordingHeader), "WGPR");
  assert.equal(await panel.evaluate(() => window.stats.webgpu_record_binary), 2);
  console.log("Two captures, two panel recordings and a download-only binary passed");
}

async function measure(root, installed, verify = true) {
  const browser = await puppeteer.launch({ executablePath, headless: true, pipe: true,
    enableExtensions: installed ? [path.resolve(__dirname, "../extensions/chrome")] : false,
    args: ["--disable-background-networking", "--no-first-run"] });
  try {
    const app = await browser.newPage();
    let worker;
    if (installed) {
      const target = await browser.waitForTarget(t => t.type() === "service_worker" && t.url().endsWith("/background.js"));
      worker = await target.worker();
      await worker.evaluate(() => {
        self.pagePorts = 0;
        chrome.runtime.onConnect.addListener(port => {
          if (port.name === "webgpu-inspector-page") self.pagePorts++;
        });
      });
    }
    const samples = [];
    for (let i = 0; i < 14; i++) {
      await app.goto(root + "idle");
      const timing = await app.evaluate(() => performance.getEntriesByType("navigation")[0].loadEventEnd);
      if (i >= 2) samples.push(timing);
    }
    samples.sort((a, b) => a - b);
    console.log(installed ? "Installed" : "Control", "12-iframe navigation median (ms)",
      ((samples[5] + samples[6]) / 2).toFixed(1));
    if (!verify) return;
    if (installed) {
      assert.equal(await worker.evaluate(() => self.pagePorts), 0, "idle frames opened page ports");
      const errors = [];
      browser.on("targetcreated", async target => {
        const page = await target.page();
        page?.on("pageerror", e => errors.push(e.message));
      });
      app.on("pageerror", e => errors.push(e.message));
      await exercisePanel(browser, worker, app, root);
      assert.deepEqual(errors, []);
    } else {
      await checkPageBehavior(app, root);
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  assert.ok(executablePath, "Pass the Chrome for Testing executable path");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const root = "http://127.0.0.1:" + server.address().port + "/";
  try {
    await measure(root, false);
    await measure(root, true);
    await measure(root, false, false);
  } finally {
    server.close();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
