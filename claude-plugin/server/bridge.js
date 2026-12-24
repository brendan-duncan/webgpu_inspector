// Live bridge: a localhost HTTP + WebSocket endpoint that instrumented pages
// connect to. The MCP server (mcp.js) calls into this to push capture
// requests to pages and to await the uploaded results.
//
//   page  --WS /page-->            bridge  <--stdio MCP--  Claude Code
//   page  --POST /capture/:id-->   bridge
//
// Only pages that explicitly call webgpuInspector.initializeServer() connect
// here; nothing connects during normal file-download inspector usage.

import http from "node:http";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { isCaptureBinary, decodeCaptureBinary } from "./capture-binary.js";

// Upper bound on a single capture upload. Texture-heavy frames (full-res render
// targets) can run to hundreds of MB, so this is generous. Override with the
// WEBGPU_INSPECTOR_MAX_UPLOAD_MB env var or the maxUploadBytes option.
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function _resolveMaxUpload(option) {
  if (typeof option === "number" && option > 0) {
    return option;
  }
  const envMb = Number(process.env.WEBGPU_INSPECTOR_MAX_UPLOAD_MB);
  if (Number.isFinite(envMb) && envMb > 0) {
    return Math.floor(envMb * 1024 * 1024);
  }
  return DEFAULT_MAX_UPLOAD_BYTES;
}

// Where the replay host and its files are served from.
export const REPLAY_PATH = "/__webgpu_inspector_replay/";
const HERE = dirname(fileURLToPath(import.meta.url));

export class Bridge {
  constructor(options) {
    options = options || {};
    this._port = options.port || 9690;
    this._host = options.host || "127.0.0.1";
    this._token = options.token || null;
    this._store = options.store;
    this._log = options.log || (() => {});
    this._maxUploadBytes = _resolveMaxUpload(options.maxUploadBytes);

    this._pages = new Map();   // pageId -> page record
    this._pending = new Map(); // requestId -> { resolve, reject, timer, pageId }
    this._pageWaiters = new Set(); // { name, resolve } awaiting a page by name
    this._pageCounter = 0;

    this._httpServer = null;
    this._wss = null;
    this._listening = false;
  }

  // Bind the HTTP/WS server. Resolves true on success, false only if even an
  // OS-assigned port can't be bound.
  //
  // Multiple Claude sessions each spawn their own bridge, and they all want the
  // default port. Rather than let the first one win and leave every other
  // session's live capture silently disabled, on EADDRINUSE we fall back to an
  // OS-assigned free port (listen(0)). The actual bound port is recorded in
  // `this._port` and read back by index.js so the injected pages connect here.
  start() {
    return this._tryListen([this._port, 0], 0);
  }

  _tryListen(candidates, idx) {
    return new Promise((resolve) => {
      const port = candidates[idx];
      const httpServer = http.createServer((req, res) => this._onHttp(req, res));
      const wss = new WebSocketServer({ server: httpServer, path: "/page" });
      wss.on("connection", (ws, req) => this._onConnection(ws, req));

      // The `ws` library attaches its own listener to the HTTP server's "error"
      // event and re-emits it on the WebSocketServer. Without a handler here,
      // an EADDRINUSE during listen() becomes an unhandled "error" event on the
      // WSS and crashes the whole process — defeating the non-fatal handling
      // below. Keep this handler so a busy port only disables live capture.
      wss.on("error", (err) => {
        this._log(`WebSocket server error: ${err.message}`);
      });

      const onError = (err) => {
        // Tear down this failed attempt before retrying so we don't leak it.
        try {
          wss.close();
        } catch (e) {
          /* ignore */
        }
        try {
          httpServer.close();
        } catch (e) {
          /* ignore */
        }
        if (err.code === "EADDRINUSE" && idx + 1 < candidates.length) {
          this._log(`port ${port} already in use — retrying on an OS-assigned port.`);
          resolve(this._tryListen(candidates, idx + 1));
          return;
        }
        if (err.code === "EADDRINUSE") {
          this._log(`port ${port} already in use — live capture disabled, ` +
            "file-based tools still work.");
        } else {
          this._log(`HTTP server error: ${err.message}`);
        }
        this._listening = false;
        resolve(false);
      };
      httpServer.on("error", onError);

      httpServer.listen(port, this._host, () => {
        // Bound. Stop retrying on later (transient) errors, record the actual
        // port (listen(0) → an OS-assigned one), and keep the server.
        httpServer.removeListener("error", onError);
        httpServer.on("error", (err) => {
          this._log(`HTTP server error: ${err.message}`);
        });
        this._httpServer = httpServer;
        this._wss = wss;
        this._port = httpServer.address().port;
        this._listening = true;
        this._log(`listening on http://${this._host}:${this._port} (WebSocket path /page)`);
        resolve(true);
      });
    });
  }

  // Release the port and tear down connections. Safe to call when the bridge
  // never started or already stopped. Without this, an unclean exit leaves the
  // process squatting on the port, which makes the *next* launch's bind fail.
  stop() {
    return new Promise((resolve) => {
      this._listening = false;
      for (const page of this._pages.values()) {
        try {
          page.ws.terminate();
        } catch (e) {
          /* ignore */
        }
      }
      this._pages.clear();
      if (this._wss) {
        try {
          this._wss.close();
        } catch (e) {
          /* ignore */
        }
        this._wss = null;
      }
      if (this._httpServer) {
        const server = this._httpServer;
        this._httpServer = null;
        try {
          server.close(() => resolve());
        } catch (e) {
          resolve();
        }
        // close() waits for idle; force-close lingering keep-alive sockets.
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        return;
      }
      resolve();
    });
  }

  isListening() {
    return this._listening;
  }

  // The actually-bound port (may differ from the requested one if it fell back
  // to an OS-assigned port). Valid after start() resolves.
  get port() {
    return this._port;
  }

  // The auth token pages and the replay host must present, if any.
  get token() {
    return this._token;
  }

  // --- WebSocket side: instrumented pages -----------------------------------

  _onConnection(ws, req) {
    if (this._token) {
      const url = new URL(req.url, "http://localhost");
      if (url.searchParams.get("token") !== this._token) {
        ws.close(4001, "invalid token");
        return;
      }
    }
    this._pageCounter++;
    const page = {
      pageId: `page-${this._pageCounter}`,
      ws,
      name: "",
      url: "",
      isWorker: false,
      hasRAF: true,
      connectedAt: new Date().toISOString()
    };
    this._pages.set(page.pageId, page);
    this._log(`page connected: ${page.pageId}`);

    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        return;
      }
      this._onPageMessage(page, msg);
    });

    ws.on("close", () => {
      this._pages.delete(page.pageId);
      this._log(`page disconnected: ${page.pageId}`);
      for (const [requestId, pending] of [...this._pending]) {
        if (pending.pageId === page.pageId) {
          this._rejectPending(requestId, new Error("Page disconnected before the capture completed."));
        }
      }
    });

    ws.on("error", () => { /* close handler drives cleanup */ });
  }

  _onPageMessage(page, msg) {
    switch (msg && msg.type) {
      case "hello":
        page.name = msg.name || page.name;
        page.url = msg.url || "";
        page.isWorker = !!msg.isWorker;
        page.hasRAF = msg.hasRequestAnimationFrame !== false;
        this._log(`page ${page.pageId} identified: ${page.name || page.url || "(unnamed)"}`);
        // Resolve any waiter keyed on this page's name (set by the CDP
        // controller so open_page / launch_browser can return a ready page).
        for (const waiter of [...this._pageWaiters]) {
          if (waiter.name && waiter.name === page.name) {
            this._pageWaiters.delete(waiter);
            waiter.resolve(this._pageInfo(page));
          }
        }
        break;
      case "captureStarted":
        this._log(`page ${page.pageId} started capture ${msg.requestId} (${msg.frames} frame(s))`);
        break;
      case "captureComplete":
        // The capture payload itself arrives over HTTP POST; informational only.
        break;
      case "captureError":
        this._rejectPending(msg.requestId, new Error(msg.message || "Capture failed on the page."));
        break;
      case "readResult":
        if (msg.error) {
          this._rejectPending(msg.requestId, new Error(msg.error));
        } else {
          this._resolvePending(msg.requestId, {
            bufferId: msg.bufferId,
            offset: msg.offset || 0,
            byteLength: msg.byteLength || 0,
            base64: msg.base64 || "",
            truncated: msg.truncated || null
          });
        }
        break;
      case "readTextureResult":
        if (msg.error) {
          this._rejectPending(msg.requestId, new Error(msg.error));
        } else {
          // Pass the whole texture-read payload through (format, region, layout, base64).
          this._resolvePending(msg.requestId, msg);
        }
        break;
      case "shaderEditResult":
      case "frameStatsResult":
      case "ablateResult":
        if (msg.error) {
          this._rejectPending(msg.requestId, new Error(msg.error));
        } else {
          this._resolvePending(msg.requestId, msg);
        }
        break;
      default:
        break;
    }
  }

  _pageInfo(p) {
    return {
      pageId: p.pageId,
      name: p.name,
      url: p.url,
      isWorker: p.isWorker,
      hasRequestAnimationFrame: p.hasRAF,
      connectedAt: p.connectedAt
    };
  }

  listPages() {
    return [...this._pages.values()].map((p) => this._pageInfo(p));
  }

  // Map a bridge pageId to the browser instanceId that instrumented it (the
  // page's `hello` name, which the CDP controller set to the instanceId). Lets
  // the MCP layer drive CDP-only features (screenshots) for a bridge page.
  // Returns null when the page can't be resolved; falls back to the sole page
  // when no id is given and exactly one page is connected.
  pageInstanceId(pageId) {
    if (pageId) {
      const p = this._pages.get(pageId);
      return p ? (p.name || null) : null;
    }
    if (this._pages.size === 1) {
      return [...this._pages.values()][0].name || null;
    }
    return null;
  }

  // Resolve once a page connects whose `hello` name matches, or with null on
  // timeout. Used to correlate a CDP-opened tab with its bridge connection.
  waitForPage(name, timeoutMs) {
    return new Promise((resolve) => {
      for (const p of this._pages.values()) {
        if (p.name === name) {
          resolve(this._pageInfo(p));
          return;
        }
      }
      const waiter = { name, resolve };
      this._pageWaiters.add(waiter);
      setTimeout(() => {
        if (this._pageWaiters.delete(waiter)) {
          resolve(null);
        }
      }, timeoutMs || 15000);
    });
  }

  // Ask a page to capture N frames. Resolves with the stored capture metadata
  // once the page uploads the result.
  requestCapture(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      if (!this._listening) {
        reject(new Error("Bridge is not listening, so live capture is unavailable."));
        return;
      }
      const pages = [...this._pages.values()];
      if (pages.length === 0) {
        reject(new Error("No instrumented pages connected. Load your page after calling " +
          "webgpuInspector.initializeServer()."));
        return;
      }
      let page;
      if (opts.pageId) {
        page = this._pages.get(opts.pageId);
        if (!page) {
          reject(new Error(`No connected page with id "${opts.pageId}".`));
          return;
        }
      } else if (pages.length === 1) {
        page = pages[0];
      } else {
        reject(new Error(`${pages.length} pages connected (${pages.map((p) => p.pageId).join(", ")}). ` +
          "Pass pageId to choose one."));
        return;
      }

      const requestId = randomUUID();
      const frames = Math.max(1, (opts.frames | 0) || 1);
      const timeoutMs = opts.timeoutMs || 45000;
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error(`Capture timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });

      const message = { type: "capture", requestId, frames };
      if (typeof opts.maxCaptureSize === "number") {
        message.maxCaptureSize = opts.maxCaptureSize;
      }
      if (typeof opts.maxBufferSize === "number") {
        message.maxBufferSize = opts.maxBufferSize;
      }
      if (typeof opts.maxTextureSize === "number") {
        message.maxTextureSize = opts.maxTextureSize;
      }
      if (opts.passLabel) {
        message.passLabel = opts.passLabel;
      }
      if (opts.passType) {
        message.passType = opts.passType;
      }
      if (opts.captureTimestamps) {
        message.captureTimestamps = true;
      }
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send capture request: ${e.message}`));
      }
    });
  }

  // Ask a page to read back a live GPU buffer's current contents. Resolves with
  // { bufferId, offset, byteLength, base64, truncated } once the page replies.
  requestRead(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      if (!this._listening) {
        reject(new Error("Bridge is not listening, so live buffer reads are unavailable."));
        return;
      }
      const pages = [...this._pages.values()];
      if (pages.length === 0) {
        reject(new Error("No instrumented pages connected."));
        return;
      }
      let page;
      if (opts.pageId) {
        page = this._pages.get(opts.pageId);
        if (!page) {
          reject(new Error(`No connected page with id "${opts.pageId}".`));
          return;
        }
      } else if (pages.length === 1) {
        page = pages[0];
      } else {
        reject(new Error(`${pages.length} pages connected (${pages.map((p) => p.pageId).join(", ")}). Pass pageId to choose one.`));
        return;
      }
      if (typeof opts.bufferId !== "number") {
        reject(new Error("bufferId is required."));
        return;
      }

      const requestId = randomUUID();
      const timeoutMs = opts.timeoutMs || 15000;
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error(`Buffer read timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });

      const message = { type: "readBuffer", requestId, bufferId: opts.bufferId };
      if (typeof opts.offset === "number") {
        message.offset = opts.offset;
      }
      if (typeof opts.size === "number") {
        message.size = opts.size;
      }
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send buffer read request: ${e.message}`));
      }
    });
  }

  // Read a live GPU texture region. Mirrors requestRead but for textures: resolves
  // with the page's full readTextureResult payload (format, region, bytesPerRow, base64).
  requestReadTexture(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      if (!this._listening) {
        reject(new Error("Bridge is not listening, so live texture reads are unavailable."));
        return;
      }
      const pages = [...this._pages.values()];
      if (pages.length === 0) {
        reject(new Error("No instrumented pages connected."));
        return;
      }
      let page;
      if (opts.pageId) {
        page = this._pages.get(opts.pageId);
        if (!page) {
          reject(new Error(`No connected page with id "${opts.pageId}".`));
          return;
        }
      } else if (pages.length === 1) {
        page = pages[0];
      } else {
        reject(new Error(`${pages.length} pages connected (${pages.map((p) => p.pageId).join(", ")}). Pass pageId to choose one.`));
        return;
      }
      if (typeof opts.textureId !== "number") {
        reject(new Error("textureId is required."));
        return;
      }

      const requestId = randomUUID();
      const timeoutMs = opts.timeoutMs || 15000;
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error(`Texture read timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });

      const message = { type: "readTexture", requestId, textureId: opts.textureId };
      for (const k of ["mipLevel", "layer", "x", "y", "width", "height"]) {
        if (typeof opts[k] === "number") {
          message[k] = opts[k];
        }
      }
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send texture read request: ${e.message}`));
      }
    });
  }

  // Ask a page to sample its live frame-health metrics over a window (ms) and
  // resolve with the aggregates (fps, dropped frames, CPU submit time, bound verdict).
  // Replace a live shader module's code on a page (restore: true reverts it).
  // Resolves { errors, pipelines } or { restored }.
  requestShaderEdit(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      let page;
      try {
        page = this._pickPage(opts.pageId);
      } catch (e) {
        reject(e);
        return;
      }
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error("The page did not answer the shader edit within 15s."));
      }, 15000);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });
      const message = opts.restore
        ? { type: "restoreShader", requestId, shaderId: opts.shaderId }
        : { type: "replaceShader", requestId, shaderId: opts.shaderId, code: opts.code };
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send the shader edit: ${e.message}`));
      }
    });
  }

  _pickPage(pageId) {
    if (!this._listening) {
      throw new Error("Bridge is not listening, so live pages are unavailable.");
    }
    const pages = [...this._pages.values()];
    if (pages.length === 0) {
      throw new Error("No instrumented pages connected.");
    }
    if (pageId) {
      const page = this._pages.get(pageId);
      if (!page) {
        throw new Error(`No connected page with id "${pageId}".`);
      }
      return page;
    }
    if (pages.length === 1) {
      return pages[0];
    }
    throw new Error(`${pages.length} pages connected (${pages.map((p) => p.pageId).join(", ")}). Pass pageId to choose one.`);
  }

  // Ask a page to measure what its render passes cost by ablating them live
  // (see src/utils/pass_ablation.js). Resolves with the page's result. The run
  // takes about 2 x (frames + settle) frames per mode per pass, so the timeout
  // is sized from the request and assumes a page as slow as 10 fps.
  requestAblatePasses(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      let page;
      try {
        page = this._pickPage(opts.pageId);
      } catch (e) {
        reject(e);
        return;
      }
      const frames = Math.min(Math.max((opts.frames | 0) || 60, 4), 600);
      const warmupFrames = Math.min(Math.max(opts.warmupFrames === undefined ? 20 : (opts.warmupFrames | 0), 0), 600);
      const modes = Array.isArray(opts.modes) && opts.modes.length ? opts.modes : ["scissor", "skip-draws"];
      const passes = opts.pass ? 1 : Math.min(Math.max((opts.maxPasses | 0) || 12, 1), 64);
      const totalFrames = warmupFrames + passes * modes.length * 2 * Math.ceil(frames * 1.5);
      const timeoutMs = Math.min(30 * 60 * 1000, 30000 + totalFrames * 100);
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error(`The pass ablation timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });
      const message = {
        type: "ablatePasses",
        requestId,
        pass: opts.pass,
        modes,
        frames,
        warmupFrames,
        blockFrames: opts.blockFrames,
        maxPasses: opts.maxPasses
      };
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send the pass ablation request: ${e.message}`));
      }
    });
  }

  requestFrameStats(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      if (!this._listening) {
        reject(new Error("Bridge is not listening, so live frame stats are unavailable."));
        return;
      }
      const pages = [...this._pages.values()];
      if (pages.length === 0) {
        reject(new Error("No instrumented pages connected."));
        return;
      }
      let page;
      if (opts.pageId) {
        page = this._pages.get(opts.pageId);
        if (!page) {
          reject(new Error(`No connected page with id "${opts.pageId}".`));
          return;
        }
      } else if (pages.length === 1) {
        page = pages[0];
      } else {
        reject(new Error(`${pages.length} pages connected (${pages.map((p) => p.pageId).join(", ")}). Pass pageId to choose one.`));
        return;
      }

      const durationMs = Math.min(Math.max((opts.durationMs | 0) || 1000, 100), 10000);
      const requestId = randomUUID();
      // Give the page the sampling window plus slack to reply.
      const timer = setTimeout(() => {
        this._rejectPending(requestId, new Error(`Frame stats timed out after ${durationMs + 5000}ms.`));
      }, durationMs + 5000);
      this._pending.set(requestId, { resolve, reject, timer, pageId: page.pageId });

      const message = { type: "frameStats", requestId, durationMs };
      try {
        page.ws.send(JSON.stringify(message));
      } catch (e) {
        this._rejectPending(requestId, new Error(`Failed to send frame stats request: ${e.message}`));
      }
    });
  }

  _rejectPending(requestId, err) {
    const pending = this._pending.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this._pending.delete(requestId);
    pending.reject(err);
  }

  _resolvePending(requestId, value) {
    const pending = this._pending.get(requestId);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timer);
    this._pending.delete(requestId);
    pending.resolve(value);
    return true;
  }

  // --- HTTP side: capture uploads + health ----------------------------------

  _onHttp(req, res) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch (e) {
      res.writeHead(400, cors);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pages: this._pages.size }));
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/capture/")) {
      this._handleUpload(req, res, url, cors);
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith(REPLAY_PATH)) {
      this._handleReplay(req, res, url, cors);
      return;
    }
    res.writeHead(404, cors);
    res.end();
  }

  // The replay host: a page the plugin opens in the controlled browser to run
  // the GPU replays of the capture analyses (see mcp.js runReplay), the
  // analysis bundle it imports, and the captures it analyzes.
  _handleReplay(req, res, url, cors) {
    const rest = url.pathname.slice(REPLAY_PATH.length);
    if (rest === "host.html" || rest === "inspector_analysis.js") {
      const file = rest === "host.html" ? join(HERE, "replay", "host.html") : join(HERE, "lib", "inspector_analysis.js");
      const type = rest === "host.html" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8";
      res.writeHead(200, { ...cors, "Content-Type": type, "Cache-Control": "no-store" });
      createReadStream(file).on("error", () => res.end()).pipe(res);
      return;
    }
    if (rest.startsWith("capture/")) {
      if (this._token && url.searchParams.get("token") !== this._token) {
        res.writeHead(401, cors);
        res.end();
        return;
      }
      const parts = this._store && this._store.encodeBinary(decodeURIComponent(rest.slice("capture/".length)));
      if (!parts) {
        res.writeHead(404, cors);
        res.end();
        return;
      }
      res.writeHead(200, { ...cors, "Content-Type": "application/octet-stream", "Content-Length": parts.byteLength });
      const write = (i) => {
        for (; i < parts.parts.length; ++i) {
          if (!res.write(parts.parts[i])) {
            res.once("drain", () => write(i + 1));
            return;
          }
        }
        res.end();
      };
      write(0);
      return;
    }
    res.writeHead(404, cors);
    res.end();
  }

  _handleUpload(req, res, url, cors) {
    if (this._token && url.searchParams.get("token") !== this._token) {
      res.writeHead(401, cors);
      res.end();
      return;
    }
    const requestId = decodeURIComponent(url.pathname.slice("/capture/".length));

    // The body is normally a WGPUCAP binary capture (ASCII header + metadata
    // JSON + raw payload bytes; see capture-binary.js) — sniffed by magic once
    // the first 8 bytes have arrived and buffered whole, then decoded with
    // zero-copy payload views. Legacy pages still upload NDJSON (metadata line
    // + one base64 payload line each) or a single compact JSON object (schema
    // 1.0); those are stream-parsed line by line so the base64 never
    // concatenates into one giant string.
    let mode = null; // null (undecided) | "binary" | "ndjson"
    let chunks = []; // buffered body (binary mode / pre-sniff)
    let sniffed = 0;
    let leftover = Buffer.alloc(0);
    let size = 0;
    let aborted = false;
    let parseError = null;
    let metadata = null;
    const payloads = new Map(); // payloadId -> { typedArray, base64 } | { bytes }

    const handleLine = (buf) => {
      // Skip blank lines (e.g. trailing newline).
      if (buf.length === 0) {
        return;
      }
      let obj;
      try {
        obj = JSON.parse(buf.toString("utf8"));
      } catch (e) {
        parseError = parseError || e;
        return;
      }
      if (metadata === null) {
        metadata = obj;
      } else if (obj && typeof obj.__payloadId === "number") {
        payloads.set(obj.__payloadId, { typedArray: obj.__typedArray, base64: obj.base64 });
      }
      // Any other line shape is ignored defensively.
    };

    const feedNdjson = (data) => {
      if (leftover.length) {
        data = Buffer.concat([leftover, data]);
      }
      let start = 0;
      let nl;
      while ((nl = data.indexOf(0x0a, start)) !== -1) {
        handleLine(data.subarray(start, nl));
        start = nl + 1;
      }
      leftover = data.subarray(start);
    };

    req.on("data", (chunk) => {
      if (aborted) {
        return;
      }
      size += chunk.length;
      if (size > this._maxUploadBytes) {
        aborted = true;
        res.writeHead(413, cors);
        res.end();
        req.destroy();
        this._rejectPending(requestId, new Error("Uploaded capture exceeded the size limit."));
        return;
      }
      if (mode === "ndjson") {
        feedNdjson(chunk);
        return;
      }
      chunks.push(chunk);
      sniffed += chunk.length;
      if (mode === null && sniffed >= 8) {
        const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        if (isCaptureBinary(head)) {
          mode = "binary";
          chunks = [head];
        } else {
          mode = "ndjson";
          chunks = [];
          feedNdjson(head);
        }
      }
    });

    req.on("end", async () => {
      if (aborted) {
        return;
      }
      if (mode === "binary") {
        try {
          const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          const decoded = decodeCaptureBinary(body);
          metadata = decoded.metadata;
          for (const [id, bytes] of decoded.payloads) {
            payloads.set(id, { bytes });
          }
        } catch (e) {
          parseError = e;
        }
      } else {
        if (mode === null && chunks.length) {
          // Body shorter than the sniff window — treat it as (ND)JSON.
          feedNdjson(Buffer.concat(chunks));
        }
        handleLine(leftover);
      }
      if (metadata === null || parseError) {
        res.writeHead(400, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid capture stream" }));
        this._rejectPending(requestId, new Error(
          parseError ? `Uploaded capture had an invalid line: ${parseError.message}`
            : "Uploaded capture was empty."));
        return;
      }
      const pending = this._pending.get(requestId);
      const page = pending ? this._pages.get(pending.pageId) : null;
      try {
        const meta = await this._store.addLive({ metadata, payloads }, { pageName: page ? page.name : "" });
        res.writeHead(200, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, captureId: meta.id }));
        this._resolvePending(requestId, meta);
      } catch (e) {
        res.writeHead(500, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
        this._rejectPending(requestId, e);
      }
    });

    req.on("error", () => {
      this._rejectPending(requestId, new Error("Capture upload connection error."));
    });
  }
}
