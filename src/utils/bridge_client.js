// Page-side client for the WebGPU Inspector Claude Code plugin's live bridge.
//
// This is the "local server" side of the inspector: it is constructed only
// when a page explicitly calls `webgpuInspector.initializeServer()`. Pages
// that use the normal `initialize()` / `saveCaptureData()` file-download flow
// never create one, so no socket is ever opened for regular usage.
//
// Responsibilities:
//  - Maintain a WebSocket connection to the bridge server (the plugin).
//  - On a `capture` request, drive the inspector's existing local-capture API
//    (`beginFrameCapture()` / `endFrameCapture()`) around the page's frames.
//  - Build the capture JSON with `saveCaptureData({ download: false })` and
//    upload it to the bridge over HTTP instead of downloading a file.
//
// The bridge server lives in `claude-plugin/server/` and is what Claude talks
// to over MCP. This file only knows how to talk to that bridge; it has no
// dependency on the plugin itself.

import { encodeCaptureBinaryParts } from "./capture_binary.js";

const DEFAULT_URL = "ws://localhost:9690/page";

// If a capture is requested but the page does not produce a new animation
// frame within this window, fall back to an immediate begin/end capture so a
// non-rAF (e.g. compute-only) page still yields a capture.
const FRAME_WAIT_MS = 3000;

export class BridgeClient {
  constructor(inspector, options) {
    this._inspector = inspector;
    options = options || {};

    this._url = options.url || DEFAULT_URL;
    this._httpBase = options.httpBase || _deriveHttpBase(this._url);
    this._token = options.token || null;
    this._name = options.name || _defaultName();
    this._autoReconnect = options.autoReconnect !== false;

    this._ws = null;
    this._connected = false;
    this._closed = false;
    this._reconnectTimer = null;

    // Capture driver state.
    this._capturing = false;
    this._activeRequestId = null;
    this._framesRemaining = 0;
    this._fallbackTimer = null;
    // Per-request capture options (maxBufferSize / passLabel / passType),
    // forwarded into beginFrameCapture so scoped/size-capped captures work.
    this._captureOptions = null;

    this._installRafHook();
  }

  // --- Connection -----------------------------------------------------------

  connect() {
    if (this._closed || this._ws) {
      return;
    }
    let ws;
    try {
      ws = new WebSocket(this._url);
    } catch (e) {
      this._log("failed to open WebSocket:", e && e.message);
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.addEventListener("open", () => {
      this._connected = true;
      this._log("connected to bridge at", this._url);
      this._send({
        type: "hello",
        name: this._name,
        url: _location(),
        userAgent: (typeof navigator !== "undefined" && navigator.userAgent) || "",
        isWorker: typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope,
        hasRequestAnimationFrame: typeof self.requestAnimationFrame === "function"
      });
    });

    ws.addEventListener("message", (event) => this._onMessage(event));

    ws.addEventListener("close", () => {
      this._connected = false;
      this._ws = null;
      // Nobody is left to read a running ablation's result: stop it, so the page
      // goes back to rendering normally.
      this._ablationCancelled = true;
      if (!this._closed) {
        this._scheduleReconnect();
      }
    });

    ws.addEventListener("error", () => {
      // The close handler drives reconnect; nothing extra to do here.
    });
  }

  close() {
    this._closed = true;
    this._autoReconnect = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      try {
        this._ws.close();
      } catch (e) { /* ignore */ }
      this._ws = null;
    }
  }

  _scheduleReconnect() {
    if (!this._autoReconnect || this._closed || this._reconnectTimer) {
      return;
    }
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, 2000);
  }

  _send(obj) {
    if (this._ws && this._connected) {
      try {
        this._ws.send(JSON.stringify(obj));
      } catch (e) {
        this._log("send failed:", e && e.message);
      }
    }
  }

  _onMessage(event) {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) {
      return;
    }
    switch (msg && msg.type) {
      case "capture":
        this._startCapture(msg);
        break;
      case "readBuffer":
        this._handleReadBuffer(msg);
        break;
      case "readTexture":
        this._handleReadTexture(msg);
        break;
      case "frameStats":
        this._handleFrameStats(msg);
        break;
      case "replaceShader":
        this._handleReplaceShader(msg);
        break;
      case "restoreShader":
        this._handleRestoreShader(msg);
        break;
      case "ablatePasses":
        this._handleAblatePasses(msg);
        break;
      case "ping":
        this._send({ type: "pong" });
        break;
      default:
        break;
    }
  }

  // --- Live buffer readback -------------------------------------------------

  // Read a live GPU buffer's current contents and send the bytes back over the
  // WebSocket. Delegates the actual GPU work to the inspector, which knows how
  // to allocate a readback buffer and map it.
  async _handleReadBuffer(msg) {
    try {
      const result = await this._inspector.readBuffer(msg.bufferId, msg.offset, msg.size);
      this._send({
        type: "readResult",
        requestId: msg.requestId,
        bufferId: msg.bufferId,
        offset: result.offset || 0,
        byteLength: result.byteLength || 0,
        base64: result.base64 || "",
        truncated: result.truncated || null
      });
    } catch (e) {
      this._send({
        type: "readResult",
        requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e)
      });
    }
  }

  // Read a live GPU texture region and send its pixel bytes (base64) + layout back
  // over the WebSocket. Like _handleReadBuffer, the GPU work lives in the inspector.
  async _handleReadTexture(msg) {
    try {
      const r = await this._inspector.readTexture(msg.textureId, {
        mipLevel: msg.mipLevel, layer: msg.layer,
        x: msg.x, y: msg.y, width: msg.width, height: msg.height
      });
      this._send({ type: "readTextureResult", requestId: msg.requestId, ...r });
    } catch (e) {
      this._send({
        type: "readTextureResult",
        requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e)
      });
    }
  }

  // --- Live shader editing ---------------------------------------------------

  // Swap a live shader module's code, as the Inspect panel's shader editor
  // does: the module and every pipeline using it are re-created, and the page
  // renders with them from its next frame. Replies with the validation errors.
  async _handleReplaceShader(msg) {
    try {
      const pending = this._inspector._compileShader(msg.shaderId, msg.code);
      if (!pending) {
        throw new Error(`Shader module ${msg.shaderId} is not live on this page.`);
      }
      const result = await pending;
      this._send({ type: "shaderEditResult", requestId: msg.requestId, ...result });
    } catch (e) {
      this._send({ type: "shaderEditResult", requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e) });
    }
  }

  _handleRestoreShader(msg) {
    try {
      if (!this._inspector._revertShader(msg.shaderId)) {
        throw new Error(`Shader module ${msg.shaderId} is not live on this page.`);
      }
      this._send({ type: "shaderEditResult", requestId: msg.requestId, restored: true });
    } catch (e) {
      this._send({ type: "shaderEditResult", requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e) });
    }
  }

  // --- Live pass ablation ------------------------------------------------------

  // Measure what render passes cost by turning them partly off on the live page
  // (see pass_ablation.js). The page renders wrong images while this runs; the
  // inspector restores it when the run ends, fails, or the bridge disconnects.
  async _handleAblatePasses(msg) {
    this._ablationCancelled = false;
    try {
      const result = await this._inspector.ablatePasses({
        pass: msg.pass,
        modes: msg.modes,
        frames: msg.frames,
        warmupFrames: msg.warmupFrames,
        blockFrames: msg.blockFrames,
        maxPasses: msg.maxPasses,
        isCancelled: () => this._ablationCancelled || this._closed
      });
      this._send({ type: "ablateResult", requestId: msg.requestId, ...result });
    } catch (e) {
      this._send({ type: "ablateResult", requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e) });
    }
  }

  // --- Live frame-health stats ----------------------------------------------

  // Sample the inspector's live frame metrics across a short window and report
  // aggregates: frame rate, dropped frames, CPU submit time, and a bound verdict.
  // Per-pass GPU time isn't available live (it's measured only during a timestamp
  // capture), so the verdict can flag CPU-bound but defers GPU-vs-vsync to a
  // profilePasses capture. What is measured live, without timestamp queries, is
  // the GPU latency of each frame in the window: from its last queue.submit() to
  // queue.onSubmittedWorkDone() resolving. It includes the GPU-process round
  // trip, so it is an upper bound on the frame's GPU time, not the GPU time.
  _handleFrameStats(msg) {
    const round3 = (v) => Math.round(v * 1000) / 1000;
    const durationMs = Math.min(Math.max((msg.durationMs | 0) || 1000, 100), 10000);
    let start, startTime, frameTimes;
    try {
      start = this._inspector.getFrameStats();
      startTime = performance.now();
      // Resolves a little after the window, once the last frames' work is done.
      frameTimes = this._inspector.measureFrameTimes(durationMs);
    } catch (e) {
      this._send({ type: "frameStatsResult", requestId: msg.requestId,
        error: (e && e.message) ? e.message : String(e) });
      return;
    }
    const roundStats = (s) => (s ? { mean: round3(s.mean), p50: round3(s.p50), p90: round3(s.p90), samples: s.samples } : null);
    setTimeout(async () => {
      try {
        const end = this._inspector.getFrameStats();
        const elapsedMs = performance.now() - startTime;
        const framesRendered = Math.max(0, end.frameIndex - start.frameIndex);
        const droppedFrames = Math.max(0, end.skippedTotal - start.skippedTotal);
        const fps = elapsedMs > 0 ? (framesRendered / (elapsedMs / 1000)) : 0;
        const budget = end.refreshMs > 0 ? end.refreshMs : end.avgFrameMs;
        const cpuBound = end.cpuSubmitMs > 0 && budget > 0 && (end.cpuSubmitMs / budget) > 0.8;
        const times = await frameTimes;
        this._send({
          type: "frameStatsResult",
          requestId: msg.requestId,
          windowMs: Math.round(elapsedMs),
          framesRendered,
          droppedFrames,
          fps: Math.round(fps * 10) / 10,
          avgFrameMs: round3(end.avgFrameMs),
          worstFrameMs: round3(end.worstFrameMs),
          cpuSubmitMs: round3(end.cpuSubmitMs),
          refreshMs: round3(end.refreshMs),
          frameIntervalMs: roundStats(times.frameIntervalMs),
          gpuLatencyMs: roundStats(times.gpuLatencyMs),
          gpuLatencyNote: "From each frame's last queue.submit() to queue.onSubmittedWorkDone() resolving: no timestamp queries, not capped by vsync, and it includes the GPU-process round trip. An upper bound on the frame's GPU time.",
          bound: cpuBound ? "CPU" : "GPU/vsync"
        });
      } catch (e) {
        this._send({ type: "frameStatsResult", requestId: msg.requestId,
          error: (e && e.message) ? e.message : String(e) });
      }
    }, durationMs);
  }

  // --- Capture driver -------------------------------------------------------

  // Wrap requestAnimationFrame so that, while a capture is in progress, each
  // frame the page renders is bracketed by begin/endFrameCapture. The hook is
  // a no-op passthrough whenever no capture is active.
  _installRafHook() {
    if (typeof self.requestAnimationFrame !== "function") {
      return; // Worker / non-rAF context: the immediate fallback handles it.
    }
    const origRaf = self.requestAnimationFrame.bind(self);
    const client = this;
    self.requestAnimationFrame = function (callback) {
      return origRaf(function (time) {
        if (client._framesRemaining > 0) {
          client._inspector.beginFrameCapture(client._captureOptions);
          try {
            callback(time);
          } finally {
            client._inspector.endFrameCapture();
            client._onFrameCaptured();
          }
        } else {
          callback(time);
        }
      });
    };
  }

  _startCapture(msg) {
    if (this._capturing) {
      this._send({
        type: "captureError",
        requestId: msg.requestId,
        message: "A capture is already in progress."
      });
      return;
    }
    this._capturing = true;
    this._activeRequestId = msg.requestId;
    this._framesRemaining = Math.max(1, (msg.frames | 0) || 1);
    this._captureOptions = {
      maxCaptureSize: typeof msg.maxCaptureSize === "number" ? msg.maxCaptureSize : undefined,
      maxBufferSize: (typeof msg.maxBufferSize === "number") ? msg.maxBufferSize : undefined,
      maxTextureSize: (typeof msg.maxTextureSize === "number") ? msg.maxTextureSize : undefined,
      passLabel: msg.passLabel,
      passType: msg.passType,
      captureTimestamps: !!msg.captureTimestamps
    };

    this._send({
      type: "captureStarted",
      requestId: msg.requestId,
      frames: this._framesRemaining
    });

    this._armFallback();
  }

  _armFallback() {
    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer);
    }
    this._fallbackTimer = setTimeout(() => {
      this._fallbackTimer = null;
      this._immediateCapture();
    }, FRAME_WAIT_MS);
  }

  _onFrameCaptured() {
    this._framesRemaining--;
    if (this._framesRemaining > 0) {
      this._armFallback();
    } else {
      if (this._fallbackTimer) {
        clearTimeout(this._fallbackTimer);
        this._fallbackTimer = null;
      }
      this._finishCapture();
    }
  }

  // The page did not render a frame in time (no rAF loop, or it stalled).
  // Capture whatever GPU work happens within a single synchronous begin/end
  // pair so the request still resolves with a valid (if possibly empty) file.
  _immediateCapture() {
    if (!this._capturing || this._framesRemaining <= 0) {
      return;
    }
    this._inspector.beginFrameCapture(this._captureOptions);
    this._inspector.endFrameCapture();
    this._framesRemaining = 0;
    this._finishCapture();
  }

  async _finishCapture() {
    const requestId = this._activeRequestId;
    try {
      // `saveCaptureData` returns `{ metadata, payloads }`: metadata is small,
      // payload bytes are streamed out-of-band so nothing is ever stringified
      // as one giant blob.
      const stream = await this._inspector.saveCaptureData(undefined, { download: false });
      const metadata = stream.metadata;
      await this._upload(requestId, stream);
      this._send({
        type: "captureComplete",
        requestId,
        frame: metadata && metadata.frame,
        commands: metadata && metadata.commands ? metadata.commands.length : 0,
        objects: metadata && metadata.objects ? Object.keys(metadata.objects).length : 0
      });
    } catch (e) {
      this._send({
        type: "captureError",
        requestId,
        message: (e && e.message) ? e.message : String(e)
      });
    } finally {
      this._capturing = false;
      this._activeRequestId = null;
    }
  }

  async _upload(requestId, stream) {
    let url = `${this._httpBase}/capture/${encodeURIComponent(requestId)}`;
    if (this._token) {
      url += `?token=${encodeURIComponent(this._token)}`;
    }
    // Build the body in the WGPUCAP binary container: the Blob parts reference
    // the payload typed arrays directly, so the upload carries raw bytes (no
    // base64 inflation) and never allocates giant strings.
    // text/plain keeps this a CORS "simple request" (no preflight); the bridge
    // sniffs the WGPUCAP magic regardless of the declared content type.
    const { parts } = encodeCaptureBinaryParts(stream);
    const body = new Blob(parts, { type: "text/plain" });
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body
    });
    if (!response.ok) {
      throw new Error(`Capture upload failed: HTTP ${response.status}`);
    }
  }

  _log(...args) {
    if (typeof console !== "undefined" && console.log) {
      console.log("[webgpu-inspector bridge]", ...args);
    }
  }
}

function _deriveHttpBase(wsUrl) {
  try {
    const u = new URL(wsUrl);
    const protocol = u.protocol === "wss:" ? "https:" : "http:";
    return `${protocol}//${u.host}`;
  } catch (e) {
    return "http://localhost:9690";
  }
}

function _location() {
  try {
    if (typeof self.location !== "undefined" && self.location) {
      return self.location.href;
    }
  } catch (e) { /* ignore */ }
  return "";
}

function _defaultName() {
  const loc = _location();
  return loc || "webgpu-page";
}
