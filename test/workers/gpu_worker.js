// A small WebGPU worker used by worker_inspect_harness.html. It works as a classic or
// a module worker, and from a blob: URL. Options come from its URL query (so they also
// test that an inspected worker still sees its real self.location):
//   tag=<name>        name reported in every message
//   loop=timeout      render from a setTimeout loop (no requestAnimationFrame)
//   nested=1          create a child worker from a relative URL
// Messages: { type: "render" | "status" | "close" | "toChild", msg }.
const params = new URLSearchParams(self.location.search);
const tag = self.__testTag || params.get("tag") || "worker";
let leaked = 0;
let device = null;
let texture = null;
let child = null;
let renders = 0;

function post(message) {
  self.postMessage({ tag, ...message });
}

function isInspectorMessage(data) {
  return !!data && typeof data === "object" && (data.__WebGPUInspector || data.__webgpuInspector);
}

function render() {
  if (!device) {
    return;
  }
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store", clearValue: [renders % 2, 0, 0, 1] }]
  });
  pass.end();
  device.queue.submit([encoder.finish()]);
  renders++;
}

// The app's handlers must never see inspector traffic.
self.addEventListener("message", (event) => {
  if (isInspectorMessage(event.data)) {
    leaked++;
  }
});

self.onmessage = (event) => {
  const data = event.data;
  if (isInspectorMessage(data)) {
    leaked++;
    return;
  }
  if (data.type === "render") {
    render();
    post({ type: "rendered", renders });
  } else if (data.type === "status") {
    let relativeUrl = null;
    try {
      relativeUrl = new URL("data.bin", self.location).href;
    } catch (e) {
      relativeUrl = String(e);
    }
    post({ type: "status", leaked, renders, location: self.location.href, relativeUrl, hasDevice: !!device });
  } else if (data.type === "toChild") {
    if (child) {
      child.postMessage(data.msg);
    }
  } else if (data.type === "close") {
    self.close();
  }
};

async function init() {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) {
    post({ type: "error", error: "no adapter" });
    return;
  }
  device = await adapter.requestDevice();
  device.createBuffer({ size: 256, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: `${tag} buffer` });
  texture = device.createTexture({
    size: [4, 4], format: "rgba8unorm", label: `${tag} target`,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
  });

  if (params.get("loop") === "timeout") {
    const tick = () => {
      render();
      setTimeout(tick, 16);
    };
    setTimeout(tick, 16);
  }

  let fetchOk = null;
  if (self.location.protocol.startsWith("http")) {
    try {
      // Relative to this script, not to the inspector's blob: wrapper.
      fetchOk = (await fetch("gpu_worker.js")).ok;
    } catch (e) {
      fetchOk = false;
    }
  }

  if (params.get("nested") === "1") {
    child = new Worker(`gpu_worker.js?tag=${tag}.child`);
    child.onmessage = (event) => {
      if (isInspectorMessage(event.data)) {
        leaked++;
        return;
      }
      post({ type: "fromChild", data: event.data });
    };
  }

  post({ type: "ready", fetchOk });
}

init().catch((e) => post({ type: "error", error: String(e) }));
