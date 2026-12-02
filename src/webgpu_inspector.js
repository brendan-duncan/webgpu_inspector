import { encodeBase64, encodeRelayedPayload } from "./utils/base64.js";
import { GPUObjectTypes, GPUObjectWrapper } from "./utils/gpu_object_wrapper.js";
import { TextureFormatInfo } from "./utils/texture_format_info.js";
import { TextureUtils } from "./utils/texture_utils.js";
import { Actions, PanelActions } from "./utils/actions.js";
import { RollingAverage } from "./utils/rolling_average.js";
import { runPassAblation, summarizeSamples } from "./utils/pass_ablation.js";
import { alignTo } from "./utils/align.js";
import { LocalCaptureStore } from "./utils/local_capture.js";
import { encodeCaptureBinaryParts } from "./utils/capture_binary.js";
import { BridgeClient } from "./utils/bridge_client.js";
import { ContextIdStride, contextOfId, allocateContextIndex, resolveWorkerScriptUrl, buildWorkerWrapperSource, cspBlocksBlobWorkers } from "./utils/worker_context.js";
import { duplicateArray, duplicateObject, stringifyDescriptor } from "./utils/descriptor_json.js";

export let webgpuInspector = null;

// HUD separators, built at run time: the bundler would turn escapes back into
// literal characters, and this script is loaded into pages that may not declare
// UTF-8, where literal non-ASCII text would be garbled.
const SEP = ` ${String.fromCharCode(0xb7)} `;
const DASH = String.fromCharCode(0x2013);

// GPUTextureUsage.TRANSIENT_ATTACHMENT (not all browsers support it yet).
const TEXTURE_USAGE_TRANSIENT_ATTACHMENT = 0x20;

// This code will be executed to initialize the WebGPU Inspector from
// webgpu_inspector_loader.js.
(() => {
  // Make a local copy of some global variables for simplified access.
  const _self = self;
  const _window = self.window;
  const _document = self.document;
  const _sessionStorage = self.sessionStorage;
  const _postMessage = self.postMessage;
  const _dispatchEvent = self.dispatchEvent;

  // Identity of this context when the Worker proxy (bottom of this file) injected the
  // inspector into a Web Worker: { index, name, url, srcUrl }. Null on pages and in
  // manually-injected workers. `index` is this context's unique context index (0 for the
  // page); object ids are offset by it so they are unique across the page and all of its
  // workers (see utils/worker_context.js).
  const _workerInfo = (_self.__webgpuInspectorWorkerInfo && typeof _self.__webgpuInspectorWorkerInfo === "object")
    ? _self.__webgpuInspectorWorkerInfo : null;
  const _contextIndex = _workerInfo ? (Number(_workerInfo.index) || 0) : 0;
  const _contextIdBase = _contextIndex * ContextIdStride;

  // Whether the browser extension is present to receive messages. Its loader installs
  // __webgpu_src before running this script (and the Worker proxy propagates it into
  // injected workers). Manual <script> injection and the Claude Code plugin's CDP
  // injection never set it: there, messages only feed the local capture store, and
  // the heavy binary payload chunks can skip base64 encoding and dispatch entirely.
  const _hasExtension = typeof _self.__webgpu_src === "function";

  const webgpuInspectorCaptureFrameKey = "WEBGPU_INSPECTOR_CAPTURE_FRAME";

  // How much data should we send to the panel via message as a chunk. Each chunk becomes its
  // own page→content-script→background→panel message (base64-encoded, so ~1.33x on the wire),
  // and every hop re-serializes it, so fewer/larger chunks means far less per-message overhead
  // for big buffer/texture captures. 16MB binary → ~21MB base64, which stays under MessagePort's
  // ~32MB transparent-split threshold and Chrome's 64MB per-message port cap.
  const maxDataChunkSize = (16 * 1024 * 1024); // 16MB
  const maxBufferCaptureSize = 64 * 1024; // 64KB — light by default; raise via capture options.

  // High-frequency, panel-only notification messages that carry no binary payload. During capture
  // (or heavy object churn) hundreds or thousands of these fire, each otherwise paying a full
  // CustomEvent clone + two JSON serializations + two IPC hops. They are coalesced into a single
  // batched message (see _postMessage / _flushPendingMessages) that MessagePort unwraps on receive.
  // Only page→panel notifications the panel consumes purely as state updates belong here — capture/
  // buffer/texture payloads must stay unbatched. DeltaTime is sent every frame; batching it lets it
  // ride along with that frame's object notifications instead of forcing them out as a separate
  // message. A page consuming a worker's DeltaTime (eventCallback) unwraps the batch itself.
  const _batchableActions = new Set([
    Actions.AddObject,
    Actions.DeleteObject,
    Actions.DeleteObjects,
    Actions.ObjectSetLabel,
    Actions.ResolveAsyncObject,
    Actions.DeltaTime
  ]);
  // Default cap on captured texture pixel data, per texture (bytes). Full-res
  // render targets are large, so the programmatic/bridge capture path skips
  // textures above this by default to stay light; raise or set -1 to disable.
  const maxTextureCaptureSize = 16 * 1024 * 1024; // 16MB
  const maxColorAttachments = 10;
  // Slot of the depth-stencil attachment in a render pass's passId range
  // (renderPassIndex * maxColorAttachments + slot); color attachments use their index.
  // Must match DEPTH_ATTACHMENT_SLOT in src/devtools/capture_panel.js.
  const depthAttachmentSlot = maxColorAttachments - 1;
  const captureFrameCount = 1;

  // Resolved once: the type checks below run for every argument of every captured command.
  const _SharedArrayBuffer = typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : null;

  // Build a scoped-capture filter from capture options. Returns null when no
  // scoping is requested (capture everything). `passLabel` may be a string
  // (treated as a RegExp source) or a RegExp; `passType` is "render"/"compute".
  function _buildCaptureScope(options) {
    if (!options || (!options.passLabel && !options.passType)) {
      return null;
    }
    let passLabelRegex = null;
    if (options.passLabel) {
      try {
        passLabelRegex = options.passLabel instanceof RegExp
          ? options.passLabel
          : new RegExp(options.passLabel);
      } catch (e) {
        passLabelRegex = null;
      }
    }
    const passType = (options.passType === "render" || options.passType === "compute")
      ? options.passType
      : null;
    if (!passLabelRegex && !passType) {
      return null;
    }
    return { passLabelRegex, passType };
  }

  class WebGPUInspector {
    constructor() {
      this._captureFrameCommands = []; // Commands for the current frame that have been captured
      this._frameCaptureCommands = []; // Commands for all captured frames.
      this._commandId = 0;
      // Counter behind the `@<id> <Type> <bytes>` placeholders that stand in for large
      // array arguments in captured commands (see _addCommandData). Only the ids are
      // emitted; the arrays themselves are not retained.
      this._commandDataCount = 0;
      this._frameRenderPassCount = 0; // Count of render passes in the current frame
      this._captureTexturedBuffers = [];
      this._currentFrame = null;
      this._frameIndex = 0; // The current frame index based on requestAnimationFrame
      this._gpuFrameIndex = 0; // The frame index based on frames that have GPU work submitted
      this._frameSubmitCount = 0; // queue.submit calls inside the current rAF callback
      // rAF timestamps: the latest distinct one seen and the one before it. Every callback
      // in a display frame shares a timestamp, and the page's rAF fires every vsync whether
      // or not it renders, so consecutive distinct timestamps are consecutive vsyncs (unless
      // the main thread was blocked, which is exactly what dropped-frame detection looks for).
      this._rafTimestamp = 0;
      this._previousRafTimestamp = 0;
      this._rafFrameRendered = false; // a callback in the current display frame submitted
      this._initialized = true;
      this._objectID = 1 + _contextIdBase; // see _contextIdBase
      // Last time requestAnimationFrame was requested or a rAF callback submitted GPU work
      // (starting with a grace period from load); see _noteSubmit.
      this._rafActivityTime = performance.now();
      this._inRafFrame = false;
      this._syntheticFrameScheduled = false;
      this._syntheticFrameTime = 0;
      this._lastFrameTime = 0;
      // Per-frame sampling of the frame interval and GPU latency, null except
      // while something asked for it (see _startFrameSampling).
      this._frameSampler = null;
      this._captureFrameRequest = false;
      this._errorChecking = 1;
      // See the bindGroupErrorScopes accessor. Off by default.
      this._bindGroupErrorScopes = false;
      this._trackedObjects = new Map();
      this._bindGroupCount = 0;
      this._captureTextureRequest = new Map();
      this._toDestroy = []; // Defer deleting temp objects until after finish
      this._objectReplacementMap = new Map(); // Map objects to their replacements <id:string, {id:string, object:WeakRef, replacement:Object}>
      this._captureBuffersCount = 0;
      // Per-capture buffer payload cap (bytes). Set in beginFrameCapture; -1 = uncapped.
      this._captureMaxBufferSize = maxBufferCaptureSize;
      // Per-capture texture pixel-data cap (bytes). -1 = uncapped (the default for
      // devtools-panel captures; the programmatic/bridge path caps by default).
      this._captureMaxTextureSize = -1;
      // Optional scoped-capture filter ({ passLabelRegex, passType }); null = capture everything.
      this._captureScope = null;
      this._captureTempBuffers = [];
      // Id for each buffer-capture pool sent to the panel (CaptureBufferPool), so the
      // receiver can reassemble a multi-chunk pool.
      this._bufferPoolSerial = 0;
      // Texture readbacks already queued this submit, keyed `${id}|${passId}|${mipLevel}`.
      this._captureTextureKeys = new Set();
      // Per-capture write tracking for textures: texture -> { written, cleanMips }.
      // `written`: written earlier in the captured frame. `cleanMips`: mip levels
      // already read back since the texture's last write, so a later readback of
      // the same contents (a render target sampled by a later pass) is skipped.
      this._captureTextureWrites = new Map();
      // When true (devtools-panel captures, by default), sampled textures that the
      // frame can't have written are not read back during the capture; the panel
      // loads them on demand with RequestTexture. Their ids are listed in
      // CaptureFrameResults.deferredTextures.
      this._captureLazySampledTextures = false;
      this._captureDeferredTextures = new Set();
      this._mappedTextureBufferCount = 0;
      this._mappedBufferCount = 0;
      this._captureData = null;
      this._frameRate = new RollingAverage(60);
      // Frame times reported by worker contexts, per source; see _updateFrameRate.
      this._workerFrameRates = new Map();
      // Skipped-frame detection. The display refresh interval is estimated as a low
      // percentile of a sliding window of recent frame deltas (robust to VRR / outlier
      // frames), recomputed every _refreshRecalcInterval frames.
      this._refreshPeriod = 0;      // est. refresh interval (ms); 0 until warmed up
      // Frame pause (see _setFramePause): while paused, requestAnimationFrame
      // callbacks are held rather than run; stepping releases one frame.
      this._framePaused = false;
      this._framePauseSteps = 0;
      this._framePauseHeld = new Map();   // id -> callback
      this._framePauseNextId = 1e9;       // ids for held requests, clear of native ids
      this._framePauseTick = -1;          // the native timestamp of the tick being run
      this._framePauseTickRuns = false;   // whether that tick's callbacks run
      this._framePauseOffset = 0;         // native - virtual timestamp
      this._framePauseLastVirtual = null;
      this._framePauseResync = false;
      this._skippedFrameTotal = 0;  // cumulative dropped frames since load
      this._frameDeltaWindow = new Float32Array(150);
      this._frameDeltaWindowLen = 0;
      this._frameDeltaWindowPos = 0;
      this._refreshRecalcCountdown = 0;
      this._refreshRecalcInterval = 15;
      // CPU/GPU bound: main-thread submit time is measured across the app's rAF callback.
      this._frameCpuStart = 0;      // performance.now() at top of the callback
      this._lastCpuTime = 0;        // submit time of the previous frame (ms)
      this._captureTimestamps = false;
      this._timestampQuerySupported = false;
      this._timestampQuerySet = null;
      // Tightly packed [start, end] u64 pairs, one per timed pass, at _timestampIndex * 8.
      this._timestampBuffer = null;
      // 256-byte-aligned resolve target; each pass resolves here, then copies into _timestampBuffer.
      this._timestampScratch = null;
      this._timestampDevice = null;
      this._timestampIndex = 0;
      // Timed passes whose command buffer hasn't been submitted yet. Slots are only
      // reused once this drops to 0, so an unsubmitted encoder's slots stay its own.
      this._timestampOutstanding = 0;
      this._maxTimestamps = 2000;
      // Bumped whenever _commandId restarts, so a readback can name the capture its
      // command ids belong to.
      this._captureSerial = 0;
      this._captureFrameCount = 0;
      this._pendingMapCount = 0; // Number of pending async map requests
      this._hasPendingDeviceDestroy = false;
      // Baseline for GPUObjectWrapper.recordStacktraces; see the accessor below.
      // Set from the loader's global once the wrapper exists.
      this._recordObjectStacktraces = false;

      // Coalescing buffer for high-frequency notification messages (see _batchableActions).
      // Filled by _postMessage and drained by _flushPendingMessages on the next microtask, or
      // eagerly whenever a non-batchable message is posted (to preserve global send order).
      this._pendingMessages = [];
      this._messageFlushScheduled = false;

      // Whether a DevTools panel is listening (reported by the extension's background
      // through the content script, see PanelActions.PanelConnection). Assumed true
      // until told otherwise, so nothing is lost before the first report and paths
      // with no extension (manual injection, the plugin's CDP injection) are
      // unaffected. While false, and with no local capture or bridge to feed, messages
      // are not built at all: the background would only drop them.
      this._panelConnected = true;
      // Bumped each time a panel (re)connects. A new panel starts with an empty object
      // list, so per-context caches of what was already reported (the canvas texture's
      // descriptor, see _recordCommand) compare against it and report again.
      this._panelEpoch = 0;

      // Local-capture mode (manual injection): when `initialize()` is called,
      // the same messages that would have gone to the devtools panel are also
      // routed into a `LocalCaptureStore` so `saveCaptureData()` can write
      // them out as the same JSON format the panel's Save Capture produces.
      this._localCapture = null;
      // True between beginFrameCapture()/endFrameCapture() — drives the same
      // `_captureFrameRequest` plumbing the devtools-initiated path uses.
      this._localCaptureActive = false;
      // Set only when `initializeServer()` is called: the opt-in live bridge
      // client. Regular `initialize()` users leave this null, so no socket is
      // ever opened for the normal file-download capture workflow.
      this._bridgeClient = null;

      // Iframe origin tagging is invariant for the lifetime of the page. Compute once
      // so _postMessage doesn't redo the parent-access try/catch on every chunk.
      this._iframeOrigin = null;
      if (_window && _window.parent && _window.parent !== _window) {
        try {
          // Touching parent.location throws for cross-origin frames.
          if (_window.parent.location) {
            this._iframeOrigin = _window.location.origin;
          }
        } catch (e) {
          this._iframeOrigin = "cross-origin";
        }
      }

      // If there is no WebGPU support, then there's nothing to inspect.
      if (!navigator.gpu) {
        return;
      }

      const self = this;

      this._statusElementsCreated = false;
      // The status overlay is written at most once per frame, and only when its text
      // changed. _updateStatusMessage / _updateFrameStatus are called from many hot spots
      // (every captured setBindGroup / setVertexBuffer, every readback completion), so they
      // only mark the overlay dirty and schedule a flush; _flushStatusOverlay does the DOM work.
      this._statusDirty = false;
      this._statusFlushScheduled = false;
      this._lastFrameStatusText = "";
      this._lastStatusText = "";
      this._lastStatusTitle = "";

      if (_document) {
        this.scheduleStatusElements();

        // If there is a document but no body yet, wait for the DOMContentLoaded event.
        _document.addEventListener("DOMContentLoaded", () => {
          const iframes = _document.getElementsByTagName("iframe");
          if (iframes.length > 0) {
            for (const iframe of iframes) {
              iframe.addEventListener("load", () => {
                try {
                  if (iframe.contentWindow) {
                    iframe.contentWindow.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
                      __webgpuInspector: true,
                      action: "webgpu_inspector_start_inspection" } }));
                  }
                } catch (e) {
                  // Cross-origin iframe access denied - this is expected. The
                  // extension injects into all frames independently, so the
                  // iframe still gets inspected via its own content-script port;
                  // this direct-DOM propagation is only a same-origin fast path.
                  console.debug("[WebGPU Inspector] Cannot access cross-origin iframe:", e.message);
                }
              });
            }
          }

          const canvases = _document.getElementsByTagName("canvas");
          for (const canvas of canvases) {
            self._wrapCanvas(canvas);
          }
        });

        // Set up MutationObserver to catch dynamically added iframes that might be missed
        if (_document && typeof MutationObserver !== 'undefined') {
          const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              for (const node of mutation.addedNodes) {
                if (node.nodeName === 'IFRAME') {
                  node.addEventListener("load", () => {
                    try {
                      if (node.contentWindow) {
                        node.contentWindow.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
                          __webgpuInspector: true,
                          action: "webgpu_inspector_start_inspection" } }));
                      }
                    } catch (e) {
                      // Cross-origin iframe access denied - this is expected
                      // (see note above; per-frame injection still covers it).
                      console.debug("[WebGPU Inspector] Cannot access cross-origin iframe:", e.message);
                    }
                  });
                } else if (node.getElementsByTagName) {
                  const nestedIframes = node.getElementsByTagName('iframe');
                  for (const iframe of nestedIframes) {
                    iframe.addEventListener("load", () => {
                      try {
                        if (iframe.contentWindow) {
                          iframe.contentWindow.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
                            __webgpuInspector: true,
                            action: "webgpu_inspector_start_inspection" } }));
                        }
                      } catch (e) {
                        // Cross-origin iframe access denied - this is expected
                        // (see note above; per-frame injection still covers it).
                        console.debug("[WebGPU Inspector] Cannot access cross-origin iframe:", e.message);
                      }
                    });
                  }
                }
              }
            }
          });

          // When the inspector is injected very early (e.g. a CDP preload
          // script, before the document body/element exist), there is nothing
          // to observe yet — defer until the DOM is ready.
          const observeTarget = _document.body || _document.documentElement;
          if (observeTarget) {
            observer.observe(observeTarget, { childList: true, subtree: true });
          } else {
            _document.addEventListener("DOMContentLoaded", () => {
              const target = _document.body || _document.documentElement;
              if (target) {
                observer.observe(target, { childList: true, subtree: true });
              }
            }, { once: true });
          }
        }
      }

      this._gpuWrapper = new GPUObjectWrapper(this);
      this._wrapLabelAccessors();
      // Recording where each GPU object was created costs a stacktrace capture
      // per creation (~16us, see stacktrace.js), so it is opt-in via the panel's
      // "Object Stacktraces" setting, forwarded here by the loader. It only
      // affects creation methods; a frame capture that asks for per-command
      // stacktraces raises the wrapper's separate recordCommandStacktraces flag
      // for the captured frames.
      this._recordObjectStacktraces = !!_self.__webgpuInspectorRecordStacktraces;
      this._gpuWrapper.recordObjectStacktraces = this._recordObjectStacktraces;
      this._gpuWrapper.onPromise.addListener(this._onAsyncPromise, this);
      this._gpuWrapper.onPromiseResolve.addListener(this._onAsyncResolve, this);
      this._gpuWrapper.onPromiseReject.addListener(this._onAsyncReject, this);
      // The wrapper's command fast path keys off this; see the _captureFrameRequest setter.
      this._gpuWrapper.captureActive = this._captureFrameRequest;
      // Direct callbacks, not Signal listeners: these run on every WebGPU call.
      this._gpuWrapper.onPreCall = this._preMethodCall.bind(this);
      this._gpuWrapper.onPostCall = this._postMethodCall.bind(this);

      this._garbageCollectectedObjects = [];

      // Track garbage collected WebGPU objects. The held value is the object's id, or
      // `{ id, ctor }` for the few classes the callback needs to know the class of
      // (see _wrapObject). Explicitly destroyed objects are unregistered, so this
      // only fires for objects that went away without destroy().
      this._garbageCollectionRegistry = new FinalizationRegistry((held) => {
        const id = typeof held === "number" ? held : held.id;
        if (id > 0) {
          // It's too slow to send a message for every object that gets garbage collected,
          // so we'll batch them up and send them every so often.
          self._garbageCollectectedObjects.push(id);
          const objectClass = typeof held === "number" ? null : held.ctor;

          if (objectClass) {
            if (objectClass === GPUBindGroup) {
              self._bindGroupCount--;
            }
            // If we're here, the object was garbage collected but not explicitly destroyed.
            // Some GPU objects need to be explicitly destroyed, otherwise it's a memory
            // leak. Notify the user of this.
            if (objectClass === GPUBuffer || objectClass === GPUTexture || objectClass === GPUDevice) {
              self._memoryLeakWarning(id, objectClass);
            }

            if (objectClass === GPUDevice) {
              if (self._captureFrameCommands.length) {
                self._sendCapturedCommands();
              }
            }
          }

          if (self._garbageCollectectedObjects.length > 100) {
            // Hand the array off rather than clearing it: DeleteObjects is batched by _postMessage and
            // not serialized until a later microtask, so truncating the array the message points at
            // would deliver an empty idList.
            const idList = self._garbageCollectectedObjects;
            self._garbageCollectectedObjects = [];
            self._postMessage({ "action": Actions.DeleteObjects, "idList": idList });
          }
        }

        if (id > 0) {
          self._trackedObjects.delete(id);
          self._captureTextureRequest.delete(id);
          self._objectReplacementMap.delete(id);
        }
      });

      // Clean out the garbage collected objects periodically.
      // We want to reduce the number of messages sent to the devtools panel, so we gather
      //  garbage collected objects and send them in a batch.
      const garbageCollectionInterval = 200;
      setInterval(() => {
        if (self._garbageCollectectedObjects.length > 0) {
          // Hand the array off rather than clearing it; see the batching note above.
          const idList = self._garbageCollectectedObjects;
          self._garbageCollectectedObjects = [];
          self._postMessage({ "action": Actions.DeleteObjects, "idList": idList });
        }
      }, garbageCollectionInterval);

      // Wrap the canvas elements so we can capture when their context is created.
      if (_document) {
        const canvases = _document.getElementsByTagName("canvas");
        for (const canvas of canvases) {
          this._wrapCanvas(canvas);
        }

        // Capture any dynamically created canvases.
        const __createElement = _document.createElement;
        _document.createElement = function (type) {
          const element = __createElement.call(_document, type);
          if (type === "canvas") {
            self._wrapCanvas(element);
          } else if (type === "iframe") {
            element.addEventListener("load", () => {
              try {
                if (element.contentWindow) {
                  element.contentWindow.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: {
                    __webgpuInspector: true,
                    action: "webgpu_inspector_start_inspection" } }));
                }
              } catch (e) {
                // Cross-origin iframe access denied - this is expected
                // (see note above; per-frame injection still covers it).
                console.debug("[WebGPU Inspector] Cannot access cross-origin iframe:", e.message);
              }
            });
          }
          return element;
        };
      }

      // Wrap requestAnimationFrame so it can keep track of framerates and frame captures.
      // This requires that the page uses requestAnimationFrame to drive the rendering loop.
      // Not every context has it (e.g. workers in some browsers); frames are then
      // inferred from queue.submit instead (see _noteSubmit).
      const __requestAnimationFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
      // Kept for the inspector's own scheduling (status overlay flush) so it doesn't go
      // through the wrapper below and get counted as a page frame. Bound to the global:
      // calling a native function as a method of another object is an "Illegal invocation".
      this._nativeRequestAnimationFrame = __requestAnimationFrame
        ? __requestAnimationFrame.bind(_self)
        : (cb) => setTimeout(() => cb(performance.now()), 16);
      this._currentFrameTime = 0.0;

      const __cancelAnimationFrame = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null;

      // Runs one page rAF callback. While the loop is paused, a callback whose
      // tick isn't a stepped frame is held instead (see _setFramePause).
      const runFrameCallback = function (cb, nativeTimestamp) {
        const timestamp = self._framePauseTimestamp(nativeTimestamp);
        if (timestamp === null) {
          const id = self._framePauseNextId++;
          self._framePauseHeld.set(id, cb);
          return undefined;
        }
        self._frameStart(timestamp);
        const result = cb(timestamp);
        if (result instanceof Promise) {
          Promise.all([result]).then(() => {
            self._frameEnd(timestamp);
          });
        } else {
          self._frameEnd(timestamp);
        }
        return result;
      };
      this._runFrameCallback = runFrameCallback;

      if (__requestAnimationFrame) {
        requestAnimationFrame = function (cb) {
          self._rafActivityTime = performance.now();
          if (self._framePaused && self._framePauseSteps <= 0) {
            // Paused: hold the request until a step or resume releases it.
            const id = self._framePauseNextId++;
            self._framePauseHeld.set(id, cb);
            return id;
          }
          return __requestAnimationFrame((timestamp) => runFrameCallback(cb, timestamp));
        };
      }

      if (__cancelAnimationFrame) {
        // A request held by a pause must still be cancelable.
        cancelAnimationFrame = function (id) {
          if (self._framePauseHeld.delete(id)) {
            return;
          }
          return __cancelAnimationFrame(id);
        };
      }

      // Listen for messages from the content-script.
      function eventCallback(event) {
        let message = event.detail || event.data;
        if (message?.__WebGPUInspector) {
          message = message.__WebGPUInspector;
        }

        // Ignore messages that aren't for us.
        if (typeof message !== "object" || !message.__webgpuInspector) {
          return;
        }

        if (message.action === Actions.DeltaTime) {
          // Update framerate display. This message comes from worker threads.
          if (message.__webgpuInspectorWorker) {
            self._updateFrameRate(message.deltaTime, message.skipped, message);
          }
        } else if (message.action === Actions.MessageBatch) {
          // DeltaTime is batched with the other notifications (see _batchableActions),
          // so a worker's frame times can arrive inside a batch.
          if (message.__webgpuInspectorWorker) {
            const batch = message.__webgpuInspectorBatch;
            if (Array.isArray(batch)) {
              for (const sub of batch) {
                if (sub?.action === Actions.DeltaTime) {
                  self._updateFrameRate(sub.deltaTime, sub.skipped, message);
                }
              }
            }
          }
        } else if (message.action === PanelActions.PanelConnection) {
          // The background reports whether a DevTools panel is listening for this tab.
          // The panel connects and disconnects with DevTools itself (the inspector is
          // started from the panel, so it is normally connected from the first frame).
          self._setPanelConnected(!!message.connected);
        } else if (message.action === PanelActions.RequestTexture) {
          // The devtools panel is requesting the data for a texture.
          const textureId = message.id;
          const mipLevel = message.mipLevel ?? 0;
          self._requestTexture(textureId, mipLevel);
        } else if (message.action === PanelActions.CompileShader) {
          // The devtools panel is requesting to replace the code of a shader
          // with new code. This is used for live shader editing.
          const shaderId = message.id;
          const code = message.code;
          self._compileShader(shaderId, code);
        } else if (message.action === PanelActions.RevertShader) {
          // The devtools panel is requesting to revert a shader back to its original code.
          const shaderId = message.id;
          self._revertShader(shaderId);
        } else if (message.action === PanelActions.FramePause) {
          self._setFramePause(message.mode, message.frames ?? 1);
        } else if (message.action === PanelActions.Capture) {
          let data = message.data;
          try {
            data = typeof data === "string" ? JSON.parse(data) : data;
          } catch (e) {
            data = null;
          }
          // A capture of a paused page records the frames it steps through.
          if (self._framePaused) {
            if ((data?.frame ?? -1) < 0) {
              self._setFramePause("step", data?.captureFrameCount ?? 1);
            }
          }
          // The devtools panel is requesting to capture a frame. The content script
          // also stores the request in sessionStorage (read at startup, for a capture
          // that has to survive a reload); this event delivers it now, so drop the
          // stored copy rather than let a later start pick it up again.
          if (data) {
            self._captureData = data;
          }
          if (_sessionStorage) {
            try {
              _sessionStorage.removeItem(webgpuInspectorCaptureFrameKey);
            } catch (e) {
              // Storage can be unavailable (sandboxed frames); nothing to clean up.
            }
          }
        }
      }

      if (!_window) {
        // If _window is null, we're in a worker context. Listen for messages from the main thread.
        // This listener is registered before the worker's own script runs, so it runs first:
        // it stops inspector traffic from reaching the app's message handlers (and self.onmessage),
        // and relays it on to any workers this worker created.
        _self.addEventListener("message", (event) => {
          const data = event.data;
          if (!data || typeof data !== "object" || !data.__WebGPUInspector) {
            return;
          }
          event.stopImmediatePropagation();
          _forwardToChildWorkers(data.__WebGPUInspector);
          eventCallback(event);
          if (data.__WebGPUInspector.action === PanelActions.Capture) {
            self._startSyntheticFrameForCapture();
          }
        });
      } else {
        // Listen for messages from the devtools panel.
        _self.addEventListener("__WebGPUInspector", eventCallback);

        // If we're in an iframe context, set up message forwarding to parent page
        // This is critical for workers inside iframes to communicate with the inspector
        if (_window && _window.parent && _window.parent !== _window) {
          try {
            // Check if we can access the parent (same-origin iframe)
            const parentAccessible = _window.parent.location !== null;

            if (parentAccessible) {
              //console.log("[WebGPU Inspector] Setting up iframe message forwarding to parent page");

              // Listen for messages from workers in this iframe and forward them to parent
              _window.addEventListener("__WebGPUInspector", (event) => {
                const detail = event.detail || event.data;

                if (detail && detail.__webgpuInspector && !detail.__webgpuInspectorPage) {
                  // Only forward messages that originate from workers, not from parent page
                  // This prevents infinite forwarding loops
                  if (detail.__webgpuInspectorWorker || detail.__webgpuInspectorFrame) {
                    try {
                      // Tag the message as coming from an iframe to track its origin
                      const forwardedMessage = {
                        ...detail,
                        __webgpuInspectorIframe: true,
                        __webgpuInspectorIframeOrigin: _window.location.origin
                      };

                      // Forward to parent page using the same event system
                      _window.parent.dispatchEvent(new CustomEvent("__WebGPUInspector", {
                        detail: forwardedMessage
                      }));

                      //console.log("[WebGPU Inspector] Forwarded worker message from iframe to parent");
                    } catch (e) {
                      console.warn("[WebGPU Inspector] Failed to forward message to parent:", e);
                    }
                  }
                }
              });

              //console.log("[WebGPU Inspector] Iframe message forwarding enabled successfully");
            } else {
              console.log("[WebGPU Inspector] Cross-origin iframe detected - message forwarding not available");
            }
          } catch (e) {
            // Cross-origin iframe - gracefully disable forwarding
            console.log("[WebGPU Inspector] Cannot access parent (cross-origin iframe):", e.message);
          }
        }
      }

      if (_sessionStorage) {
        // Check if there is any capture data stored in sessionStorage, used for re-loading a page
        // for recording or capturing from the first frame.
        const captureData = _sessionStorage.getItem(webgpuInspectorCaptureFrameKey);
        if (captureData) {
          try {
            this._captureData = JSON.parse(captureData);
          } catch (e) {
            this._captureData = null;
          }
          _sessionStorage.removeItem(webgpuInspectorCaptureFrameKey);
        }
      }

      if (this._captureData) {
        this._initCaptureData();
      }
    }

    // Whether a frame capture is recording commands. An accessor so the object
    // wrapper's fast path (GPUObjectWrapper.captureActive) can never disagree with
    // it: while it is false, draws, copies and pass state calls go straight to the
    // native methods without reaching _preMethodCall/_postMethodCall.
    get _captureFrameRequest() {
      return this.__captureFrameRequest;
    }

    set _captureFrameRequest(value) {
      this.__captureFrameRequest = value;
      if (this._gpuWrapper) {
        this._gpuWrapper.captureActive = !!value;
      }
    }

    /**
     * Pause, resume or step the page's requestAnimationFrame loop.
     *
     * While paused, rAF callbacks are held instead of scheduled, so the page
     * stops rendering and the canvas keeps its last presented frame. A step
     * releases the held callbacks for `frames` native animation frames. The
     * callbacks see virtual timestamps that advance by one refresh period per
     * frame, so a stepped animation moves one frame at a time rather than
     * jumping by the time spent paused.
     * @param {string} mode - "pause" | "resume" | "step"
     * @param {number} frames - frames to run for "step"
     */
    _setFramePause(mode, frames) {
      if (mode === "pause") {
        this._framePaused = true;
        this._framePauseSteps = 0;
      } else if (mode === "resume") {
        this._framePaused = false;
        this._framePauseSteps = 0;
        this._framePauseResync = true;
        this._releaseHeldFrames();
      } else if (mode === "step") {
        this._framePaused = true;
        this._framePauseSteps += Math.max(1, frames | 0);
        this._releaseHeldFrames();
      }
      this._postMessage({
        action: Actions.FramePauseState,
        paused: this._framePaused,
        frame: this._frameIndex,
        held: this._framePauseHeld.size,
      });
      this._hudLastUpdate = 0;
      this._updateStatusMessage();
    }

    // Schedule every held callback for the next native animation frame.
    _releaseHeldFrames() {
      const held = [...this._framePauseHeld.values()];
      this._framePauseHeld.clear();
      const request = this._nativeRequestAnimationFrame;
      for (const cb of held) {
        request((timestamp) => this._runFrameCallback(cb, timestamp));
      }
    }

    // The timestamp a rAF callback runs with, or null if its frame is held.
    // All callbacks of one native tick share a decision: the first one to run
    // decides whether the tick is a stepped frame.
    _framePauseTimestamp(nativeTimestamp) {
      if (nativeTimestamp !== this._framePauseTick) {
        this._framePauseTick = nativeTimestamp;
        const period = this._refreshPeriod > 0 ? this._refreshPeriod : 1000 / 60;
        if (this._framePaused) {
          this._framePauseTickRuns = this._framePauseSteps > 0;
          if (this._framePauseTickRuns) {
            this._framePauseSteps--;
            const virtual = this._framePauseLastVirtual !== null ? this._framePauseLastVirtual + period : nativeTimestamp;
            this._framePauseOffset = nativeTimestamp - virtual;
            if (this._framePauseSteps === 0) {
              // The last stepped frame: report the frame the page now shows.
              Promise.resolve().then(() => this._postMessage({
                action: Actions.FramePauseState, paused: true, frame: this._frameIndex, held: this._framePauseHeld.size,
              }));
            }
          }
        } else {
          this._framePauseTickRuns = true;
          if (this._framePauseResync && this._framePauseLastVirtual !== null) {
            // Resuming: continue the virtual clock from where the pause left it.
            this._framePauseOffset = nativeTimestamp - (this._framePauseLastVirtual + period);
          }
          this._framePauseResync = false;
        }
        if (this._framePauseTickRuns) {
          this._framePauseLastVirtual = nativeTimestamp - this._framePauseOffset;
        }
      }
      return this._framePauseTickRuns ? nativeTimestamp - this._framePauseOffset : null;
    }

    scheduleStatusElements() {
      if (this._statusElementsCreated || !_document) {
        return;
      }

      const create = () => {
        _window.requestAnimationFrame(() => {
          _window.requestAnimationFrame(() => this.createStatusElements());
        });
      };

      if (_document.readyState === "complete") {
        _window.setTimeout(create, 0);
      } else {
        _window.addEventListener("load", create, { once: true });
      }
    }

    // Create an on-screen status display on the page being inspected.
    createStatusElements() {
      if (this._statusElementsCreated || !_document?.body) {
        return;
      }
      this._statusElementsCreated = true;

      // The display lives in a shadow root so the page's stylesheets can't restyle it: a
      // page rule such as `canvas { width: 100vw !important; height: 100vh !important }`
      // (Unity's web player has one) would otherwise stretch the sparkline over the page.
      // Shadow content is also hidden from the page's querySelector("canvas"). The host is
      // still in the page's tree, so its placement is pinned with inline !important, which
      // outranks the page's !important rules.
      const statusHost = _document.createElement("div");
      statusHost.style.cssText = "position: absolute !important; top: 0px !important; left: 0px !important; z-index: 1000000 !important; display: block !important; width: auto !important; height: auto !important; margin: 0px !important; padding: 0px !important; border: none !important; background: none !important; transform: none !important;";
      _document.body.appendChild(statusHost);
      const statusRoot = statusHost.attachShadow ? statusHost.attachShadow({ mode: "open" }) : statusHost;

      const statusContainer = _document.createElement("div");
      // `all: initial` stops inherited page styles (font, line-height, letter-spacing...)
      // from reaching into the shadow root.
      statusContainer.style = "all: initial; display: block; position: relative; margin-left: 10px; margin-top: 5px; padding-left: 5px; padding-right: 10px; background-color: rgba(0, 0, 1, 0.75); border-radius: 5px; box-shadow: 3px 3px 5px rgba(0, 0, 0, 0.5); color: #fff; font-size: 12pt; font-family: system-ui, -apple-system, \"Segoe UI\", sans-serif; cursor: default;";
      statusRoot.appendChild(statusContainer);

      this._inspectingStatus = _document.createElement("div");
      this._inspectingStatus.title = "WebGPU Inspector Running";
      this._inspectingStatus.style = "height: 10px; width: 10px; display: inline-block; margin-right: 5px; background-color: #ff0; border-radius: 50%; border: 1px solid #000; box-shadow: inset -4px -4px 4px -3px rgb(255,100,0), 2px 2px 3px rgba(0,0,0,0.8);";
      statusContainer.appendChild(this._inspectingStatus);

      this._inspectingStatusFrame = _document.createElement("div");
      this._inspectingStatusFrame.style = "display: inline-block; cursor: pointer;";
      this._inspectingStatusFrame.textContent = "Frame: 0";
      this._lastFrameStatusText = "Frame: 0";
      statusContainer.appendChild(this._inspectingStatusFrame);

      // Frame-health HUD: fps, frame-time range and dropped frames, plus a
      // sparkline of the recent frame times against the refresh budget.
      this._hudStats = _document.createElement("div");
      this._hudStats.style = "display: inline-block; margin-left: 8px; font-size: 10pt; color: #ddd; font-variant-numeric: tabular-nums;";
      statusContainer.appendChild(this._hudStats);
      this._hudSpark = _document.createElement("canvas");
      this._hudSpark.width = 60;
      this._hudSpark.height = 16;
      this._hudSpark.title = "Recent frame times (dashed: display refresh)";
      this._hudSpark.style = "display: inline-block; margin-left: 8px; vertical-align: middle; width: 60px; height: 16px;";
      statusContainer.appendChild(this._hudSpark);
      this._hudLastUpdate = 0;

      this._inspectingStatusText = _document.createElement("div");
      this._inspectingStatusText.style = "display: inline-block; margin-left: 10px; cursor: pointer;";
      statusContainer.appendChild(this._inspectingStatusText);

      const self = this;
      // Clicking the status display will force capture a frame, for cases when
      // the automatic capture might not trigger, such as when the page does not use
      // requestAnimationFrame for its rendering loop.
      statusContainer.addEventListener("click", () => {
        if (self._captureFrameRequest) {
          self._sendCapturedCommands();
        }
      });

      // Show the current state right away rather than waiting for the next update.
      this._updateStatusMessage();
    }

    ///  Disable recording of WebGPU calls.
    /// This can be called multiple times, with a matching enableRecording used to re-enable recording.
    disableRecording() {
      this._gpuWrapper.disableRecording();
    }

    ///  Enable recording of WebGPU calls.
    /// This can be called multiple times, with a matching disableRecording used to stop recording.
    enableRecording() {
      this._gpuWrapper.enableRecording();
    }

    // -------- Local capture API (manual injection use case) --------
    //
    // For pages that load `webgpu_inspector.js` directly via a script tag
    // (no DevTools panel involved): keep the same lifecycle/command messages
    // the panel would have consumed in a local store, and then write them
    // out as a JSON file in the format the Capture panel's Save Capture
    // produces. The resulting file is loadable via "Load Capture" in
    // DevTools.

    // Enable local capture mode. Must be called before any WebGPU object is
    // created — captured object descriptors arrive via AddObject messages
    // and are not retroactively re-emitted for objects created earlier.
    initialize() {
      if (this._localCapture) {
        return;
      }
      this._localCapture = new LocalCaptureStore();
    }

    // Whether a creation stacktrace is recorded for every GPU object. Off by
    // default: capturing a stacktrace costs ~16us (see stacktrace.js), so on a
    // page that creates views or bind groups every frame this is the largest
    // cost the inspector adds. Manual-injection users can set it directly:
    //   webgpuInspector.recordStacktraces = true;
    // The DevTools panel drives it with its "Object Stacktraces" setting.
    get recordStacktraces() {
      return this._recordObjectStacktraces;
    }

    set recordStacktraces(enabled) {
      this._recordObjectStacktraces = !!enabled;
      // No wrapper when the page has no WebGPU support; nothing to apply to.
      // Creation stacktraces are independent of a running capture's per-command
      // stacktraces, so this can be applied at any time.
      if (this._gpuWrapper) {
        this._gpuWrapper.recordObjectStacktraces = this._recordObjectStacktraces;
      }
    }

    // Whether every createBindGroup is wrapped in its own validation error scope so
    // a creation error can be attributed to the bind group's id in the panel.
    //
    // Off by default. Shader modules and pipelines keep per-object scopes (they are
    // created rarely), but engines commonly create hundreds of bind groups per frame,
    // and each scope costs two GPU-process commands plus a promise and closure for
    // popErrorScope — measured at ~1.3us of the ~3.3us the inspector added per
    // createBindGroup, and most of the frame-time jitter. Without the scope a bind
    // group creation error still reaches the panel through the device's
    // "uncapturederror" listener (with the descriptor label in Dawn's message text,
    // but no object id), and the page's own uncapturederror handler sees it too.
    //   webgpuInspector.bindGroupErrorScopes = true;
    get bindGroupErrorScopes() {
      return this._bindGroupErrorScopes;
    }

    set bindGroupErrorScopes(enabled) {
      this._bindGroupErrorScopes = !!enabled;
    }

    // Opt-in live bridge mode for the WebGPU Inspector Claude Code plugin.
    // Enables local capture (like `initialize()`), then connects to a local
    // bridge server so capture requests can be driven remotely and the
    // resulting capture JSON uploaded back instead of downloaded as a file.
    //
    // Regular `initialize()` / `saveCaptureData()` users never call this, so
    // the normal file-download workflow never opens a socket. Like
    // `initialize()`, this must run before the first WebGPU object is created.
    //
    // `options` (all optional):
    //   url        - bridge WebSocket URL (default "ws://localhost:9690/page")
    //   httpBase   - bridge HTTP base for capture uploads (derived from `url`)
    //   name       - label for this page shown to the plugin
    //   token      - shared token if the bridge was started with one
    initializeServer(options) {
      this.initialize();
      if (this._bridgeClient) {
        return;
      }
      this._bridgeClient = new BridgeClient(this, options || {});
      this._bridgeClient.connect();
    }

    // Begin recording GPU commands for one frame. Pairs with
    // `endFrameCapture()`. Each pair captures one frame; multiple pairs
    // accumulate multiple frames into the same export.
    // `options` (all optional):
    //   maxBufferSize - cap, in bytes, on every captured buffer payload
    //                   (vertex/index/storage/uniform/indirect). Use -1 to
    //                   disable the cap. Defaults to `maxBufferCaptureSize`.
    //   maxTextureSize- cap, in bytes, on each captured texture's pixel data;
    //                   larger textures are skipped (no pixels). Use -1 to
    //                   disable. Defaults to `maxTextureCaptureSize`.
    //   passLabel     - only capture heavy payloads for render/compute passes
    //                   whose label matches this string or RegExp.
    //   passType      - "render" | "compute": only capture payloads for passes
    //                   of this type.
    //   captureTimestamps - inject per-pass timestamp queries so each captured
    //                   beginRenderPass/beginComputePass carries startTime/endTime/
    //                   duration (ms). Requires adapter "timestamp-query" support;
    //                   a no-op otherwise.
    beginFrameCapture(options) {
      if (!this._localCapture) {
        throw new Error("WebGPU Inspector: call initialize() before beginFrameCapture()");
      }
      if (this._localCaptureActive) {
        return;
      }
      options = options || {};
      this._localCaptureActive = true;
      this._captureMaxBufferSize = (typeof options.maxBufferSize === "number")
        ? options.maxBufferSize
        : maxBufferCaptureSize;
      this._captureMaxTextureSize = (typeof options.maxTextureSize === "number")
        ? options.maxTextureSize
        : maxTextureCaptureSize;
      this._captureScope = _buildCaptureScope(options);
      // Opt-in per-pass GPU timing. The timestampWrites injection in
      // _preMethodCall keys off _captureTimestamps; it only takes effect when the
      // adapter exposed "timestamp-query" (see the requestDevice guard, which
      // sets _timestampQuerySupported). When unsupported this silently stays off
      // and passes simply carry no duration.
      this._captureTimestamps = !!options.captureTimestamps && this._timestampQuerySupported;
      this._timestampIndex = 0;
      this._timestampOutstanding = 0;
      // The local/plugin store can't request a texture later, so capture every
      // sampled texture eagerly.
      this._captureLazySampledTextures = false;
      this._resetCaptureTextureState();
      this._captureFrameRequest = true;
    }

    _resetCaptureTextureState() {
      this._captureTextureWrites.clear();
      this._captureDeferredTextures.clear();
    }

    // Ids of sampled textures whose readback was deferred to the panel (see
    // _captureSampledTexture); sent with CaptureFrameResults.
    _takeDeferredTextures() {
      if (this._captureDeferredTextures.size === 0) {
        return undefined;
      }
      const ids = [...this._captureDeferredTextures];
      this._captureDeferredTextures.clear();
      return ids;
    }

    // Record that `texture` is written by a command of the captured frame.
    _markTextureWritten(texture) {
      if (!texture) {
        return;
      }
      let state = this._captureTextureWrites.get(texture);
      if (!state) {
        state = { written: true, cleanMips: null };
        this._captureTextureWrites.set(texture, state);
      }
      state.written = true;
      state.cleanMips = null;
    }

    // Record that `texture`'s `mipLevel` has been read back since its last write.
    _markTextureCaptured(texture, mipLevel) {
      let state = this._captureTextureWrites.get(texture);
      if (!state) {
        state = { written: false, cleanMips: null };
        this._captureTextureWrites.set(texture, state);
      }
      if (!state.cleanMips) {
        state.cleanMips = new Set();
      }
      state.cleanMips.add(mipLevel);
    }

    // Read back a texture sampled by a pass (bind group texture view), at the end
    // of that pass. Skipped when the same contents were already read back this
    // frame (e.g. the texture was a render target of an earlier pass and nothing
    // wrote it since). Deferred to the panel when lazy loading is on and the
    // frame can't have written it: the texture is not a render/storage target and
    // nothing in the captured frame wrote it, so its contents are static and the
    // panel's RequestTexture later reads the same data.
    _captureSampledTexture(device, commandEncoder, texture, mipLevel) {
      const state = this._captureTextureWrites.get(texture);
      if (state?.cleanMips?.has(mipLevel)) {
        return;
      }
      if (this._captureLazySampledTextures && !state?.written && texture.__id > 0 &&
          !(texture.usage & (GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.STORAGE_BINDING))) {
        this._captureDeferredTextures.add(texture.__id);
        return;
      }
      this._captureTextureBuffer(device, commandEncoder, texture, -1, mipLevel);
    }

    // Stop recording GPU commands and flush the captured commands to the
    // local store. Async texture/buffer readbacks finish in the background
    // and are picked up by `saveCaptureData()`.
    endFrameCapture() {
      if (!this._localCapture || !this._localCaptureActive) {
        return;
      }
      // Mirror the trailing portion of `_frameEnd` for the in-flight frame:
      // hand the command list to `_frameCaptureCommands` so the existing
      // `_sendCapturedCommands` shape (one CaptureFrameResults + N
      // CaptureFrameCommands batches) flows to the local store.
      if (this._captureFrameCommands.length) {
        this._frameCaptureCommands.push(this._captureFrameCommands);
        this._captureFrameCommands = [];
      }
      this._captureFrameRequest = false;
      this._localCaptureActive = false;
      this._captureScope = null;
      this._flushLocalCapturedCommands();
    }

    // Send accumulated commands to the local store without resetting
    // `_commandId`. The reset matters: async buffer readbacks (from
    // copyBufferToBuffer/setVertexBuffer captures) reference commands by id,
    // and those readbacks can land between pairs — keeping ids monotonic
    // across pairs prevents collisions.
    _flushLocalCapturedCommands() {
      if (!this._frameCaptureCommands.length) {
        return;
      }
      const maxFrameCount = 2000;
      const commands = this._takeFrameCaptureCommands();

      const batches = Math.ceil(commands.length / maxFrameCount);
      this._postMessage({
        "action": Actions.CaptureFrameResults,
        "frame": this._frameIndex,
        "serial": this._captureSerial,
        "count": commands.length,
        batches,
        "frameStarts": this._frameCaptureStarts,
        "deferredTextures": this._takeDeferredTextures()
      });
      for (let i = 0; i < commands.length; i += maxFrameCount) {
        const length = Math.min(maxFrameCount, commands.length - i);
        const batch = this._encodeCommandBatch(commands.slice(i, i + length));
        this._postMessage({
          "action": Actions.CaptureFrameCommands,
          "frame": this._frameIndex,
          "commands": batch.commands,
          "stacktraces": batch.stacktraces,
          "index": i,
          "count": length
        });
      }
    }

    // Wire form of one CaptureFrameCommands batch. Captured commands from the same
    // call site share a stacktrace string (stacktrace.js already dedups them in
    // memory), but serializing each record repeats the full text, and with per-command
    // stacktraces on a frame of a few thousand commands that text dominates the
    // payload. Each distinct stacktrace is sent once in a `stacktraces` table and the
    // records carry its index instead. Records without a stacktrace pass through
    // untouched, and a batch with no stacktraces at all is sent as-is with no table,
    // so the common case copies nothing. Receivers (the panel's CaptureData and
    // LocalCaptureStore) resolve the indices back to strings.
    _encodeCommandBatch(commands) {
      let hasStacktrace = false;
      for (let i = 0; i < commands.length; ++i) {
        const st = commands[i].stacktrace;
        if (typeof st === "string" && st.length > 0) {
          hasStacktrace = true;
          break;
        }
      }
      if (!hasStacktrace) {
        return { commands, stacktraces: undefined };
      }
      const stacktraces = [];
      const indexOf = new Map();
      const out = new Array(commands.length);
      for (let i = 0; i < commands.length; ++i) {
        const cmd = commands[i];
        const st = cmd.stacktrace;
        if (typeof st === "string" && st.length > 0) {
          let index = indexOf.get(st);
          if (index === undefined) {
            index = stacktraces.length;
            stacktraces.push(st);
            indexOf.set(st, index);
          }
          out[i] = { ...cmd, stacktrace: index };
        } else {
          out[i] = cmd;
        }
      }
      return { commands: out, stacktraces };
    }

    // Wait for all outstanding texture/buffer readbacks (`mapAsync`s
    // queued during `submit`) to complete and their data messages to land
    // in the store. Returns once `_pendingMapCount` settles at 0.
    async _waitForCapturedReadbacks() {
      // Poll on a timer, ~16ms cadence. Not requestAnimationFrame: the global is the
      // inspector's own wrapper, so each poll tick used to run _frameStart/_frameEnd
      // and advance the frame counter (and post DeltaTime) while nothing was being
      // rendered. rAF also stops firing in a hidden tab, which would stall a
      // saveCaptureData() driven from the plugin until the deadline below.
      const sleep = () => new Promise((resolve) => setTimeout(resolve, 16));
      // Bound the wait so a stuck mapAsync (lost device, destroyed buffer)
      // doesn't hang `saveCaptureData()` forever.
      const deadline = Date.now() + 30000;
      while (this._pendingMapCount > 0 && Date.now() < deadline) {
        await sleep();
      }
      // One extra tick to drain microtasks (the mapAsync.then chain posts
      // data messages synchronously after decrementing the counter).
      await sleep();
    }

    // Build the capture and trigger a download of the binary capture file.
    // Returns the capture stream for callers that want the data themselves.
    // Pass `{ download: false }` as `options` to skip the file download and
    // only return the data (used by the live bridge to upload instead).
    async saveCaptureData(filename, options) {
      if (!this._localCapture) {
        throw new Error("WebGPU Inspector: call initialize() before saveCaptureData()");
      }
      if (this._localCaptureActive) {
        this.endFrameCapture();
      } else {
        // Flush anything still pending from a prior unsynced end.
        this._flushLocalCapturedCommands();
      }

      await this._waitForCapturedReadbacks();

      // Split metadata from payload bytes so the capture is never built as one
      // giant JSON string. Returns `{ metadata, payloads }`.
      const stream = this._localCapture.buildCaptureStream("__buildVersion");

      // Attach live frame-health context so a capture carries its own CPU-submit /
      // frame-interval / refresh / dropped-frame numbers. Combined with per-pass GPU
      // timings (profilePasses) this lets the analyzer state whether the frame is
      // CPU-, GPU-, or vsync-bound rather than just listing pass durations.
      stream.metadata.frameStats = this.getFrameStats();

      // Subsequent begin/end pairs start a fresh frame list. Object records
      // stay so anything created before this save (and still referenced by
      // a later capture) is exported next time too.
      this._resetCommandIds();
      this._frameRenderPassCount = 0;
      this._localCapture.resetCaptures();

      const frame = stream.metadata.frame ?? 0;
      const name = filename || `webgpu_capture_frame_${frame}.wgpuc`;
      if (!options || options.download !== false) {
        this._downloadCaptureStream(stream, name);
      }

      return stream;
    }

    // Encode a capture stream (the `{ metadata, payloads }` value
    // saveCaptureData() resolves with) into a Blob of the binary capture file
    // (WGPUCAP container; see src/utils/capture_binary.js). The Blob parts
    // reference the payload typed arrays directly, so nothing is
    // base64-inflated or built as a giant string. Public because a worker has
    // no `document` to trigger a download with — it can build the Blob here,
    // post it to a page context (Blobs are structured-cloneable), and let the
    // page download it.
    captureStreamToBlob(stream) {
      const { parts } = encodeCaptureBinaryParts(stream);
      return new Blob(parts, { type: "application/octet-stream" });
    }

    // Download a capture as a binary capture file. The file is loadable via
    // DevTools "Load Capture" / load_capture_file, which also still accept the
    // legacy NDJSON (1.1) and single-object JSON (1.0) captures.
    _downloadCaptureStream(stream, filename) {
      if (!_document) {
        return;
      }
      const blob = this.captureStreamToBlob(stream);
      const url = URL.createObjectURL(blob);
      const a = _document.createElement("a");
      a.href = url;
      a.download = filename;
      _document.body.appendChild(a);
      a.click();
      _document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    // Read a live GPU buffer's current contents without taking a full capture.
    // Copies the buffer to a MAP_READ readback buffer, maps it, and returns the
    // bytes as base64. The source buffer must have COPY_SRC usage (buffers
    // created while a capture is armed get COPY_SRC automatically). Returns
    // { offset, byteLength, base64, truncated }.
    async readBuffer(bufferId, offset, size) {
      const buffer = this._trackedObjects.get(bufferId)?.deref();
      if (!buffer) {
        throw new Error(`No live GPU buffer with id ${bufferId}.`);
      }
      if (buffer.__destroyed) {
        throw new Error(`Buffer ${bufferId} has been destroyed.`);
      }
      const device = buffer.__device;
      if (!device) {
        throw new Error(`Buffer ${bufferId} has no associated device.`);
      }
      if (!(buffer.usage & GPUBufferUsage.COPY_SRC)) {
        throw new Error(`Buffer ${bufferId} lacks COPY_SRC usage and can't be read back. ` +
          "Buffers created while a capture is armed are given COPY_SRC automatically.");
      }

      const bufferSize = buffer.size;
      offset = Math.max(0, offset | 0);
      if (offset >= bufferSize) {
        throw new Error(`offset ${offset} is past the buffer size ${bufferSize}.`);
      }
      const maxRead = 16 * 1024 * 1024;
      let requested = (typeof size === "number" && size > 0) ? size : (bufferSize - offset);
      requested = Math.min(requested, bufferSize - offset);
      let truncated = null;
      if (requested > maxRead) {
        truncated = { byteLength: requested, capturedBytes: maxRead };
        requested = maxRead;
      }

      // copyBufferToBuffer requires 4-byte-aligned source offset and size, so
      // copy from an aligned offset and slice the requested window back out.
      const alignedOffset = offset & ~3;
      const pad = offset - alignedOffset;
      const avail = bufferSize - alignedOffset;
      let copySize = (requested + pad + 3) & ~3;
      if (copySize > avail) {
        copySize = avail & ~3;
      }
      const outSize = Math.max(0, Math.min(requested, copySize - pad));

      this.disableRecording();
      let readbackBuffer = null;
      try {
        readbackBuffer = device.createBuffer({
          size: Math.max(4, copySize),
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          label: "READ BUFFER"
        });
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(buffer, alignedOffset, readbackBuffer, 0, copySize);
        device.queue.submit([encoder.finish()]);
        await readbackBuffer.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(readbackBuffer.getMappedRange());
        const bytes = mapped.slice(pad, pad + outSize);
        readbackBuffer.unmap();
        readbackBuffer.destroy();
        readbackBuffer = null;
        return { offset, byteLength: outSize, base64: encodeBase64(bytes), truncated };
      } finally {
        if (readbackBuffer) {
          try { readbackBuffer.destroy(); } catch (e) { /* ignore */ }
        }
        this.enableRecording();
      }
    }

    // Read a live GPU texture's current pixels (a region of one mip level / array
    // layer) without taking a full capture. Copies the region to a MAP_READ buffer
    // via copyTextureToBuffer, maps it, and returns the raw bytes as base64 plus the
    // layout needed to decode them (format, channels, bytesPerRow, region). Mirrors
    // readBuffer. All textures get COPY_SRC while a capture is armed, so render
    // targets (G-buffer, depth, canvas) are readable. Returns
    // { format, mipLevel, mipWidth, mipHeight, x, y, width, height, layer,
    //   bytesPerRow, channels, sampleType, base64 }.
    async readTexture(textureId, opts) {
      opts = opts || {};
      let texture = this._trackedObjects.get(textureId)?.deref();
      if (!texture) {
        throw new Error(`No live GPU texture with id ${textureId}.`);
      }
      // Accept a TextureView id as well as a Texture id: a render pass colour/
      // depth attachment is a TextureView, so resolving it here saves the caller
      // a get_object round-trip just to find the underlying texture. Views store
      // their source texture on __texture (set at createView time).
      let resolvedFromViewId = null;
      const isView = (typeof GPUTextureView !== "undefined" && texture instanceof GPUTextureView) ||
        (texture.__texture !== undefined && texture.width === undefined);
      if (isView) {
        const src = texture.__texture;
        if (!src) {
          throw new Error(`Object ${textureId} is a TextureView with no resolvable source texture ` +
            "(it may be an expired canvas view). Read the texture directly.");
        }
        resolvedFromViewId = textureId;
        texture = src;
      }
      if (texture.__destroyed) {
        throw new Error(`Texture ${textureId} has been destroyed.`);
      }
      const device = texture.__device;
      if (!device) {
        throw new Error(`Texture ${textureId} has no associated device.`);
      }
      if (!(texture.usage & GPUTextureUsage.COPY_SRC)) {
        throw new Error(`Texture ${textureId} lacks COPY_SRC usage and can't be read back. ` +
          "Textures created while a capture is armed are given COPY_SRC automatically.");
      }
      const format = texture.format;
      const info = TextureFormatInfo[format];
      if (!info || info.isCompressed) {
        throw new Error(`Texture format "${format}" is unsupported for readback (compressed/unknown).`);
      }
      const mipLevelCount = texture.mipLevelCount || 1;
      const mipLevel = Math.max(0, Math.min(opts.mipLevel | 0, mipLevelCount - 1));
      const mipW = Math.max(1, texture.width >> mipLevel);
      const mipH = Math.max(1, texture.height >> mipLevel);
      const x = Math.max(0, Math.min(opts.x | 0, mipW - 1));
      const y = Math.max(0, Math.min(opts.y | 0, mipH - 1));
      const maxDim = 1024; // cap the read region so the readback stays light
      let w = (typeof opts.width === "number" && opts.width > 0) ? opts.width : (mipW - x);
      let h = (typeof opts.height === "number" && opts.height > 0) ? opts.height : (mipH - y);
      w = Math.min(w, mipW - x, maxDim);
      h = Math.min(h, mipH - y, maxDim);
      const layer = Math.max(0, opts.layer | 0);
      const texel = info.bytesPerBlock;
      const bytesPerRow = (w * texel + 255) & ~0xff; // 256-byte row alignment
      const bufferSize = bytesPerRow * h;

      this.disableRecording();
      let readbackBuffer = null;
      try {
        readbackBuffer = device.createBuffer({
          size: Math.max(4, bufferSize),
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          label: "READ TEXTURE"
        });
        const aspect = info.hasDepth ? "depth-only" : (info.hasStencil ? "stencil-only" : "all");
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture, mipLevel, origin: { x, y, z: layer }, aspect },
          { buffer: readbackBuffer, bytesPerRow, rowsPerImage: h },
          { width: w, height: h, depthOrArrayLayers: 1 }
        );
        device.queue.submit([encoder.finish()]);
        await readbackBuffer.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(readbackBuffer.getMappedRange()).slice(0, bufferSize);
        readbackBuffer.unmap();
        readbackBuffer.destroy();
        readbackBuffer = null;
        return {
          format, mipLevel, mipWidth: mipW, mipHeight: mipH,
          x, y, width: w, height: h, layer, bytesPerRow,
          channels: info.channels, sampleType: info.sampleType,
          textureId: texture.__id,
          resolvedFromViewId,
          base64: encodeBase64(bytes)
        };
      } finally {
        if (readbackBuffer) {
          try { readbackBuffer.destroy(); } catch (e) { /* ignore */ }
        }
        this.enableRecording();
      }
    }

    // Whether messages have anywhere to go: a connected DevTools panel, or the local
    // capture store (manual injection's initialize(), and the plugin bridge, which
    // calls initialize() too).
    get _messagesWanted() {
      return this._panelConnected || this._localCapture !== null;
    }

    _setPanelConnected(connected) {
      if (connected === this._panelConnected) {
        return;
      }
      this._panelConnected = connected;
      if (connected) {
        this._panelEpoch++;
      } else {
        // Nothing queued is going anywhere.
        this._pendingMessages = [];
      }
    }

    // Send a message to the devtools panel.
    _postMessage(message) {
      if (!this._panelConnected && this._localCapture === null) {
        return;
      }
      this._tagMessage(message);

      // Feed the local capture store (manual-injection use case). Same
      // payload the devtools panel consumes, so the resulting JSON is
      // identical to a panel-side Save Capture. Done per-message (not per-batch)
      // so the store sees the same stream regardless of coalescing.
      if (this._localCapture) {
        this._localCapture.processMessage(message);
      }

      if (this._panelConnected) {
        this._sendToPanel(message);
      }
    }

    // Post one binary payload chunk to the devtools panel (see _postPayload). `bytes`
    // is the chunk's raw data.
    _postPayloadChunk(message, bytes) {
      this._tagMessage(message);
      if (!_window && _isInjectedWorker) {
        // A worker the inspector injected itself into: transfer a copy of the raw bytes
        // instead of encoding here; the Worker proxy on the main thread base64-encodes
        // it when relaying (encodeRelayedPayload). A manually injected worker may be
        // relayed by page code that doesn't know about raw chunks, so it still encodes.
        const copy = bytes.slice();
        message.chunkBytes = copy.buffer;
        this._sendToPanel(message, [copy.buffer]);
        return;
      }
      message.chunk = encodeBase64(bytes);
      this._sendToPanel(message);
    }

    _tagMessage(message) {
      message.__webgpuInspector = true;
      message.__webgpuInspectorPage = true;
      message.__webgpuInspectorWorker = !_window;

      if (this._iframeOrigin !== null) {
        message.__webgpuInspectorFrame = true;
        message.__webgpuInspectorFrameOrigin = this._iframeOrigin;
      }
      return message;
    }

    // Queue or dispatch a tagged message toward the devtools panel.
    // `transfer` (optional) is a transfer list for a worker's postMessage.
    _sendToPanel(message, transfer) {
      // High-frequency notification? Queue it for coalescing instead of sending immediately.
      if (_batchableActions.has(message.action)) {
        this._pendingMessages.push(message);
        if (!this._messageFlushScheduled) {
          this._messageFlushScheduled = true;
          // Microtask flush bounds latency without waiting for a frame: a synchronous burst of
          // object creations coalesces into one batch, but nothing lingers past the current task.
          Promise.resolve().then(() => { this._flushPendingMessages(); });
        }
        return;
      }

      // A non-batchable message must not overtake queued notifications, so flush them first.
      this._flushPendingMessages();
      this._dispatchMessage(message, transfer);
    }

    // Sends the pending coalesced notification messages as a single batched message. A batch of one
    // is sent as-is (no wrapper) so the common case adds no overhead.
    _flushPendingMessages() {
      this._messageFlushScheduled = false;
      const messages = this._pendingMessages;
      if (messages.length === 0) {
        return;
      }
      this._pendingMessages = [];

      if (messages.length === 1) {
        this._dispatchMessage(messages[0]);
        return;
      }

      // Mirror the routing flags of a normal page message so the wrapper flows through the
      // content-script/iframe/worker forwarding identically; MessagePort unwraps it on the panel
      // side via the __webgpuInspectorBatch marker and dispatches each sub-message to listeners.
      const batch = {
        action: Actions.MessageBatch,
        __webgpuInspector: true,
        __webgpuInspectorPage: true,
        __webgpuInspectorWorker: !_window,
        __webgpuInspectorBatch: messages
      };
      if (this._iframeOrigin !== null) {
        batch.__webgpuInspectorFrame = true;
        batch.__webgpuInspectorFrameOrigin = this._iframeOrigin;
      }
      this._dispatchMessage(batch);
    }

    _dispatchMessage(message, transfer) {
      // If _window is null, we're in a worker context. Send the message to the main thread,
      // which will then send it to the devtools panel.
      if (!_window) {
        if (transfer) {
          _postMessage({ __WebGPUInspector: message }, transfer);
        } else {
          _postMessage({ __WebGPUInspector: message });
        }
      } else {
        _dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: message }));
      }
    }

    // Called before a GPU method is called, allowing the inspector to modify
    // the arguments or the object before the method is called.
    _preMethodCall(object, method, args) {
      if (method === "destroy") {
        if (object === this._device?.deref()) {
          if (this._pendingMapCount) {
            this._hasPendingDeviceDestroy = true;
            return true;
          }
        }
      }

      if (method === "requestDevice") {
        // Opportunistically add "timestamp-query" so the capture panel can
        // profile pass durations. Only request it on adapters that expose it —
        // adding an unsupported feature here would make requestDevice reject.
        if (args.length === 0) {
          args[0] = {};
        }
        if (object?.features?.has?.("timestamp-query")) {
          if (!args[0].requiredFeatures) {
            args[0].requiredFeatures = ["timestamp-query"];
          } else if (Array.from(args[0].requiredFeatures).indexOf("timestamp-query") === -1) {
            args[0].requiredFeatures = [...args[0].requiredFeatures, "timestamp-query"];
          }
          this._timestampQuerySupported = true;
        }
      }

      if (method === "setPipeline") {
        // If a shader has been recompiled, that means the pipelines that
        // used that shader were also re-created. Patch in the replacement
        // pipeline so the new version of the shader is used.
        // The record is read off the object rather than looked up in
        // _objectReplacementMap: this runs on every setPipeline, and a property
        // read is ~1ns against ~15ns for a Map lookup. It is the same record
        // object the map holds, so a live shader edit is visible immediately.
        const objectRef = args[0].__replacementRef;
        if (objectRef !== undefined && objectRef.replacement) {
          args[0] = objectRef.replacement;
        }
      }

      if (method === "setBindGroup") {
        // If a shader has been recompiled, that means the pipelines that
        // used that shader were also re-created. Any BindGroups created
        // with a layout from pipeline.getBindGroupLayout(#) also need
        // to be re-created. Patch in the replacement BindGroup if there is one.
        // Read from the object for the same reason as setPipeline above.
        // setBindGroup(index, null) unbinds a slot, so the group may be null.
        const objectRef = args[1]?.__replacementRef;
        if (objectRef !== undefined && objectRef.replacement) {
          args[1] = objectRef.replacement;
        }
      }

      if (method === "createTexture") {
        // Add COPY_SRC usage to all textures so we can capture them.
        // TRANSIENT_ATTACHMENT can't be combined with any other usage, so
        // those textures are left alone and skipped when capturing.
        if (!(args[0].usage & TEXTURE_USAGE_TRANSIENT_ATTACHMENT)) {
          args[0].usage |= GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING;
        }
      }

      if (method === "createBuffer") {
        // Add COPY_SRC usage to all buffers so we can capture them
        if (!(args[0].usage & GPUBufferUsage.MAP_READ)) {
          args[0].usage |= GPUBufferUsage.COPY_SRC;
        }
      }

      if (method === "createShaderModule" ||
          method === "createRenderPipeline" ||
          method === "createComputePipeline" ||
          (method === "createBindGroup" && this._bindGroupErrorScopes)) {
        if (this._errorChecking > 0) {
          this._gpuWrapper.disableRecording();
          object.pushErrorScope("validation");
          this._gpuWrapper.enableRecording();
        }
      }

      if (method === "beginRenderPass" || method === "beginComputePass") {
        if (this._captureTimestamps && this._captureFrameRequest) {
          if (!this._timestampQuerySet && object.__device) {
            // Disable recording around the inspector's own device calls so the
            // captured command list isn't polluted with the QuerySet/Buffer
            // creation and command IDs stay aligned with what the page did.
            this.disableRecording();
            this._timestampDevice = object.__device;
            this._timestampQuerySet = object.__device.createQuerySet({
              type: "timestamp",
              count: this._maxTimestamps
            });
            this._timestampBuffer = object.__device.createBuffer({
              size: this._maxTimestamps * 8,
              usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
            });
            this._timestampScratch = object.__device.createBuffer({
              size: 512,
              usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
            });
            this.enableRecording();
          }

          if (this._canTimePass(object) && !args[0]?.timestampWrites) {
            args[0] = { ...args[0], timestampWrites: {
              querySet: this._timestampQuerySet,
              beginningOfPassWriteIndex: this._timestampIndex,
              endOfPassWriteIndex: this._timestampIndex + 1
            } };
          }
        }
      }

      // We want to be able to capture canvas textures, so we need to add COPY_SRC to
      // the usage flags of any textures created from canvases.
      if (method === "configure" && (object instanceof GPUCanvasContext)) {
        const descriptor = args[0];
        if (descriptor.usage) {
          descriptor.usage |= GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
        } else {
          descriptor.usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
        }
        // Keep tabs on the device that the context was initialized with.
        Object.defineProperty(object, "__device", { value: descriptor.device, enumerable: false, writable: true });
      }
    }

    // Called after a GPU method is called, allowing the inspector to wrap the result.
    // `isBundle` is true for GPURenderBundleEncoder methods (decided when the method
    // was wrapped, see CallKind.Bundle).
    _postMethodCall(object, method, args, result, stacktrace, isBundle) {
      if (method === "end" && object.__timestampCapture) {
        this._resolvePassTimestamps(object.__timestampCapture);
      }

      if (isBundle && method !== "finish") {
        if (object._commands === undefined) {
          object._commands = [];
        }
        const newArgs = this._processCommandArgs(args);
        object._commands.push({ method, args: newArgs, result });
      }

      if (method === "beginRenderPass") {
        // object is a GPUCommandEncoder
        // result is a GPURenderPassEncoder
        Object.defineProperty(result, "__commandEncoder", { value: object, enumerable: false, writable: true });

        // Check to see if any of the color attachments are canvas textures.
        // We need to know this so we can capture the canvas texture after the
        // render pass is finished.
        for (const colorAttachment of args[0].colorAttachments) {
          if (!colorAttachment) {
            continue;
          }
          const view = colorAttachment.resolveTarget ?? colorAttachment.view;
          if (view) {
            if (view.__id < 0) {
              Object.defineProperty(object, "__rendersToCanvas", { value: true, enumerable: false, writable: true });
              const texture = view.__texture;
              if (texture && texture.__frameIndex < this._frameIndex) {
                const message = "An expired canvas texture is being used as an attachment for a RenderPass.";
                this._postMessage({ "action": Actions.ValidationError, id: 0, message, stacktrace });
              }
              break;
            }
          }
        }
      }

      if (method === "finish" && isBundle) {
        result._commands = object._commands;
      }

      if (method === "finish" && object instanceof GPUCommandEncoder) {
        // Renders to canvas tracks whether the render pass encoder renders to a canvas.
        // We only want to capture canvas textures if it's been immediatley rendered to,
        // otherwise it will be black. Store the value in the command buffer so we can
        // see it from the submit function.
        Object.defineProperty(result, "__rendersToCanvas", { value: object.__rendersToCanvas, enumerable: false, writable: true });
        // Timed passes are read back when this command buffer is submitted.
        if (object.__timestampPasses) {
          Object.defineProperty(result, "__timestampPasses", { value: object.__timestampPasses, enumerable: false, writable: true });
          object.__timestampPasses = null;
        }
      }

      if (method === "submit") {
        this._frameSubmitCount++;
        if (this._frameSampler) {
          // The frame's last submit is where its GPU latency is measured from.
          this._frameSampler.submitTime = performance.now();
          this._frameSampler.queue = object;
        }
        this._noteSubmit();
        this.disableRecording();

        const timestampReadback = this._queueTimestampReadback(object, args[0]);

        const self = this;

        if (this._captureTextureRequest.size > 0) {
          const commandBuffers = args[0];
          let rendersToCanvas = false;
          for (const commandBuffer of commandBuffers) {
            rendersToCanvas |= !!commandBuffer.__rendersToCanvas;
          }
          this._captureTextureRequest.forEach((tex, textureId) => {
            const id = textureId;
            const mipLevel = tex?.mipLevel ?? 0;
            if (id > 0 || rendersToCanvas) {
              const texture = tex?.texture || self._trackedObjects.get(id)?.deref();
              if (mipLevel === -1) {
                const mipLevelCount = texture.mipLevelCount ?? 1;
                const baseMipLevel = 0;
                for (let mipLevel = baseMipLevel; mipLevel < mipLevelCount; ++mipLevel) {
                  self._captureTextureBuffer(object.__device, null, texture, undefined, mipLevel);
                }
              } else {
                self._captureTextureBuffer(object.__device, null, texture, undefined, mipLevel);
              }
              self._captureTextureRequest.delete(id);
            }
          });
        }

        // Only wait on the GPU when this submit actually has readbacks or temp objects to
        // collect. That is the exception: most submits happen with no capture in flight, and
        // onSubmittedWorkDone costs a GPU-process round trip plus a promise and closure per
        // call, on every submit of every frame. Hand the arrays off rather than copying them
        // so the common path allocates nothing.
        const hasWork = this._captureTempBuffers.length > 0 ||
          this._captureTexturedBuffers.length > 0 ||
          this._toDestroy.length > 0 ||
          timestampReadback !== null;

        if (hasWork) {
          const captureBuffers = this._captureTempBuffers;
          this._captureTempBuffers = [];

          const captureTextures = this._captureTexturedBuffers;
          this._captureTexturedBuffers = [];
          this._captureTextureKeys?.clear();

          const toDestroy = this._toDestroy;
          this._toDestroy = [];

          const pendingCount = captureBuffers.length + captureTextures.length + (timestampReadback ? 1 : 0);
          this._pendingMapCount += pendingCount;

          object.onSubmittedWorkDone().then(() => {
            self.disableRecording();

            if (timestampReadback) {
              self._sendTimestampBuffer(timestampReadback);
            }

            if (captureBuffers.length) {
              self._sendCapturedBuffers(captureBuffers);
            }
            if (captureTextures.length) {
              self._sendCaptureTextureBuffers(captureTextures);
            }
            for (const obj of toDestroy) {
              obj.destroy();
            }
            self.enableRecording();
          }, (error) => {
            // No readback will run (e.g. device lost); release the pending count so
            // saveCaptureData and a deferred device.destroy() don't wait on it.
            console.error(error);
            for (let i = 0; i < pendingCount; ++i) {
              self._pendingMapFinished();
            }
          });
        }

        this.enableRecording();
      }

      if (method === "createShaderModule" ||
          method === "createRenderPipeline" ||
          method === "createComputePipeline" ||
          (method === "createBindGroup" && this._bindGroupErrorScopes)) {
        if (this._errorChecking > 0) {
          this.disableRecording();
          const self = this;
          object.popErrorScope().then((error) => {
            if (error) {
              console.error(error.message);
              const id = result?.__id ?? 0;
              self._postMessage({ "action": Actions.ValidationError, id, "message": error.message, stacktrace });
            }
          });
          this.enableRecording();
        }
      }

      if (method === "end") {
        /*if (this._errorChecking > 0) {
          const device = object.__device;
          if (device) {
            this.disableRecording();
            device.popErrorScope().then((error) => {
              if (error) {
                console.error(error.message);
                self._postMessage({ "action": Actions.ValidationError, "message": error.message, stacktrace });
              }
            });
            this.enableRecording();
          }
        }*/
      }

      let id = undefined;

      // Canvas textures will have a negative id, which is the negative of the context's id.
      if (method === "getCurrentTexture") {
        // object is a GPUCanvasContext
        if (!object.__id) {
          // If the context hasn't been captured yet, do it now.
          this._wrapObject(object);
          this._trackObject(object.__id, object);
        }

        id = -object.__id;
        if (object.__canvasTexture) {
          object.__canvasTexture = new WeakRef(result);
          result.__frameIndex = this._frameIndex;
        } else {
          Object.defineProperty(object, "__canvasTexture", { value: new WeakRef(result), enumerable: false, writable: true });
          Object.defineProperty(result, "__frameIndex", { value: this._frameIndex, enumerable: false, writable: true });
        }
      } else if (method === "createView") {
        if (object.__id < 0) {
          id = object.__id - 0.5;
        }
      }

      // The id test first: it is a property read, and fails for every wrapped object.
      if (object?.__id === undefined && object instanceof GPUDevice) {
        // If we haven't wrapped the object yet, so do it now.
        // Probably the GPUDevice where requestDevice happened
        // before we started recording.
        this._wrapDevice(null, object);

        // This probably means we haven't wrapped the adapter yet, either.
        if (!object.__adapter) {
          // The wrapper will pick up and register the resulting adapter.
          // We don't need the adapter to be a true owner of the device,
          // we're just using it for inspection purposes.
          navigator.gpu.requestAdapter().then((adapter) => {
            Object.defineProperty(object, "__adapter", { value: adapter, enumerable: false, writable: true });
          });
        }
      }

      if (result) {
        // Wrap GPU objects
        if (GPUObjectTypes.has(result.constructor)) {
          this._wrapObject(result, id);
        }

        if (method === "getBindGroupLayout") {
          Object.defineProperty(result, "__pipeline", { value: object, enumerable: false, writable: true });
          Object.defineProperty(result, "__bindGroupIndex", { value: args[0], enumerable: false, writable: true });
        }

        if (method === "createShaderModule" ||
            method === "createRenderPipeline") {
          Object.defineProperty(result, "__descriptor", { value: args[0], enumerable: false, writable: true });
          Object.defineProperty(result, "__device", { value: object, enumerable: false, writable: true });
          this._trackReplaceableObject(result);
        } else if (method === "createRenderBundleEncoder") {
          Object.defineProperty(result, "__descriptor", { value: args[0], enumerable: false, writable: true });
          Object.defineProperty(result, "__device", { value: object, enumerable: false, writable: true });
        } else if (method === "getCurrentTexture") {
          result.__context = object;
          this._trackObject(result.__id, result);
          result.label = "CanvasTexture";
        } else if (method === "createTexture") {
          this._trackObject(result.__id, result);
        } else if (method === "createView" && !id) {
          this._trackObject(result.__id, result);
          Object.defineProperty(result, "__texture", { value: object, enumerable: false, writable: true });
          if (result.__id < 0) {
            result.label = "CanvasTextureView";
          }
        } else if (method === "createBuffer") {
          this._trackObject(result.__id, result);
        } else if (method === "createBindGroup") {
          this._trackObject(result.__id, result);
          Object.defineProperty(result, "__descriptor", { value: args[0], enumerable: false, writable: true });
          this._trackReplaceableObject(result);
          // A bind group is immutable, so which of its entries are canvas texture
          // views is decided here, once. setBindGroup runs thousands of times a
          // frame and used to walk every entry of the descriptor each time to find
          // them; now it reads one property, and only bind groups that reference a
          // canvas texture carry a list to check.
          const canvasViews = this._canvasTextureViewsOf(args[0]);
          if (canvasViews !== null) {
            Object.defineProperty(result, "__canvasViews", { value: canvasViews, enumerable: false, writable: true });
          }
        } else if (method === "setBindGroup") {
          const canvasViews = args[1].__canvasViews;
          if (canvasViews !== undefined) {
            for (let i = 0; i < canvasViews.length; ++i) {
              const texture = canvasViews[i].__texture;
              if (texture.__frameIndex < this._frameIndex) {
                const message = `A BindGroup(${object.__id}) with an expired canvas texture is being used.`;
                this._postMessage({ "action": Actions.ValidationError, id: 0, message, stacktrace });
                break;
              }
            }
          }
        }
      }

      this._recordCommand(object, method, result, args, stacktrace);

      // After _recordCommand, so the pass carries the id of its captured begin*Pass command.
      if ((method === "beginRenderPass" || method === "beginComputePass") &&
          this._captureTimestamps && this._captureFrameRequest && this._canTimePass(object)) {
        this._allocatePassTimestamps(object, args[0]?.timestampWrites, result);
      }
    }

    // Whether a pass begun on this command encoder can get a timestamp slot.
    _canTimePass(commandEncoder) {
      return this._timestampQuerySet !== null &&
          commandEncoder.__device === this._timestampDevice &&
          this._timestampIndex + 1 < this._maxTimestamps;
    }

    // Give a pass a [start, end] slot in _timestampBuffer, tagged with its captured
    // command id. The page's own timestampWrites (or the injected ones) are resolved
    // into the slot when the pass ends; see _resolvePassTimestamps.
    _allocatePassTimestamps(commandEncoder, timestampWrites, pass) {
      const commandId = typeof pass?.__id === "string" ? Number(pass.__id.slice(1)) : NaN;
      if (!timestampWrites || !Number.isInteger(commandId)) {
        return;
      }
      const index = this._timestampIndex;
      this._timestampIndex += 2;
      this._timestampOutstanding++;
      Object.defineProperty(pass, "__timestampCapture", { value: {
        commandEncoder,
        querySet: timestampWrites.querySet,
        begin: timestampWrites.beginningOfPassWriteIndex,
        end: timestampWrites.endOfPassWriteIndex,
        index
      }, enumerable: false, writable: true });
      if (!commandEncoder.__timestampPasses) {
        Object.defineProperty(commandEncoder, "__timestampPasses", { value: [], enumerable: false, writable: true });
      }
      commandEncoder.__timestampPasses.push({ commandId, index, serial: this._captureSerial });
    }

    // Copy a finished pass's timestamps into its slot, before the page can reuse its
    // queries. Resolve offsets must be 256-byte aligned, so resolve into the scratch
    // buffer and copy the 16 bytes into the packed slot.
    _resolvePassTimestamps(capture) {
      const { commandEncoder, querySet, begin, end, index } = capture;
      const dst = index * 8;
      this.disableRecording();
      if (begin !== undefined && end === begin + 1) {
        commandEncoder.resolveQuerySet(querySet, begin, 2, this._timestampScratch, 0);
        commandEncoder.copyBufferToBuffer(this._timestampScratch, 0, this._timestampBuffer, dst, 16);
      } else {
        const queries = [begin, end];
        for (let i = 0; i < 2; i++) {
          if (queries[i] !== undefined) {
            commandEncoder.resolveQuerySet(querySet, queries[i], 1, this._timestampScratch, i * 256);
            commandEncoder.copyBufferToBuffer(this._timestampScratch, i * 256, this._timestampBuffer, dst + i * 8, 8);
          } else {
            // A missing boundary leaves the pass untimed, without changing the page's writes.
            commandEncoder.clearBuffer(this._timestampBuffer, dst + i * 8, 8);
          }
        }
      }
      this.enableRecording();
    }

    // At submit, copy the slots of the timed passes in the submitted command buffers
    // into a readback buffer, then clear those slots so a pass whose resolve never ran
    // (an invalid command buffer) reads back as untimed rather than as older data.
    // Returns { buffer, passes } or null.
    _queueTimestampReadback(queue, commandBuffers) {
      const device = queue.__device;
      if (!this._timestampBuffer || device !== this._timestampDevice || !commandBuffers) {
        return null;
      }
      let passes = null;
      for (const commandBuffer of commandBuffers) {
        const timed = commandBuffer?.__timestampPasses;
        if (timed) {
          commandBuffer.__timestampPasses = null;
          passes ??= [];
          for (const pass of timed) {
            passes.push(pass);
          }
        }
      }
      if (!passes) {
        return null;
      }
      this._timestampOutstanding = Math.max(0, this._timestampOutstanding - passes.length);

      const commandEncoder = device.createCommandEncoder();
      const buffer = device.createBuffer({
        size: passes.length * 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      // One copy per run of consecutive slots; usually the whole submit is one run.
      for (let i = 0; i < passes.length;) {
        let j = i + 1;
        while (j < passes.length && passes[j].index === passes[j - 1].index + 2) {
          j++;
        }
        const offset = passes[i].index * 8;
        const size = (j - i) * 16;
        commandEncoder.copyBufferToBuffer(this._timestampBuffer, offset, buffer, i * 16, size);
        commandEncoder.clearBuffer(this._timestampBuffer, offset, size);
        i = j;
      }
      device.queue.submit([commandEncoder.finish()]);

      if (this._timestampOutstanding === 0) {
        this._timestampIndex = 0;
      }
      return { buffer, passes };
    }

    // The canvas texture views a bind group descriptor references (a view of a
    // getCurrentTexture() texture has a negative id), or null when there are none.
    _canvasTextureViewsOf(descriptor) {
      const entries = descriptor?.entries;
      if (!entries) {
        return null;
      }
      let views = null;
      for (const entry of entries) {
        const resource = entry?.resource;
        if (resource instanceof GPUTextureView && resource.__id < 0) {
          if (views === null) {
            views = [];
          }
          views.push(resource);
        }
      }
      return views;
    }

    // Called when an async GPU method promise is created, allowing the inspector to wrap the result.
    _onAsyncPromise(object, method, args, id, stacktrace) {
      switch (method) {
        case "createRenderPipelineAsync":
          this._sendAddObjectMessage(id, object.__id, "RenderPipeline", this._stringifyDescriptor(args[0]), stacktrace, true);
          break;
        case "createComputePipelineAsync":
          this._sendAddObjectMessage(id, object.__id, "ComputePipeline", this._stringifyDescriptor(args[0]), stacktrace, true);
          break;
        default:
          this._postMethodCall(object, method, args, id, stacktrace);
          break;
      }
    }

    // Called when an async GPU method promise resolves, allowing the inspector to wrap the result.
    _onAsyncResolve(object, method, args, id, result, stacktrace) {
      if (method === "requestAdapter") {
        const adapter = result;
        if (adapter) {
          this._wrapAdapter(result, id, stacktrace);
        }
      } else if (method === "requestDevice") {
        const adapter = object;
        const device = result;
        if (device) {
          this._wrapDevice(adapter, device, id, args, stacktrace);
        }
      } else if (result) {
        this._wrapObject(result, id);
        if (method === "createRenderPipelineAsync" || method === "createComputePipelineAsync") {
          this._retainPipelineReferences(result, args[0]);
        }
        this._postMessage({ action: Actions.ResolveAsyncObject, id: result.__id });
      }
    }

    // Called when an async GPU method's promise rejects. The rejection itself is passed on
    // to the page by the wrapper; here an async pipeline the panel lists as pending is
    // removed, since it will never resolve, and the error is reported against its id.
    _onAsyncReject(object, method, args, id, error, stacktrace) {
      if (method === "createRenderPipelineAsync" || method === "createComputePipelineAsync") {
        const message = error?.message ?? String(error);
        this._postMessage({ "action": Actions.ValidationError, id, message, stacktrace });
        this._postMessage({ "action": Actions.DeleteObject, id });
      }
    }

    // Attach pipeline layout and shader modules to the pipeline so they are kept alive for the
    // lifetime of the pipeline. Otherwise the page dropping its own references to them would
    // collect their wrappers, and the inspector would report them deleted while the pipeline
    // using them is still listed.
    _retainPipelineReferences(pipeline, descriptor) {
      if (!pipeline || !descriptor) {
        return;
      }
      // layout is the string "auto" rather than a GPUPipelineLayout for auto-layout pipelines.
      if (descriptor.layout instanceof GPUPipelineLayout) {
        pipeline.__pipelineLayout = descriptor.layout;
      }
      if (descriptor.vertex?.module) {
        pipeline.__vertexModule = descriptor.vertex.module;
      }
      if (descriptor.fragment?.module) {
        pipeline.__fragmentModule = descriptor.fragment.module;
      }
      if (descriptor.compute?.module) {
        pipeline.__computeModule = descriptor.compute.module;
      }
    }

    // Wrap a GPUAdapter object for inspection.
    _wrapAdapter(adapter, id, stacktrace) {
      this._wrapObject(adapter, id);
      id ??= adapter.__id;
      const self = this;
      // When adapter.info becomes ubuquitous, we can remove the requestAdapterInfo check.
      if (adapter.info) {
        const info = {
          vendor: adapter.info.vendor,
          device: adapter.info.device,
          architecture: adapter.info.architecture,
          subgroupMinSize: adapter.info.subgroupMinSize,
          subgroupMaxSize: adapter.info.subgroupMaxSize,
          description: adapter.info.description,
          features: self._gpuToArray(adapter.features),
          limits: self._gpuToObject(adapter.limits),
          isFallbackAdapter: adapter.info.isFallbackAdapter,
          wgslFeatures: self._gpuToArray(navigator.gpu.wgslLanguageFeatures)
        };
        self._sendAddObjectMessage(id, 0, "Adapter", JSON.stringify(info), stacktrace);
      } else if (adapter.requestAdapterInfo) {
        adapter.requestAdapterInfo().then((infoObj) => {
          const info = {
            vendor: infoObj.vendor,
            architecture: infoObj.architecture,
            device: infoObj.device,
            description: infoObj.description,
            features: self._gpuToArray(adapter.features),
            limits: self._gpuToObject(adapter.limits),
            isFallbackAdapter: adapter.isFallbackAdapter,
            wgslFeatures: self._gpuToArray(navigator.gpu.wgslLanguageFeatures)
          };
          self._sendAddObjectMessage(id, 0, "Adapter", JSON.stringify(info), stacktrace);
        });
      }
    }

    // Wrap a GPUDevice object for inspection.
    _wrapDevice(adapter, device, id, args, stacktrace) {
      if (adapter && adapter.__id === undefined) {
        this._wrapAdapter(adapter, undefined, stacktrace);
      }

      if (device && device.__id === undefined) {
        device.queue.__device = device;

        const self = this;
        device.addEventListener("uncapturederror", (event) => {
          self._postMessage({ "action": Actions.ValidationError, id: 0, "message": event.error.message });
        });

        args ??= [];
        this._wrapObject(device, id);
        const descriptor = args[0] ?? {};
        const deviceId = device.__id;
        const adapterId = adapter?.__id ?? 0;
        descriptor["features"] = this._gpuToArray(device.features);
        descriptor["limits"] = this._gpuToObject(device.limits);
        this._trackObject(deviceId, device);
        this._sendAddObjectMessage(id, adapterId, "Device", JSON.stringify(descriptor), stacktrace);
        Object.defineProperty(device, "__adapter", { value: adapter, enumerable: false, writable: true });

        //this._device = device;
        this._device = new WeakRef(device);
      }
    }

    // Clear the captured frame commands.
    clear() {
      this._frameCaptureCommands.length = 0;
      this._captureFrameCommands.length = 0;
      this._currentFrame = null;
      this._resetCommandIds();
    }

    // Restart captured command ids. Timestamp readbacks carry the serial so ids from
    // an earlier capture are never applied to this one's commands.
    _resetCommandIds() {
      this._commandId = 0;
      this._captureSerial++;
    }

    // Get the next unique object ID.
    getNextId(object) {
      // We don't need unique id's for some types of objects
      // and they get created so frequently they make the ID's
      // grow too quickly.
      // Compared by constructor (these interfaces can't be subclassed into real GPU
      // objects): several of them are created every frame, and four instanceof
      // walks ran for each of them and for every other object.
      const ctor = object?.constructor;
      if (ctor === GPUCommandEncoder ||
          ctor === GPUComputePassEncoder ||
          ctor === GPURenderPassEncoder ||
          ctor === GPUCommandBuffer) {
        return 0;
      }
      return this._objectID++;
    }

    // Warn about potential GPU memory leaks.
    // This is called for buffers that are garbage collected without being explicitly destroyed.
    _memoryLeakWarning(id, object) {
      if (object) {
        const type = object.name;
        const message = `${type} was garbage collected without being explicitly destroyed. These objects should explicitly destroyed to avoid GPU memory leaks.`;
        this._postMessage({ "action": Actions.ValidationError, id: 0, "message": message });
        // Which object it was, so the panel can record where it was created. Sent
        // before the batched DeleteObjects, so the panel still has the object.
        this._postMessage({ "action": Actions.GarbageCollectedLeak, id });
      }
    }

    _isArrayBuffer(obj) {
      return !!obj && (obj instanceof ArrayBuffer ||
        (_SharedArrayBuffer !== null && obj instanceof _SharedArrayBuffer));
    }

    // Is the object a typed array (or DataView), or an ArrayBuffer?
    _isTypedArray(obj) {
      return !!obj && (obj instanceof ArrayBuffer || ArrayBuffer.isView(obj));
    }

    // Is the object a regular array?
    _isArray(obj) {
      return obj && obj.constructor === Array;
    }

    // Duplicate an array, optionally replacing GPU objects with their IDs so it can be serialized
    // for sending to the devtools panel. See utils/descriptor_json.js.
    _duplicateArray(array, replaceGpuObjects) {
      return duplicateArray(array, replaceGpuObjects);
    }

    // Duplicate an object, optionally replacing GPU objects with their IDs so it can be serialized
    // for sending to the devtools panel. See utils/descriptor_json.js.
    _duplicateObject(object, replaceGpuObjects) {
      return duplicateObject(object, replaceGpuObjects);
    }

    // If a shader was overridden with edited code, revert it to the original shader.
    _revertShader(shaderId) {
      const objectMap = this._objectReplacementMap.get(shaderId);
      if (!objectMap) {
        return false;
      }
      const shader = objectMap.object?.deref();
      if (!shader) {
        return false;
      }

      objectMap.replacement = null;

      // Any pipelines that used this shader need to be reverted as well.
      for (const objectRef of this._objectReplacementMap.values()) {
        const pipelineObject = objectRef.object.deref();
        const isRenderPipeline = pipelineObject instanceof GPURenderPipeline;
        const isComputePipeline = pipelineObject instanceof GPUComputePipeline;
        if (isRenderPipeline || isComputePipeline) {
          const descriptor = pipelineObject.__descriptor;

          let found = false;

          if (descriptor.vertex?.module === shader) {
            found = true;
          }
          if (descriptor.fragment?.module === shader) {
            found = true;
          }
          if (descriptor.compute?.module === shader) {
            found = true;
          }

          if (found) {
            objectRef.replacement = null;

            // Any BindGroup that was created with a BindGroupLayout from pipeline.getBindGroupLayout(#)
            // need to be reverted as well.
            for (const objectRef of this._objectReplacementMap.values()) {
              const bindGroup = objectRef.object.deref();
              if (bindGroup instanceof GPUBindGroup) {
                const descriptor = bindGroup.__descriptor;
                let layout = descriptor.layout;
                if (layout instanceof GPUBindGroupLayout) {
                  const parentPipeline = layout.__pipeline;
                  if (parentPipeline === pipelineObject) {
                    objectRef.replacement = null;
                  }
                }
              }
            }
          }
        }
      }
      return true;
    }

    // Replace a shader with a new shader with the given code.
    // This is used for editing shaders live. Returns null when the shader
    // isn't live, or a promise of { errors, pipelines }: the validation errors
    // of the new module and pipelines, and how many pipelines were replaced.
    _compileShader(shaderId, code) {
      const objectMap = this._objectReplacementMap.get(shaderId);
      if (!objectMap) {
        return null;
      }
      const shader = objectMap.object?.deref();
      if (!shader) {
        return null;
      }
      const checks = [];
      let pipelines = 0;

      const device = shader.__device;
      const descriptor = this._duplicateObject(shader.__descriptor);
      descriptor.code = code;

      this.disableRecording();
      this._errorChecking--;
      device.pushErrorScope("validation");
      Object.defineProperty(descriptor, "__replacement", { value: shaderId, enumerable: false, writable: true });
      const newShaderModule = device.createShaderModule(descriptor);
      const self = this;
      checks.push(device.popErrorScope().then((error) => {
        if (error) {
          console.error(error.message);
          const id = shaderId ?? 0;
          self._postMessage({ "action": Actions.ValidationError, id, "message": error.message });
          return error.message;
        }
        return null;
      }));
      this._errorChecking++;
      this.enableRecording();

      objectMap.replacement = newShaderModule;
      // From now on setPipeline/setBindGroup must check for replacements even
      // outside a capture (see CallKind.SetPipeline in gpu_object_wrapper.js).
      this._gpuWrapper.replacementsActive = true;

      // Create replacements for any RenderPipeline that uses shaderId
      for (const objectRef of this._objectReplacementMap.values()) {
        const object = objectRef.object.deref();
        const isRenderPipeline = object instanceof GPURenderPipeline;
        const isComputePipeline = object instanceof GPUComputePipeline;
        if (isRenderPipeline || isComputePipeline) {
          const descriptor = object.__descriptor;

          let found = false;
          let newDescriptor = null;
          let vertexModule = null;
          let fragmentModule = null;
          let computeModule = 0;

          if (descriptor.vertex?.module === shader) {
            vertexModule = shader;
            if (!newDescriptor) {
              newDescriptor = this._duplicateObject(descriptor);
            }
            found = true;
            newDescriptor.vertex.module = newShaderModule;
          }
          if (descriptor.fragment?.module === shader) {
            fragmentModule = shader;
            if (!newDescriptor) {
              newDescriptor = this._duplicateObject(descriptor);
            }
            found = true;
            newDescriptor.fragment.module = newShaderModule;
          }
          if (descriptor.compute?.module === shader) {
            computeModule = shader;
            if (!newDescriptor) {
              newDescriptor = this._duplicateObject(descriptor);
            }
            found = true;
            newDescriptor.compute.module = newShaderModule;
          }

          if (found) {
            this.disableRecording();
            this._errorChecking--;
            Object.defineProperty(newDescriptor, "__replacement", { value: objectRef.id, enumerable: false, writable: true });
            device.pushErrorScope("validation");
            const newPipeline = isRenderPipeline ?
                device.createRenderPipeline(newDescriptor) :
                device.createComputePipeline(newDescriptor);
            const self = this;
            checks.push(device.popErrorScope().then((error) => {
              if (error) {
                console.error(error.message);
                const id = objectRef.id ?? 0;
                self._postMessage({ "action": Actions.ValidationError, id, "message": error.message });
                return error.message;
              }
              return null;
            }));
            this._errorChecking++;
            this.enableRecording();

            objectRef.replacement = newPipeline;
            pipelines++;

            // If any BindGroup was created with a BindGroupLayout from pipeline.getBindGroupLayout(#),
            // We need to recreate those as well.
            for (const bindGroupRef of this._objectReplacementMap.values()) {
              const bindGroup = bindGroupRef.object.deref();
              if (bindGroup instanceof GPUBindGroup) {
                const descriptor = bindGroup.__descriptor;
                let layout = descriptor.layout;
                if (layout instanceof GPUBindGroupLayout) {
                  const parentPipeline = layout.__pipeline;
                  const bindGroupIndex = layout.__bindGroupIndex;
                  if (parentPipeline === object) {
                    layout = objectRef.replacement.getBindGroupLayout(bindGroupIndex);
                    const newBindGroupDescriptor = this._duplicateObject(descriptor);
                    newBindGroupDescriptor.layout = layout;
                    this.disableRecording();
                    Object.defineProperty(newBindGroupDescriptor, "__replacement", { value: bindGroupRef.id, enumerable: false, writable: true });
                    const newBindGroup = device.createBindGroup(newBindGroupDescriptor);
                    this.enableRecording();
                    bindGroupRef.replacement = newBindGroup;
                  }
                }
              }
            }
          }
        }
      }
      return Promise.all(checks).then((errors) => ({ errors: errors.filter((e) => e), pipelines }));
    }

    // The devtools panel has requested a texture to be captured.
    _requestTexture(textureId, mipLevel) {
      // Panel requests are broadcast to the page and every worker; only the context that
      // owns the texture answers. (A canvas texture id is not in _trackedObjects, so
      // without this every context with a canvas would answer.)
      if (contextOfId(textureId) !== _contextIndex) {
        return;
      }
      mipLevel = parseInt(mipLevel || 0) || 0;
      if (textureId < 0) {
        this._captureTextureRequest.set(textureId, null);
      } else {
        const ref = this._trackedObjects.get(textureId);
        const texture = ref?.deref();
        if (texture instanceof GPUTexture) {
          if (texture.__device) {
            this._captureTextureBuffer(texture.__device, null, texture, undefined, mipLevel);
            const captureTextures = [...this._captureTexturedBuffers];
            this._captureTexturedBuffers.length = 0;
            this._captureTextureKeys?.clear();
            const toDestroy = [...this._toDestroy];
            this._toDestroy.length = 0;

            if (captureTextures.length) {
              this._pendingMapCount += captureTextures.length;
              const self = this;
              texture.__device.queue.onSubmittedWorkDone().then(() => {
                self.disableRecording();
                self._sendCaptureTextureBuffers(captureTextures);
                for (const obj of toDestroy) {
                  obj.destroy();
                }
                self.enableRecording();
              });
              return;
            }
          }
          this._captureTextureRequest.set(textureId, { texture, mipLevel });
        }
      }
    }

    // Request a status overlay refresh. Cheap: sets a flag and schedules one flush for the
    // next animation frame, so any number of calls within a frame produce one DOM write.
    _updateStatusMessage() {
      if (!this._inspectingStatusFrame) {
        return;
      }
      this._statusDirty = true;
      this._scheduleStatusFlush();
    }

    _scheduleStatusFlush() {
      if (this._statusFlushScheduled) {
        return;
      }
      this._statusFlushScheduled = true;
      const self = this;
      const flush = () => {
        self._statusFlushScheduled = false;
        self._flushStatusOverlay();
      };
      if (typeof this._nativeRequestAnimationFrame === "function") {
        this._nativeRequestAnimationFrame(flush);
      } else {
        setTimeout(flush, 16);
      }
    }

    // Write the overlay text. Only touches the DOM for parts whose text actually changed,
    // since assigning textContent replaces the text node and invalidates layout even when
    // the string is identical.
    _flushStatusOverlay() {
      if (!this._inspectingStatusFrame || !this._statusDirty) {
        return;
      }
      this._statusDirty = false;

      const frameStatus = `Frame: ${this._frameIndex}`;
      if (frameStatus !== this._lastFrameStatusText) {
        this._lastFrameStatusText = frameStatus;
        this._inspectingStatusFrame.textContent = frameStatus;
      }
      this._updateHud();

      let status = "";

      if (this._captureTexturedBuffers.length > 0) {
        status += `Texture: ${this._captureTexturedBuffers.length} `;
      }

      if (this._mappedTextureBufferCount > 0) {
        status += `Pending Texture Reads: ${this._mappedTextureBufferCount} `;
      }

      if (this._captureBuffersCount) {
        status += `Buffers: ${this._captureBuffersCount} `;
      }

      if (this._mappedBufferCount > 0) {
        status += `Pending Buffer Reads: ${this._mappedBufferCount} `;
      }

      if (status) {
        status = `Capturing: ${status} `;
      }

      let title = "";
      if (this._captureFrameRequest) {
        status = `Recording (click to stop): ${status}`;
        title = "Click to stop recording";
      }

      if (title !== this._lastStatusTitle) {
        this._lastStatusTitle = title;
        this._inspectingStatusText.title = title;
      }
      if (status !== this._lastStatusText) {
        this._lastStatusText = status;
        this._inspectingStatusText.textContent = status;
      }
    }

    // The HUD's numbers and sparkline, at most four times a second: a number
    // that changes every frame can't be read anyway, and each text change is
    // a layout on the page being measured.
    _updateHud() {
      if (!this._hudStats) {
        return;
      }
      const now = performance.now();
      if (now - this._hudLastUpdate < 250) {
        // Come back for the latest values once the interval is up.
        if (!this._hudPending) {
          this._hudPending = true;
          setTimeout(() => {
            this._hudPending = false;
            this._updateHud();
          }, 250 - (now - this._hudLastUpdate));
        }
        return;
      }
      this._hudLastUpdate = now;

      const frameRate = this._hudFrameRate();
      const buffer = frameRate.buffer;
      let text = "";
      if (buffer.length) {
        let min = Infinity;
        let max = 0;
        for (const v of buffer) {
          min = Math.min(min, v);
          max = Math.max(max, v);
        }
        const avg = frameRate.average;
        text = `${(1000 / avg).toFixed(0)} fps${SEP}${avg.toFixed(1)} ms (${min.toFixed(1)}${DASH}${max.toFixed(1)})`;
      }
      if (this._framePaused) {
        text += `${SEP}paused`;
      }
      let html = text;
      if (this._skippedFrameTotal > 0) {
        html += `${SEP}<span style="color: #ff7070;">${this._skippedFrameTotal} dropped</span>`;
      }
      if (html !== this._hudLastHtml) {
        this._hudLastHtml = html;
        this._hudStats.innerHTML = html;
      }
      this._drawHudSparkline(buffer);
    }

    _drawHudSparkline(buffer) {
      const canvas = this._hudSpark;
      const ctx = canvas?.getContext("2d");
      if (!ctx) {
        return;
      }
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      if (!buffer.length) {
        return;
      }
      const refresh = this._refreshPeriod > 0 ? this._refreshPeriod : 1000 / 60;
      // Scale to 3 refreshes so a dropped frame reads as a spike to the top.
      const top = refresh * 3;
      const y = (ms) => h - Math.min(ms / top, 1) * h;
      const step = w / Math.max(1, buffer.length - 1);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(0, y(refresh));
      ctx.lineTo(w, y(refresh));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = "#7fd6ff";
      ctx.lineWidth = 1;
      ctx.beginPath();
      buffer.forEach((ms, i) => {
        const x = i * step;
        if (i === 0) {
          ctx.moveTo(x, y(ms));
        } else {
          ctx.lineTo(x, y(ms));
        }
      });
      ctx.stroke();
    }

    // Update the frame rate overlay. Called for DeltaTime messages forwarded from worker
    // and iframe contexts, so the reported skip total aggregates them too — matching
    // the devtools panel, which sums skips across every context (the worker usually does
    // the actual rendering, so its drops dominate).
    //
    // Worker frame times are kept apart from this context's own: the workers of this page
    // share one rolling average, and workers forwarded from an iframe are keyed by its
    // origin. They used to be pushed into this context's own _frameRate, mixing a
    // worker's frame times with the main thread's, and every worker frame advanced
    // _frameIndex — which also made a canvas texture the main thread got this frame
    // look expired. The HUD shows this context's frame rate when it renders, and a
    // worker's when only workers render (see _hudFrameRate).
    _updateFrameRate(deltaTime, skipped, source) {
      const key = source?.__webgpuInspectorIframeOrigin ?? source?.__webgpuInspectorFrameOrigin ?? "";
      let rate = this._workerFrameRates.get(key);
      if (rate === undefined) {
        rate = new RollingAverage(60);
        this._workerFrameRates.set(key, rate);
      }
      rate.add(deltaTime);
      this._skippedFrameTotal += (skipped || 0);
      if (this._frameRate.buffer.length === 0) {
        // Nothing renders on this thread: the frame counter follows the workers.
        this._frameIndex++;
      }
      if (this._inspectingStatusFrame) {
        this._updateFrameStatus();
      }
    }

    // The frame times the HUD and getFrameStats report: this context's own, or, when it
    // renders nothing (all rendering is in workers), the first worker source's.
    _hudFrameRate() {
      if (this._frameRate.buffer.length > 0) {
        return this._frameRate;
      }
      for (const rate of this._workerFrameRates.values()) {
        if (rate.buffer.length > 0) {
          return rate;
        }
      }
      return this._frameRate;
    }

    // Begin sampling, per rendered frame, the frame interval and the GPU latency:
    // the time from the frame's last queue.submit() to queue.onSubmittedWorkDone()
    // resolving. Neither needs timestamp queries, so both work where per-pass
    // timestamps don't (they overlap on tile-based GPUs). It is not left on:
    // onSubmittedWorkDone costs a GPU-process round trip and a promise per frame.
    // Callers share one sampler (counted); each reads the slots of the frames it
    // waited for. Returns { frames, intervals[], latencies[], pending, listeners }.
    _startFrameSampling() {
      if (!this._frameSampler) {
        this._frameSampler = {
          refs: 0,
          frames: 0,          // rendered frames seen; a frame's slot is its index
          intervals: [],      // slot -> ms since the previous frame's rAF tick
          latencies: [],      // slot -> ms from last submit to work done
          pending: 0,         // latencies not resolved yet
          listeners: new Set(),
          submitTime: 0,
          queue: null
        };
      }
      this._frameSampler.refs++;
      return this._frameSampler;
    }

    _stopFrameSampling() {
      const sampler = this._frameSampler;
      if (sampler && --sampler.refs <= 0) {
        this._frameSampler = null;
      }
    }

    // Called from _frameEnd for each rendered frame while sampling is on.
    _sampleFrame(deltaTime) {
      const sampler = this._frameSampler;
      const slot = sampler.frames++;
      sampler.intervals[slot] = deltaTime > 0 ? deltaTime : undefined;
      const queue = sampler.queue;
      const submitTime = sampler.submitTime;
      sampler.queue = null;
      if (queue && submitTime > 0) {
        sampler.pending++;
        try {
          queue.onSubmittedWorkDone().then(() => {
            sampler.latencies[slot] = performance.now() - submitTime;
            sampler.pending--;
          }, () => {
            sampler.pending--;
          });
        } catch (e) {
          sampler.pending--;
        }
      }
      for (const listener of [...sampler.listeners]) {
        try {
          listener(slot);
        } catch (e) {
          console.error(e);
        }
      }
    }

    // Sample the frame interval and GPU latency of the frames rendered in the next
    // `durationMs`, as { frameIntervalMs, gpuLatencyMs } of { mean, p50, p90,
    // samples } (null when no frame was sampled). Used by the bridge's frameStats.
    measureFrameTimes(durationMs) {
      const sampler = this._startFrameSampling();
      const first = sampler.frames;
      const stats = (values) => {
        const s = summarizeSamples(values);
        return s ? { mean: s.mean, p50: s.median, p90: s.p90, samples: s.n } : null;
      };
      return new Promise((resolve) => {
        setTimeout(() => {
          const last = sampler.frames;
          // The last frames' work may not be done yet; give it a moment.
          const deadline = performance.now() + 500;
          const finish = () => {
            if (sampler.pending > 0 && performance.now() < deadline) {
              setTimeout(finish, 10);
              return;
            }
            this._stopFrameSampling();
            resolve({
              frameIntervalMs: stats(sampler.intervals.slice(first, last)),
              gpuLatencyMs: stats(sampler.latencies.slice(first, last))
            });
          };
          finish();
        }, durationMs);
      });
    }

    // Measure what render passes cost on this device by ablating them on the live
    // page: see src/utils/pass_ablation.js for the method and `options`. The page
    // renders wrong images while it runs and is restored when it ends, fails or
    // is cancelled (options.isCancelled).
    ablatePasses(options) {
      if (!this._gpuWrapper) {
        return Promise.reject(new Error("WebGPU Inspector: call initialize() before ablatePasses()"));
      }
      return runPassAblation({
        wrapper: this._gpuWrapper,
        startSampling: () => this._startFrameSampling(),
        stopSampling: () => this._stopFrameSampling(),
        refreshMs: () => this._refreshPeriod || 0
      }, options);
    }

    // Snapshot of live frame-health metrics. Shared by the capture metadata
    // (frameStats, so a capture carries its CPU/vsync context) and the live bridge
    // frameStats request. GPU time is intentionally absent: per-pass GPU time is only
    // measured during a timestamp capture, and the GPU latency of a frame only while
    // something is sampling it (measureFrameTimes), not continuously.
    getFrameStats() {
      const frameRate = this._hudFrameRate();
      const buf = frameRate.buffer;
      let worst = 0;
      for (let i = 0; i < buf.length; ++i) {
        if (buf[i] > worst) {
          worst = buf[i];
        }
      }
      return {
        frameIndex: this._frameIndex,
        avgFrameMs: frameRate.average,
        worstFrameMs: worst,
        cpuSubmitMs: this._lastCpuTime,
        refreshMs: this._refreshPeriod,
        skippedTotal: this._skippedFrameTotal
      };
    }

    // Request a frame counter refresh; same coalescing as _updateStatusMessage.
    _updateFrameStatus() {
      this._updateStatusMessage();
    }

    // Begin capturing frame data based on the settings passed in _captureData from the devtools panel.
    _initCaptureData() {
      if (this._captureData.frame < 0 || this._gpuFrameIndex >= this._captureData.frame) {
        this._captureMaxBufferSize = this._captureData.maxBufferSize || maxBufferCaptureSize;
        // Devtools-panel captures keep full-resolution textures by default (the
        // texture viewer needs them); only cap if the panel explicitly asks.
        this._captureMaxTextureSize = (typeof this._captureData.maxTextureSize === "number")
          ? this._captureData.maxTextureSize
          : -1;
        this._captureFrameCount = this._captureData.captureFrameCount || captureFrameCount;
        this._captureFrameRequest = true;
        // Stacktraces during frame capture are opt-in: each costs ~16us to capture
        // (see stacktrace.js) and a few thousand per frame also dominates the
        // CaptureFrameCommands payload size.
        // Object creation stacktraces follow the separate "Object Stacktraces"
        // setting and its own wrapper flag, so a capture turns per-command
        // stacktraces on and off without touching that baseline.
        this._gpuWrapper.recordCommandStacktraces = !!this._captureData.captureStacktraces;
        // Profile Passes is opt-in from the panel. The actual per-pass timestampWrites
        // injection happens in _preMethodCall on beginRenderPass/beginComputePass; the
        // device must have been requested with "timestamp-query", which only happens
        // when the adapter exposes it (see the guard around requestDevice).
        this._captureTimestamps = !!this._captureData.captureTimestamps && this._timestampQuerySupported;
        this._timestampIndex = 0;
        this._timestampOutstanding = 0;
        // Only the devtools panel can load a texture later (RequestTexture), so only
        // it may defer static sampled textures. Older panels don't send the flag.
        this._captureLazySampledTextures = !!this._captureData.lazySampledTextures;
        this._resetCaptureTextureState();
        this._captureData = null;
        this._resetCommandIds();
        this._updateStatusMessage();
      }
    }

    // Push a frame delta into the sliding window and periodically re-estimate the
    // display refresh period from it. Called only with sane deltas (> 2ms).
    _recordFrameDelta(deltaTime) {
      this._frameDeltaWindow[this._frameDeltaWindowPos] = deltaTime;
      this._frameDeltaWindowPos = (this._frameDeltaWindowPos + 1) % this._frameDeltaWindow.length;
      if (this._frameDeltaWindowLen < this._frameDeltaWindow.length) {
        this._frameDeltaWindowLen++;
      }
      if (--this._refreshRecalcCountdown <= 0) {
        this._refreshRecalcCountdown = this._refreshRecalcInterval;
        this._refreshPeriod = this._estimateRefreshPeriod();
      }
    }

    // Estimate the display refresh period as the 20th-percentile frame delta over the
    // window: the fast-but-typical frames, ignoring the handful of unusually short ones
    // (VRR, warm-up) that would drag an all-time minimum down. Returns 0 until warmed.
    _estimateRefreshPeriod() {
      const len = this._frameDeltaWindowLen;
      if (len < 10) {
        return this._refreshPeriod; // keep the previous estimate until we have enough data
      }
      const sorted = Array.prototype.slice.call(this._frameDeltaWindow.subarray(0, len));
      sorted.sort((a, b) => a - b);
      return sorted[Math.floor(len * 0.2)];
    }

    // Called before every requestAnimationFrame callback the page registered. A page
    // commonly has several per frame (an engine loop plus a UI or stats loop), so this
    // only prepares per-callback state; frame timing and the frame counter are handled
    // in _frameEnd, and only for callbacks that submitted GPU work.
    _frameStart(time) {
      this._inRafFrame = true; // cleared by _frameEnd; see _noteSubmit
      this._frameSubmitCount = 0;
      // Wall-clock at the top of the app's frame callback. _frameEnd subtracts this to
      // get main-thread submit time (CPU cost of building + issuing the frame's work).
      this._frameCpuStart = performance.now();

      if (time !== this._rafTimestamp) {
        // First callback of a new display frame.
        this._previousRafTimestamp = this._rafTimestamp;
        this._rafTimestamp = time;
        this._rafFrameRendered = false;
      }

      // A capture request arrives as the content script's Capture event (see
      // eventCallback), or, across a reload, through sessionStorage read once at
      // startup. Reading sessionStorage here cost a synchronous storage lookup on
      // every rAF callback of every frame.
      if (this._captureData) {
        this._initCaptureData();
      }

      if (this._captureFrameCount <= 0) {
        this._commandDataCount = 0;
        this._captureFrameCommands.length = 0;
        this._frameRenderPassCount = 0;
      }
    }

    // Hand off the captured frames' command lists as one flat array and reset the
    // per-frame list. Concatenated with a plain loop: `push(...frameCommands)` passes
    // every command as a call argument, and a large frame (tens of thousands of
    // commands) can exceed the engine's argument limit and throw a RangeError,
    // losing the capture.
    _takeFrameCaptureCommands() {
      const frames = this._frameCaptureCommands;
      this._frameCaptureCommands = [];
      // Where each frame starts in the flat list, sent with CaptureFrameResults
      // so a multi-frame capture can be taken apart again.
      this._frameCaptureStarts = [0];
      if (frames.length === 1) {
        return frames[0];
      }
      let total = 0;
      this._frameCaptureStarts = [];
      for (let i = 0; i < frames.length; ++i) {
        this._frameCaptureStarts.push(total);
        total += frames[i].length;
      }
      const commands = new Array(total);
      let n = 0;
      for (let i = 0; i < frames.length; ++i) {
        const frameCommands = frames[i];
        for (let j = 0; j < frameCommands.length; ++j) {
          commands[n++] = frameCommands[j];
        }
      }
      return commands;
    }

    // Send all captured frame commands to the devtools panel.
    _sendCapturedCommands() {
      const maxFrameCount = 2000;
      const commands = this._takeFrameCaptureCommands();

      const batches = Math.ceil(commands.length / maxFrameCount);
      this._postMessage({ "action": Actions.CaptureFrameResults, "frame": this._frameIndex, "serial": this._captureSerial, "count": commands.length, "batches": batches,
        "frameStarts": this._frameCaptureStarts,
        "deferredTextures": this._takeDeferredTextures() });

      for (let i = 0; i < commands.length; i += maxFrameCount) {
        const length = Math.min(maxFrameCount, commands.length - i);
        const batch = this._encodeCommandBatch(commands.slice(i, i + length));
        this._postMessage({
            "action": Actions.CaptureFrameCommands,
            "frame": this._frameIndex - 1,
            "commands": batch.commands,
            "stacktraces": batch.stacktraces,
            "index": i,
            "count": length
          });
      }

      this._resetCommandIds();
      this._captureFrameRequest = false;
      this._gpuWrapper.recordCommandStacktraces = false;
      this._updateStatusMessage();
    }

    // Called after each requestAnimationFrame callback has returned (or, if it returned a
    // Promise, resolved). A callback counts as a rendered frame only if it submitted GPU
    // work: a UI/stats loop that never submits neither contributes a frame-time sample
    // nor closes a captured frame — its commands (e.g. a bind group it created) fold into
    // the frame of the callback that does render. Callbacks that share a rAF timestamp are
    // the same display frame, so only the first submitting one is timed.
    //
    // The frame-time sample is the interval since the previous rAF tick, not since the
    // previous *rendered* frame. A page that renders on demand (or throttles itself) runs
    // its rAF callback every vsync and only sometimes submits; the vsyncs it idled through
    // are not dropped frames and shouldn't read as one huge frame. What does show up is a
    // callback that blocked the main thread across several vsyncs: rAF can't fire while it
    // runs, so the tick interval grows and the excess periods count as dropped.
    _frameEnd(time) {
      this._inRafFrame = false;
      // Main-thread time inside the app's frame callback (build + submit). On the
      // async-callback path (cb returns a Promise) this includes awaited time, so read
      // it as callback wall time.
      const cpuTime = this._frameCpuStart ? performance.now() - this._frameCpuStart : 0;
      const rendered = this._frameSubmitCount > 0;
      if (!rendered) {
        this._updateStatusMessage();
        return;
      }
      this._frameSubmitCount = 0;
      this._lastCpuTime = cpuTime;

      if (!this._rafFrameRendered) {
        this._rafFrameRendered = true;
        let deltaTime = 0;
        if (time === this._rafTimestamp) {
          deltaTime = time - this._previousRafTimestamp;
        } else if (this._lastFrameTime !== 0) {
          // An async callback from an earlier frame resolving after a newer frame started;
          // fall back to the interval between rendered frames.
          deltaTime = time - this._lastFrameTime;
        }
        if (this._frameSampler) {
          this._sampleFrame(this._previousRafTimestamp !== 0 ? deltaTime : 0);
        }
        if (this._previousRafTimestamp !== 0 && deltaTime > 0) {
          this._frameRate.add(deltaTime);

          // A kept frame lands ~1 refresh period after the previous tick and each extra
          // whole period is a dropped frame. The refresh period is estimated as a low
          // percentile of a sliding window of recent deltas (see _estimateRefreshPeriod) —
          // NOT the all-time minimum, which a single sub-period frame (a VRR display, an
          // early light frame) would poison permanently, making every later frame read as a
          // drop. The 2ms floor guards against near-duplicate timestamps.
          let skipped = 0;
          if (deltaTime > 2) {
            this._recordFrameDelta(deltaTime);
            if (this._refreshPeriod > 0) {
              skipped = Math.max(0, Math.round(deltaTime / this._refreshPeriod) - 1);
              this._skippedFrameTotal += skipped;
            }
          }

          this._postMessage({ "action": Actions.DeltaTime, deltaTime, skipped,
            "refresh": this._refreshPeriod, cpuTime });

          // Frame numbering is frozen while a capture is in progress (the capture's
          // frame number refers to the frame it started on).
          if (this._captureFrameCount <= 0) {
            this._frameIndex++;
          }
        }
        this._lastFrameTime = time;
        this._gpuFrameIndex++;
        if (this._inspectingStatusFrame) {
          this._updateFrameStatus();
        }
      }

      // If we're capturing frames, and some commands have been recorded, send them to the devtools panel.
      if (this._captureFrameCommands.length) {
        this._frameCaptureCommands.push(this._captureFrameCommands);
        this._captureFrameCommands = [];
        this._captureFrameCount--;
        // If we're capturing multiple frames, wait until all frames have been captured.
        if (this._captureFrameCount <= 0) {
          this._sendCapturedCommands();
        }
      }

      this._updateStatusMessage();
    }

    // Frame boundaries normally come from the wrapped requestAnimationFrame. A loop driven
    // by setTimeout, or a worker that renders when it gets a message, never runs a rAF
    // callback, so its frames would never end and a capture would never complete. For
    // those, a frame ends at the first idle tick (a setTimeout(0) task) after a
    // queue.submit made outside any rAF callback. Pages that do render from rAF are left
    // alone: a stray submit outside rAF (e.g. from a load callback) mustn't end a frame.
    _noteSubmit() {
      if (this._inRafFrame) {
        this._rafActivityTime = performance.now();
        return;
      }
      if (this._syntheticFrameScheduled || !this._syntheticFramesAllowed()) {
        return;
      }
      this._syntheticFrameScheduled = true;
      setTimeout(() => this._syntheticFrameTick(), 0);
    }

    // Whether frames are inferred from submits: not inside a rAF callback, and no rAF
    // request or rAF-driven submit in the last second. The window starts at load, so an
    // app's setup work before its first rAF callback isn't taken for a frame.
    _syntheticFramesAllowed() {
      return !this._inRafFrame && !this._framePaused && performance.now() - this._rafActivityTime > 1000;
    }

    _syntheticFrameTick() {
      this._syntheticFrameScheduled = false;
      if (this._frameSubmitCount === 0 || !this._syntheticFramesAllowed()) {
        return;
      }
      // _frameEnd times the frame against the timestamp _frameStart saw, so pass it the
      // same one: the frame-to-frame interval is the time between synthetic frame starts.
      this._frameEnd(this._syntheticFrameTime || performance.now());
      this._beginSyntheticFrame();
    }

    _beginSyntheticFrame() {
      const now = performance.now();
      this._syntheticFrameTime = now;
      this._frameStart(now);
      this._inRafFrame = false;
    }

    // A capture request in a context without a rAF loop starts at the next task, so a
    // worker that renders one frame per message captures the frame of its next message.
    _startSyntheticFrameForCapture() {
      if (!this._syntheticFramesAllowed()) {
        return;
      }
      if (this._captureFrameCount > 0 || this._captureFrameRequest) {
        return; // already capturing
      }
      this._beginSyntheticFrame();
    }

    _trackObject(id, object) {
      this._trackedObjects.set(id, new WeakRef(object));
    }

    // Register an object that live shader editing may later swap out (shader
    // modules, pipelines, bind groups). The record lives in
    // _objectReplacementMap, which _compileShader/_revertShader iterate by id,
    // and the same record is stashed on the object so the setPipeline /
    // setBindGroup hot paths can find it with a property read instead of a Map
    // lookup. Both see the same record, so mutating `replacement` through
    // either route is immediately visible to the other.
    _trackReplaceableObject(object) {
      const ref = { id: object.__id, object: new WeakRef(object), replacement: null };
      this._objectReplacementMap.set(object.__id, ref);
      Object.defineProperty(object, "__replacementRef", { value: ref, enumerable: false, writable: true });
    }

    _wrapCanvas(canvas) {
      if (canvas.__id) {
        return;
      }

      Object.defineProperty(canvas, "__id", { value: this.getNextId(canvas), enumerable: false, writable: true });
      this._trackObject(canvas.__id, canvas);

      const self = this;
      const __getContext = canvas.getContext;

      canvas.getContext = function (a1, a2) {
        const result = __getContext.call(canvas, a1, a2);
        if (result instanceof GPUCanvasContext) {
          self._wrapObject(result);
          self._trackObject(result.__id, result);
        }
        return result;
      };
    }

    _wrapObject(object, id) {
      // The object has already been wrapped
      if (!object || object.__id !== undefined) {
        return;
      }

      Object.defineProperty(object, "__id", { value: id ?? this.getNextId(object), enumerable: false, writable: true });

      // Track garbage collected objects. The finalizer needs the class only for the
      // types that warn about leaks or are counted, so only those carry it; every other
      // object holds just its id. This replaced a second per-object Map (id -> class)
      // that existed only to serve the finalizer. The object is its own unregister
      // token so destroy() can drop the registration.
      const objectId = object.__id;
      const ctor = object.constructor;
      // The finalizer only acts on positive ids. Id 0 marks the per-frame transient
      // objects (command encoders, pass encoders, command buffers; see getNextId) and
      // canvas textures and their views get negative ids, so registering those only
      // cost a registry entry and a finalization callback each, several times a frame.
      if (objectId > 0) {
        const held = (ctor === GPUBuffer || ctor === GPUTexture || ctor === GPUDevice || ctor === GPUBindGroup)
          ? { id: objectId, ctor }
          : objectId;
        this._garbageCollectionRegistry.register(object, held, object);
      }

      // Label changes are observed by the prototype accessors installed in
      // _wrapLabelAccessors, so nothing per-object is needed here.

      if (object instanceof GPUDevice) {
        // Automatically wrap the device's queue
        if (object.queue.__id === undefined) {
          this._wrapObject(object.queue);
        }
      }
    }

    // Observe GPUObjectBase.label changes so the panel can show the current label.
    // Done once per GPU interface prototype rather than per object: the previous
    // per-instance accessor cost a defineProperty and two closure allocations for
    // every wrapped object, which on a page creating views or bind groups each
    // frame was a measurable share of the inspector's per-object overhead. The
    // native accessor keeps storing the value; the setter only adds a
    // notification for objects the inspector has assigned an id to.
    _wrapLabelAccessors() {
      const self = this;
      for (const type of GPUObjectTypes) {
        const proto = type?.prototype;
        if (!proto) {
          continue;
        }
        const desc = Object.getOwnPropertyDescriptor(proto, "label");
        if (!desc || typeof desc.get !== "function" || typeof desc.set !== "function") {
          continue; // No label on this interface (GPUAdapter, GPUCanvasContext).
        }
        const nativeGet = desc.get;
        const nativeSet = desc.set;
        try {
          Object.defineProperty(proto, "label", {
            enumerable: desc.enumerable,
            configurable: true,
            get: nativeGet,
            set(label) {
              const id = this.__id;
              if (id === undefined) {
                nativeSet.call(this, label);
                return;
              }
              const previous = nativeGet.call(this);
              nativeSet.call(this, label);
              const current = nativeGet.call(this);
              if (current !== previous) {
                self._postMessage({ "action": Actions.ObjectSetLabel, id, "label": current });
              }
            }
          });
        } catch (e) {
          // Non-configurable in this runtime; labels set after creation just won't be reported.
        }
      }
    }

    _gpuToArray(gpu) {
      const array = [];
      if (gpu) {
        for (const v of gpu) {
          array.push(v);
        }
      }
      return array;
    }

    _gpuToObject(gpu) {
      const obj = {};
      if (gpu) {
        for (const v in gpu) {
          obj[v] = gpu[v];
        }
      }
      return obj;
    }

    // The descriptor as JSON, with GPU objects replaced by { __id, __class }. Serialized in
    // one pass, without the deep copy this used to make first (see descriptor_json.js).
    // Skipped entirely when no panel or local capture will receive the message.
    _stringifyDescriptor(args) {
      if (!this._messagesWanted) {
        return null;
      }
      return stringifyDescriptor(args);
    }

    // Whether a canvas context's current texture matches what was last reported for it
    // (to the current panel). Records the texture's properties when they differ.
    _sameCanvasTexture(context, texture) {
      let last = context.__lastTextureInfo;
      if (last !== undefined &&
          last.epoch === this._panelEpoch &&
          last.width === texture.width &&
          last.height === texture.height &&
          last.depthOrArrayLayers === texture.depthOrArrayLayers &&
          last.mipLevelCount === texture.mipLevelCount &&
          last.sampleCount === texture.sampleCount &&
          last.dimension === texture.dimension &&
          last.format === texture.format &&
          last.usage === texture.usage) {
        return true;
      }
      last = {
        epoch: this._panelEpoch,
        width: texture.width,
        height: texture.height,
        depthOrArrayLayers: texture.depthOrArrayLayers,
        mipLevelCount: texture.mipLevelCount,
        sampleCount: texture.sampleCount,
        dimension: texture.dimension,
        format: texture.format,
        usage: texture.usage
      };
      Object.defineProperty(context, "__lastTextureInfo", { value: last, enumerable: false, writable: true, configurable: true });
      return false;
    }

    // Add what a capture's analyses need to know of a canvas to its context's
    // record: the drawing-buffer size and, for a canvas that is laid out, its CSS
    // size and the device pixel ratio (render resolution = CSS size x DPR x the
    // app's own scale). Only an HTMLCanvasElement has a layout: an OffscreenCanvas
    // has neither clientWidth nor a document, and a worker has no HTMLCanvasElement
    // at all.
    _describeCanvas(canvas, descriptor) {
      if (!canvas) {
        return;
      }
      // Include the canvas element id, if one was set, to help identify which
      // canvas this context belongs to in the inspector panel.
      if (canvas.id) {
        descriptor.canvasId = canvas.id;
      }
      descriptor.width = canvas.width;
      descriptor.height = canvas.height;
      if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
        descriptor.cssWidth = canvas.clientWidth;
        descriptor.cssHeight = canvas.clientHeight;
        if (typeof self.devicePixelRatio === "number") {
          descriptor.devicePixelRatio = self.devicePixelRatio;
        }
      }
    }

    // configure() is usually called once, before the page sizes its canvas, so the
    // size recorded there is often the 300x150 default. While a capture records,
    // re-send the context's record when the canvas no longer matches it.
    _refreshCanvasContext(context) {
      const previous = context.__canvasDescriptor;
      if (!previous || !context.canvas) {
        return;
      }
      const descriptor = { ...previous };
      this._describeCanvas(context.canvas, descriptor);
      let descriptorStr = null;
      try {
        descriptorStr = JSON.stringify(descriptor);
      } catch (e) {
        return;
      }
      if (descriptorStr === context.__canvasDescriptorStr) {
        return;
      }
      context.__canvasDescriptor = descriptor;
      context.__canvasDescriptorStr = descriptorStr;
      this._sendAddObjectMessage(context.__id, context.__device?.__id ?? 0, "CanvasContext", descriptorStr, undefined);
    }

    _sendAddObjectMessage(id, parent, type, descriptor, stacktrace, pending) {
      this._postMessage({ "action": Actions.AddObject, id, parent, type, descriptor, stacktrace, pending });
    }

    _destroyDevice() {
      this._device.deref()?.destroy();
      /*if (this._captureFrameCommands.length) {
        this._sendCapturedCommands();
      }
      this._device = null;
      const id = object.__id;
        object.__destroyed = true;
        // Don't remove canvas textures from the tracked objects, which have negative id's.
        // These are frequently created and destroyed via getCurrentTexture.
        if (id > 0) {
          this._trackedObjects.delete(id);
          this._objectReplacementMap.delete(id);
        }
        if (object instanceof GPUBindGroup) {
          this._bindGroupCount--;
        }
        if (id >= 0) {
          this._captureTextureRequest.delete(id);
          this._postMessage({ "action": Actions.DeleteObject, id });
        }*/
    }

    _recordCommand(object, method, result, args, stacktrace) {
      const parent = object?.__id ?? 0;
      if (method === "destroy") {
        if (object === this._device?.deref()) {
          if (this._captureFrameCommands.length) {
            this._sendCapturedCommands();
          }
          this._device = null;
        }
        const id = object.__id;
        object.__destroyed = true;
        // Don't remove canvas textures from the tracked objects, which have negative id's.
        // These are frequently created and destroyed via getCurrentTexture.
        if (id > 0) {
          this._trackedObjects.delete(id);
          this._objectReplacementMap.delete(id);
          // Explicitly destroyed: the maps are cleaned up here and DeleteObject is sent
          // below, so the finalizer has nothing left to do (and must not emit a leak
          // warning) when the JS wrapper is eventually collected.
          this._garbageCollectionRegistry.unregister(object);
          // Drop the object's own copy of the record too, so a destroyed object
          // stops resolving to a replacement exactly as it did back when the hot
          // paths looked the record up in the map.
          if (object.__replacementRef !== undefined) {
            object.__replacementRef = undefined;
          }
        }
        if (object instanceof GPUBindGroup) {
          this._bindGroupCount--;
        }
        if (id >= 0) {
          this._captureTextureRequest.delete(id);
          this._postMessage({ "action": Actions.DeleteObject, id });
        }
      } else if (method === "createShaderModule") {
        const id = result.__id;
        if (!args[0].__replacement) {
          this._sendAddObjectMessage(id, parent, "ShaderModule", this._stringifyDescriptor(args[0]), stacktrace);
        }
      } else if (method === "createBuffer") {
        const id = result.__id;
        this._sendAddObjectMessage(id, parent, "Buffer", this._stringifyDescriptor(args[0]), stacktrace);
      } else if (method === "createTexture") {
        const id = result.__id;
        this._sendAddObjectMessage(id, parent, "Texture", this._stringifyDescriptor(args[0]), stacktrace);
        result.__device = object;
      } else if (method === "getCurrentTexture") {
        const id = result.__id;
        // The canvas texture keeps the same id (minus the context's) every frame, and the
        // panel and local capture store update their existing record on a re-add. So
        // only report it when what it describes changed (a resize, a reconfigure), when
        // a new panel connected, or while a capture is recording; this used to build and
        // post the same message every frame.
        if (result && this._messagesWanted &&
            (this._captureFrameRequest || !this._sameCanvasTexture(object, result))) {
          const info = {
            size: [result.width, result.height, result.depthOrArrayLayers],
            mipLevelCount: result.mipLevelCount,
            sampleCount: result.sampleCount,
            dimension: result.dimension,
            format: result.format,
            usage: result.usage
          };
          const infoStr = JSON.stringify(info);
          this._sendAddObjectMessage(id, parent, "Texture", infoStr, stacktrace);
        }
        if (this._captureFrameRequest) {
          this._refreshCanvasContext(object);
        }
      } else if (method === "configure" && object instanceof GPUCanvasContext) {
        // Capture the WebGPU canvas context configuration so it can be inspected
        // in the devtools panel. There may be more than one canvas, and configure
        // can be called more than once on a context (e.g. on resize); the devtools
        // side updates the existing entry rather than duplicating it.
        if (object.__id === undefined) {
          this._wrapObject(object);
          this._trackObject(object.__id, object);
        }
        const id = object.__id;
        const descriptor = this._duplicateObject(args[0], true) ?? {};
        this._describeCanvas(object.canvas, descriptor);
        let descriptorStr = null;
        try {
          descriptorStr = JSON.stringify(descriptor);
        } catch (e) {
          console.log(e.message);
        }
        // Kept so a capture can re-send the record when the canvas has changed
        // size since (see _refreshCanvasContext).
        object.__canvasDescriptor = descriptor;
        object.__canvasDescriptorStr = descriptorStr;
        // Parent the configuration to the device it was configured with.
        this._sendAddObjectMessage(id, args[0]?.device?.__id ?? 0, "CanvasContext", descriptorStr, stacktrace);
      } else if (method === "createView") {
        const id = result.__id;
        result.__texture = object;
        const descriptor = this._stringifyDescriptor(args[0]);
        // A view of a canvas texture also reuses one id every frame; as above, report it
        // only when its descriptor (or the panel) changed, or during a capture.
        const context = id < 0 ? object.__context : undefined;
        const last = context?.__lastViewInfo;
        if (context === undefined || this._captureFrameRequest || last === undefined ||
            last.descriptor !== descriptor || last.epoch !== this._panelEpoch) {
          if (context !== undefined && descriptor !== null) {
            Object.defineProperty(context, "__lastViewInfo", { value: { descriptor, epoch: this._panelEpoch },
              enumerable: false, writable: true, configurable: true });
          }
          this._sendAddObjectMessage(id, parent, "TextureView", descriptor, stacktrace);
        }
      } else if (method === "createSampler") {
        const id = result.__id;
        this._sendAddObjectMessage(id, parent, "Sampler", this._stringifyDescriptor(args[0]), stacktrace);
      } else if (method === "createBindGroup") {
        this._bindGroupCount++;
        const id = result.__id;
        result.__descriptor = args[0];
        this._sendAddObjectMessage(id, parent, "BindGroup", this._stringifyDescriptor(args[0]), stacktrace);
      } else if (method === "createBindGroupLayout") {
        const id = result.__id;
       result.__descriptor = args[0];
        this._sendAddObjectMessage(id, parent, "BindGroupLayout", this._stringifyDescriptor(args[0]), stacktrace);
      } else if (method === "createPipelineLayout") {
        const id = result.__id;
        // Hang on to the descriptor so the bind group layouts it references stay alive as long
        // as the pipeline layout does.
        Object.defineProperty(result, "__descriptor", { value: args[0], enumerable: false, writable: true });
        this._sendAddObjectMessage(id, parent, "PipelineLayout", this._stringifyDescriptor(args[0]), stacktrace);
      } else if (method === "createRenderPipeline") {
        const id = result.__id;
        if (!args[0].__replacement) {
          this._sendAddObjectMessage(id, parent, "RenderPipeline", this._stringifyDescriptor(args[0]), stacktrace);
          this._retainPipelineReferences(result, args[0]);
        }
      } else if (method === "createComputePipeline") {
        const id = result.__id;
        if (!args[0].__replacement) {
          this._sendAddObjectMessage(id, parent, "ComputePipeline", this._stringifyDescriptor(args[0]), stacktrace);
          this._retainPipelineReferences(result, args[0]);
        }
      } else if (method === "createCommandEncoder") {
        // We'll need the CommandEncoder's device for capturing textures
        result.__device = object;
      } else if (result instanceof GPURenderBundle) {
        const id = result.__id;
        const desc = object.__descriptor;
        desc.commands = result._commands;
        this._sendAddObjectMessage(id, parent, "RenderBundle", this._stringifyDescriptor(desc), stacktrace);
        delete desc.commands;
      }

      if (this._captureFrameRequest) {
        this._captureCommand(object, method, args, stacktrace, result);
      }
    }

    _captureCommand(object, method, args, stacktrace, result) {
      const commandId = this._commandId++;

      const a = args;
      if (a.length === 1 && a[0] === undefined) {
        a.length = 0;
      }

      if (method === "beginRenderPass" || method === "beginComputePass" ||
          method === "createCommandEncoder" || method === "createRenderPassEncoder" ||
          (method === "finish" && object instanceof GPUCommandEncoder)) {
        Object.defineProperty(result, "__id", { value: `_${commandId}`, enumerable: false, writable: true });
      }

      let newArgs = null;
      if (method === "setBindGroup") {
        newArgs = [];
        const binding = a[0];
        const bindGroup = a[1];
        newArgs.push(binding);
        newArgs.push(bindGroup);

        if (a.length > 2 && a[2]?.length) {
          const dynamicOffsetsData = a[2];
          if (dynamicOffsetsData.length > 0) {
            // Wasm can pass dynamic offsets as a buffer view with offset and size.
            // Convert that to a Uint32Array for easier passing to devtools.
            if (dynamicOffsetsData instanceof Uint32Array && a.length === 5) {
              const dynamicOffsetsDataStart = a[3];
              const dynamicOffsetsDataLength = a[4];
              // If dynamicOffsetsDataLength is 0, then there are no dynamic offsets.
              if (dynamicOffsetsDataLength > 0) {
                const dynamicOffsetsSubData = new Uint32Array(dynamicOffsetsData.buffer, dynamicOffsetsDataStart * 4, dynamicOffsetsDataLength);
                newArgs.push(dynamicOffsetsSubData);
              }
            } else {
              // Normal JS array of dynamic offsets.
              newArgs.push(dynamicOffsetsData);
            }
          }
        }

        const dynamicOffsets = (newArgs.length > 2) ? newArgs[2] : null;

        // Bind groups are immutable, so the static parts of the capture plan (which
        // entries reference buffers/views, sizes, and the dynamic-offset remap) only
        // need to be computed once per bind group. Cache the plan on the bind group.
        const plan = this._getBindGroupCapturePlan(bindGroup);
        if (plan) {
          // Reorder dynamic offsets by binding number once, instead of per-iteration
          // Map/sort/Uint32Array allocations.
          let mappedDynamicOffsets = null;
          if (plan.dynOffsetRemap !== null && dynamicOffsets) {
            const remap = plan.dynOffsetRemap;
            mappedDynamicOffsets = new Uint32Array(remap.length);
            for (let i = 0; i < remap.length; i++) {
              mappedDynamicOffsets[i] = dynamicOffsets[remap[i]];
            }
          }

          const bufferEntries = plan.bufferEntries;
          let dynIdx = 0;
          for (let i = 0; i < bufferEntries.length; i++) {
            const be = bufferEntries[i];
            // Always consume the dynamic offset for this entry, even if the cap
            // or scope filter drops the capture, so later entries stay aligned.
            let offset = be.baseOffset;
            if (be.hasDynamicOffset && mappedDynamicOffsets) {
              offset = mappedDynamicOffsets[dynIdx++];
            }
            this._queueCaptureBuffer(object, commandId, be.entryIndex, be.buffer, offset, be.size);
          }

          const textureViewEntries = plan.textureViewEntries;
          if (textureViewEntries.length > 0) {
            if (!object.__captureTextureViews) {
              object.__captureTextureViews = new Set();
            }
            for (let i = 0; i < textureViewEntries.length; i++) {
              const view = textureViewEntries[i];
              object.__captureTextureViews.add(view);
              // A storage-capable texture bound to a pass may be written by it.
              const texture = view.__texture;
              if (texture && (texture.usage & GPUTextureUsage.STORAGE_BINDING)) {
                this._markTextureWritten(texture);
              }
            }
          }

          if (bufferEntries.length > 0 || textureViewEntries.length > 0) {
            this._updateStatusMessage();
          }
        }
      } else if (method === "writeBuffer") {
        newArgs = [];
        const buffer = a[0];
        const bufferOffset = a[1];
        newArgs.push(buffer);
        newArgs.push(bufferOffset);
        let data = a[2];
        if (a.length > 3) {
          const offset = a[3] ?? 0;
         const size = a[4];
          const buffer = this._isArrayBuffer(data) ? data : data.buffer;
          if (!buffer) {
            // It's a []<number>
          } else if (size > 0) {
            data = new Uint8Array(buffer, offset, size);
          } else if (offset > 0) {
            data = new Uint8Array(buffer, offset);
          }
        }
        // We can't push the actual data to the inspector server, it would be too much data.
        // Instead, we push a description of the data. If we actually want the data, we should
        // push it separately in chunks as an ID'd data block, and then reference that ID here.
        newArgs.push(data);
      } else {
        newArgs = a;
      }

      newArgs = this._processCommandArgs(newArgs);

      this._captureFrameCommands.push({
        "class": object.constructor.name,
        "object": object.__id,
        "result": result?.__id ?? 0,
        commandId,
        method,
        args: newArgs,
        stacktrace
      });

      if (method === "setVertexBuffer") {
        const slot = args[0];
        const buffer = args[1];
        const offset = args[2] ?? 0;
        const size = args[3] ?? (buffer.size - offset);
        this._queueCaptureBuffer(object, commandId, slot, buffer, offset, size);
        this._updateStatusMessage();
      }

      if (method === "setIndexBuffer") {
        object.__indexBuffer = args;
        const buffer = args[0];
        const size = buffer.size;
        this._queueCaptureBuffer(object, commandId, 0, buffer, 0, size);
        this._updateStatusMessage();
      }

      if (method === "drawIndirect" || method === "drawIndexedIndirect" || method === "dispatchWorkgroupsIndirect") {
        const buffer = args[0];
        const offset = 0;
        const size = buffer.size;
        this._queueCaptureBuffer(object, commandId, 0, buffer, offset, size);
        this._updateStatusMessage();
      }

      if (method === "writeTexture") {
        this._markTextureWritten(args[0]?.texture);
      } else if (method === "copyBufferToTexture" || method === "copyTextureToTexture" ||
          method === "copyExternalImageToTexture") {
        this._markTextureWritten(args[1]?.texture);
      }

      if (method === "beginRenderPass") {
        // Attachments to read back when the pass ends, as flat [view, slot] pairs. The
        // slot is the color attachment index, so the readback's passId
        // (renderPassIndex * maxColorAttachments + slot) matches the panel's
        // _getPassId, or depthAttachmentSlot for the depth-stencil attachment.
        const renderPassTextures = [];
        const colorAttachments = args[0]?.colorAttachments;
        if (colorAttachments) {
          for (let i = 0; i < colorAttachments.length; ++i) {
            const attachment = colorAttachments[i];
            if (!attachment) {
              continue;
            }
            const captureTextureView = attachment.resolveTarget ?? attachment.view;
            renderPassTextures.push(captureTextureView, i);
            this._markTextureWritten(attachment.view?.__texture);
            this._markTextureWritten(attachment.resolveTarget?.__texture);
          }
        }
        result.__descriptor = args[0];
        result.__passType = "render";
        result.__passLabel = args[0]?.label || "";
        if (args[0]?.depthStencilAttachment) {
          const attachment = args[0].depthStencilAttachment;
          const captureTextureView = attachment.resolveTarget ?? attachment.view;
          renderPassTextures.push(captureTextureView, depthAttachmentSlot);
          const texture = attachment.view?.__texture;
          const hasStencil = !!TextureFormatInfo[texture?.format]?.hasStencil;
          if (!attachment.depthReadOnly || (hasStencil && !attachment.stencilReadOnly)) {
            this._markTextureWritten(texture);
          }
        }
        if (renderPassTextures.length > 0) {
          result.__captureRenderPassTextures = renderPassTextures;
        }
        result.__commandEncoder = object;
      } else if (method === "beginComputePass") {
        result.__commandEncoder = object;
        result.__passType = "compute";
        result.__passLabel = args[0]?.label || "";
      } else if (method === "end") {
        const commandEncoder = object.__commandEncoder;
        // Scoped capture: when a pass is filtered out, skip its heavy texture
        // payloads too. Buffer payloads were already gated at queue time.
        const captureThisPass = this._matchesCaptureScope(object);
        if (object.__captureBuffers?.length > 0) {
          this._recordCaptureBuffers(commandEncoder, object.__captureBuffers);
          object.__captureBuffers = [];
          this._updateStatusMessage();
        }
        object.__captureBufferRanges = null;

        const renderPassTextures = object.__captureRenderPassTextures;
        if (captureThisPass && renderPassTextures?.length > 0) {
          const passIdBase = this._frameRenderPassCount * maxColorAttachments;
          for (let i = 0; i < renderPassTextures.length; i += 2) {
            const texture = renderPassTextures[i].__texture;
            if (texture) {
              this._captureTextureBuffer(commandEncoder?.__device, commandEncoder, texture, passIdBase + renderPassTextures[i + 1]);
            }
          }
        }
        object.__captureRenderPassTextures = null;

        if (captureThisPass && object.__captureTextureViews?.size > 0) {
          for (const captureTextureView of object.__captureTextureViews) {
            const texture = captureTextureView.__texture;
            if (texture) {
              // Just capture the first mip level of the view for now.
              const mipLevel = captureTextureView.baseMipLevel ?? 0;
              this._captureSampledTexture(commandEncoder?.__device, commandEncoder, texture, mipLevel);
            }
          }
          object.__captureTextureViews.clear();
        }
        object.__commandEncoder = null;
        if (object instanceof GPURenderPassEncoder) {
          this._frameRenderPassCount++;
        }
      }
    }

    _pendingMapFinished() {
      this._pendingMapCount--;
      if (this._pendingMapCount === 0) {
        if (this._hasPendingDeviceDestroy) {
          this._hasPendingDeviceDestroy = false;
          this._destroyDevice();
        }
      }
    }

    _sendCaptureTextureBuffers(buffers) {
      const textures = [];
      for (const textureBuffer of buffers) {
        textures.push(textureBuffer.id);
      }

      let totalChunks = 0;
      for (const textureBuffer of buffers) {
        const size = textureBuffer.tempBuffer.size;
        const numChunks = Math.ceil(size / maxDataChunkSize);
        totalChunks += numChunks;
      }

      this._postMessage({
        "action": Actions.CaptureTextureFrames,
        "chunkCount": totalChunks,
        "count": buffers.length,
        textures });

      for (const textureBuffer of buffers) {
        const { id, tempBuffer, passId, mipLevel, format, width, height, depthOrArrayLayers } = textureBuffer;

        this._mappedTextureBufferCount++;
        const self = this;
        let finished = false;
        const finish = () => {
          if (!finished) {
            finished = true;
            self._pendingMapFinished();
          }
        };
        tempBuffer.mapAsync(GPUMapMode.READ).then(() => {
          self._mappedTextureBufferCount--;
          self._updateStatusMessage();
          let owned;
          self.disableRecording();
          try {
            const mapped = new Uint8Array(tempBuffer.getMappedRange());
            // Own the data so the temp buffer can be destroyed before the chunks are
            // encoded. The stencil conversion already writes into a fresh array, so it
            // needs no further copy; everything else takes exactly one copy out of the
            // mapped range.
            owned = format === "stencil8"
              ? self._stencilBufferToFloatData(mapped, width, height, depthOrArrayLayers)
              : mapped.slice();
            tempBuffer.destroy();
          } finally {
            self.enableRecording();
          }
          // Encoding and posting the chunks makes no WebGPU calls, so it runs with
          // recording enabled, one chunk per task (see _postPayload).
          self._sendTextureData(id, passId, owned, mipLevel, finish);
        }).catch((e) => {
          console.error(e);
          finish();
        });
      }
      this._updateStatusMessage();
    }

    _stencilBufferToFloatData(data, width, height, depthOrArrayLayers) {
      const srcBytesPerRow = (width + 255) & ~0xff;
      const dstBytesPerRow = ((width * 4) + 255) & ~0xff;
      const dst = new Uint8Array(dstBytesPerRow * height * depthOrArrayLayers);
      const dstFloats = new Float32Array(dst.buffer);
      const dstStride = dstBytesPerRow / 4;

      for (let layer = 0; layer < depthOrArrayLayers; ++layer) {
        const srcLayerOffset = layer * srcBytesPerRow * height;
        const dstLayerOffset = layer * dstStride * height;
        for (let y = 0; y < height; ++y) {
          const srcRowOffset = srcLayerOffset + y * srcBytesPerRow;
          const dstRowOffset = dstLayerOffset + y * dstStride;
          for (let x = 0; x < width; ++x) {
            dstFloats[dstRowOffset + x] = data[srcRowOffset + x];
          }
        }
      }

      return dst;
    }

    _sendTextureData(id, passId, data, mipLevel, done) {
      this._postPayload({
        "action": Actions.CaptureTextureData,
        id,
        passId,
        mipLevel
      }, data, done);
    }

    // Run `callback` in a later task. A MessageChannel task rather than setTimeout:
    // timers in a background tab are throttled to once a second (or less), which
    // would stall a multi-chunk payload.
    _queueTask(callback) {
      if (!this._taskChannel) {
        this._taskQueue = [];
        this._taskChannel = new MessageChannel();
        this._taskChannel.port1.onmessage = () => {
          const task = this._taskQueue.shift();
          if (task) {
            task();
          }
        };
      }
      this._taskQueue.push(callback);
      this._taskChannel.port2.postMessage(0);
    }

    // Send a binary payload (buffer pool, texture readback, timestamps). `fields` are
    // the message fields (action and ids); `data` is owned by the caller and is not
    // modified afterward. `done` (optional) runs once every message is posted.
    //
    // The local capture store gets the whole payload as one message carrying the raw
    // bytes, which it may keep as-is (no copy, no base64). The extension's message
    // pipe is JSON-only, so for it the payload is split into maxDataChunkSize chunks,
    // each base64-encoded and posted in its own task, so a large capture's readback
    // doesn't block the page in one long task. In a worker the raw chunk bytes are
    // transferred to the main thread, which base64-encodes them when it relays the
    // message (see the Worker proxy below and webgpu_inspector_worker.js).
    _postPayload(fields, data, done) {
      const size = data.length;
      if (this._localCapture) {
        this._localCapture.processMessage(this._tagMessage({ ...fields, offset: 0, size, index: 0, count: 1, chunk: data }));
      }

      const numChunks = Math.ceil(size / maxDataChunkSize);
      if (!_hasExtension || numChunks === 0) {
        done?.();
        return;
      }

      let index = 0;
      const sendNext = () => {
        try {
          const offset = index * maxDataChunkSize;
          const chunkSize = Math.min(maxDataChunkSize, size - offset);
          this._postPayloadChunk({ ...fields, offset, size, index, count: numChunks },
            data.subarray(offset, offset + chunkSize));
        } catch (e) {
          console.error(e);
        }
        if (++index < numChunks) {
          this._queueTask(sendNext);
        } else {
          done?.();
        }
      };
      sendNext();
    }

    _getTextureUtils(device) {
      if (!device) {
        return null;
      }
      if (!device.__textureUtils) {
        device.__textureUtils = new TextureUtils(device);
      }
      return device.__textureUtils;
    }

    // Send buffer data associated with a command to the inspector server.
    // The data is sent in chunks since the message pipe can't handle very
    // much data at a time.
    // `originalSize` (optional, > 0 only when the buffer was truncated to the
    // capture cap) is the buffer's true byte length, recorded so the export can
    // mark the payload truncated.
    _sendBufferData(commandId, entryIndex, data, originalSize, done) {
      this._postPayload({
        "action": Actions.CaptureBufferData,
        commandId,
        entryIndex,
        originalSize: originalSize || 0
      }, data, done);
    }

    // Send a submit's pass timings as u64 quads [serial, commandId, start, end], so the
    // receiver matches each timing to its pass by id rather than by position.
    _sendTimestampBuffer(readback) {
      const self = this;
      const { buffer, passes } = readback;
      buffer.mapAsync(GPUMapMode.READ).then(() => {
        self.disableRecording();
        const values = new BigInt64Array(buffer.getMappedRange());
        const data = new BigInt64Array(passes.length * 4);
        for (let i = 0; i < passes.length; ++i) {
          data[i * 4] = BigInt(passes[i].serial);
          data[i * 4 + 1] = BigInt(passes[i].commandId);
          data[i * 4 + 2] = values[i * 2];
          data[i * 4 + 3] = values[i * 2 + 1];
        }
        buffer.destroy();
        self._sendBufferData(-1000, -1000, new Uint8Array(data.buffer));
        self.enableRecording();
        self._pendingMapFinished();
      }, (error) => {
        console.error(error);
        self._pendingMapFinished();
      });
    }

    // Buffers associated with a command are recorded and then sent to the inspector server.
    // The data is sent in chunks since the message pipe can't handle very much data at a time.
    // Each entry in `buffers` is a pool: { tempBuffer, ranges: [{commandId, entryIndex, offset, size}] }.
    _sendCapturedBuffers(buffers) {
      if (buffers.length > 0) {
        let totalChunks = 0;
        let totalRanges = 0;
        for (const pool of buffers) {
          totalRanges += pool.ranges.length / 5;
          totalChunks += Math.ceil(pool.tempBuffer.size / maxDataChunkSize);
        }

        this._postMessage({
          "action": Actions.CaptureBuffers,
          "count": totalRanges,
          "chunkCount": totalChunks });
      }

      for (const pool of buffers) {
        const tempBuffer = pool.tempBuffer;
        const ranges = pool.ranges;
        const self = this;
        let finished = false;
        const finish = () => {
          if (!finished) {
            finished = true;
            self._pendingMapFinished();
          }
        };
        this._mappedBufferCount++;
        this._updateStatusMessage();
        tempBuffer.mapAsync(GPUMapMode.READ).then(() => {
          self._mappedBufferCount--;
          self._updateStatusMessage();
          let owned;
          self.disableRecording();
          try {
            // Copy out of the mapped range so we can destroy immediately and don't
            // pin GPU memory while we're encoding chunks.
            owned = new Uint8Array(tempBuffer.getMappedRange()).slice();
            tempBuffer.destroy();
          } finally {
            self.enableRecording();
          }
          self._sendBufferPool(owned, ranges, finish);
        }).catch((error) => {
          console.error(error);
          finish();
        });
      }
    }

    // Send one buffer-capture pool as a single CaptureBufferPool payload. `ranges` is
    // a flat table of [commandId, entryIndex, offset, size, originalSize] records,
    // one per captured (command, entry) pair; `offset`/`size` locate its bytes in the
    // pool. Commands that bound the same buffer range in a pass share one pool range,
    // so the bytes are sent once and receivers alias them.
    _sendBufferPool(bytes, ranges, done) {
      this._postPayload({
        "action": Actions.CaptureBufferPool,
        "poolId": ++this._bufferPoolSerial,
        ranges
      }, bytes, done);
    }

    // Builds (and memoizes) the per-bind-group capture plan: which entries reference
    // buffers (with their static offset/size and whether they consume a dynamic offset)
    // and which reference texture views. Also computes the remap from dynamic-offset
    // input order (positional in the BGL entries) to binding-number order.
    _getBindGroupCapturePlan(bindGroup) {
      if (!bindGroup) {
        return null;
      }
      if (bindGroup.__capturePlan) {
        return bindGroup.__capturePlan;
      }
      const desc = bindGroup.__descriptor;
      if (!desc || !desc.entries) {
        return null;
      }
      const bglEntries = desc.layout?.__descriptor?.entries;

      // Dynamic-offset remap: callers pass dynamic offsets in positional BGL-entry order,
      // but the original code reordered them by binding number before consuming positionally
      // against bindGroupDesc.entries. Preserve that behavior by building a fixed remap.
      let dynOffsetRemap = null;
      if (bglEntries) {
        const dynEntries = []; // [{binding, srcIndex}]
        let srcIndex = 0;
        for (let i = 0; i < bglEntries.length; i++) {
          if (bglEntries[i].buffer?.hasDynamicOffset) {
            dynEntries.push({ binding: parseInt(bglEntries[i].binding), srcIndex: srcIndex++ });
          }
        }
        if (dynEntries.length > 0) {
          dynEntries.sort((a, b) => a.binding - b.binding);
          dynOffsetRemap = new Uint32Array(dynEntries.length);
          for (let i = 0; i < dynEntries.length; i++) {
            dynOffsetRemap[i] = dynEntries[i].srcIndex;
          }
        }
      }

      const bufferEntries = [];
      const textureViewEntries = [];
      for (const entryIndex in desc.entries) {
        const entry = desc.entries[entryIndex];
        const layoutEntry = bglEntries ? bglEntries[entryIndex] : undefined;
        const buffer = entry?.resource?.buffer;
        if (buffer) {
          const baseOffset = entry.resource.offset ?? 0;
          const origSize = entry.resource.size ?? (buffer.size - baseOffset);
          bufferEntries.push({
            entryIndex,
            buffer,
            baseOffset,
            size: alignTo(origSize, 4),
            hasDynamicOffset: layoutEntry?.buffer?.hasDynamicOffset ?? false,
          });
        } else if (entry?.resource instanceof GPUTextureView) {
          textureViewEntries.push(entry.resource);
        }
      }

      const plan = { bufferEntries, textureViewEntries, dynOffsetRemap };
      bindGroup.__capturePlan = plan;
      return plan;
    }

    // Whether the active pass matches the scoped-capture filter. `passObject` is
    // the render/compute pass encoder carrying __passLabel/__passType (set in
    // beginRenderPass/beginComputePass). With no scope set, everything matches.
    _matchesCaptureScope(passObject) {
      const scope = this._captureScope;
      if (!scope) {
        return true;
      }
      if (scope.passType && passObject?.__passType && scope.passType !== passObject.__passType) {
        return false;
      }
      if (scope.passLabelRegex && !scope.passLabelRegex.test(passObject?.__passLabel || "")) {
        return false;
      }
      return true;
    }

    // Single choke point for queuing a buffer slice for capture. Applies the
    // per-capture size cap (truncating to the first `_captureMaxBufferSize`
    // bytes rather than dropping the buffer, so early vertices/indices are still
    // decodable) and the scoped-capture filter. When truncated, the original
    // size is recorded so the export can mark the payload. `passObject` is the
    // encoder the capture is attached to (also used for scope matching).
    _queueCaptureBuffer(passObject, commandId, entryIndex, buffer, offset, size) {
      if (!this._matchesCaptureScope(passObject)) {
        return;
      }
      let capturedSize = size;
      let originalSize = 0;
      const cap = this._captureMaxBufferSize;
      if (cap >= 0 && size > cap) {
        originalSize = size;
        capturedSize = cap;
      }
      if (capturedSize <= 0) {
        return;
      }
      // Copies are encoded when the pass ends, so every capture of the same buffer
      // range within a pass reads the same bytes. Copy each distinct range once and
      // have every command that bound it reference that copy.
      let passRanges = passObject.__captureBufferRanges;
      if (!passRanges) {
        passRanges = new Map();
        passObject.__captureBufferRanges = passRanges;
      }
      let bufferRanges = passRanges.get(buffer);
      if (!bufferRanges) {
        bufferRanges = new Map();
        passRanges.set(buffer, bufferRanges);
      }
      const key = `${offset}:${capturedSize}`;
      let entry = bufferRanges.get(key);
      if (!entry) {
        entry = { buffer, offset, size: capturedSize, refs: [] };
        bufferRanges.set(key, entry);
        if (!passObject.__captureBuffers) {
          passObject.__captureBuffers = [];
        }
        passObject.__captureBuffers.push(entry);
        this._captureBuffersCount++;
      }
      // [commandId, entryIndex, originalSize] per command that bound this range.
      entry.refs.push(commandId, entryIndex, originalSize);
    }

    // Buffers associated with a command are recorded and then sent to the inspector server.
    // The data is copied to one or more pool buffers so that the original buffers can continue
    // to be used by the page, and so a render/compute pass only triggers one mapAsync per pool
    // instead of one per bound buffer. `buffers` holds the pass's distinct ranges (see
    // _queueCaptureBuffer).
    _recordCaptureBuffers(commandEncoder, buffers) {
      const device = commandEncoder?.__device;
      this._captureBuffersCount -= buffers.length;
      if (!device) {
        return;
      }

      // Filter out destroyed buffers; each remaining range gets a 4-byte-aligned slot
      // in a pool buffer.
      const plan = [];
      for (const info of buffers) {
        if (info.buffer.__destroyed) {
          continue;
        }
        info.alignedSize = (info.size + 3) & ~3;
        plan.push(info);
      }

      if (plan.length === 0) {
        return;
      }

      const maxBufferSize = device.limits.maxBufferSize;

      this.disableRecording();
      try {
        // Pack into as few pool buffers as possible while respecting maxBufferSize.
        let poolStart = 0;
        while (poolStart < plan.length) {
          let poolEnd = poolStart;
          let poolSize = 0;
          while (poolEnd < plan.length && poolSize + plan[poolEnd].alignedSize <= maxBufferSize) {
            poolSize += plan[poolEnd].alignedSize;
            poolEnd++;
          }
          if (poolEnd === poolStart) {
            // A single entry is larger than maxBufferSize; skip it. The _captureMaxBufferSize
            // gate in _captureCommand normally prevents this, but be defensive.
            poolStart++;
            continue;
          }

          let poolBuffer = null;
          try {
            poolBuffer = device.createBuffer({
              size: poolSize,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
              label: "BUFFER CAPTURE POOL",
            });
          } catch (e) {
            console.log(e);
            poolStart = poolEnd;
            continue;
          }

          // Flat [commandId, entryIndex, offset, size, originalSize] records.
          const ranges = [];
          let cur = 0;
          for (let i = poolStart; i < poolEnd; i++) {
            const p = plan[i];
            try {
              commandEncoder.copyBufferToBuffer(p.buffer, p.offset, poolBuffer, cur, p.alignedSize);
            } catch (e) {
              console.log(e);
            }
            const refs = p.refs;
            for (let r = 0; r < refs.length; r += 3) {
              ranges.push(refs[r], refs[r + 1], cur, p.size, refs[r + 2]);
            }
            cur += p.alignedSize;
          }

          this._captureTempBuffers.push({ tempBuffer: poolBuffer, ranges });
          poolStart = poolEnd;
        }
      } finally {
        this.enableRecording();
      }
    }

    _isCompatibilityMode(device) {
      const adapter = device?.__adapter;
      if (adapter?.features.has("core-features-and-limits")) {
        if (!device?.features.has("core-features-and-limits")) {
          return true;
        }
      }
      return false;
    }

    // Copy the texture to a buffer so we can send it to the inspector server.
    // The texture data is copied to a buffer now, then after the frame has finished
    // the buffer data is sent to the inspector server.
    _captureTextureBuffer(device, commandEncoder, texture, passId, mipLevel) {
      // can't capture canvas texture
      if (!device) {
        return;
      }

      const doSubmit = !commandEncoder;
      commandEncoder ??= device.createCommandEncoder();

      mipLevel ??= 0;
      passId ??= -1;

      mipLevel = Math.max(Math.min(mipLevel, (texture?.mipLevelCount ?? 1) - 1), 0);

      const id = texture.__id;
      let format = texture.format;
      let formatInfo = format ? TextureFormatInfo[format] : undefined;
      let copyMipLevel = mipLevel;
      if (!formatInfo) { // GPUExternalTexture?
        return;
      }

      // Transient attachments have no memory backing to copy from.
      if (texture.usage & TEXTURE_USAGE_TRANSIENT_ATTACHMENT) {
        return;
      }

      const captureKey = `${id}|${passId}|${mipLevel}`;
      if (this._captureTextureKeys.has(captureKey)) {
        return;
      }
      const sourceTexture = texture;

      if (formatInfo.isDepthStencil && formatInfo.hasDepth) {
        this.disableRecording();
        try {
          const textureUtils = this._getTextureUtils(device);
          // depth24plus texture's can't be copied to a buffer,
          // https://github.com/gpuweb/gpuweb/issues/652,
          // convert it to a float texture.
          texture = textureUtils.copyDepthTexture(texture, "r32float", commandEncoder, mipLevel);
        } catch (e) {
          this.enableRecording();
          console.log(e);
          return;
       }
        this.enableRecording();
        format = texture.format;
        formatInfo = format ? TextureFormatInfo[format] : undefined;
        texture.__id = id;
        copyMipLevel = 0;
        this._toDestroy.push(texture); // Destroy the temp texture at the end of the frame
      } else if (formatInfo.isDepthStencil && formatInfo.hasStencil) {
        // Capture the stencil aspect as stencil8. The format string must also be
        // updated so the mapped-buffer handler knows to convert the stencil bytes
        // to float data (see _stencilBufferToFloatData).
        format = "stencil8";
        formatInfo = TextureFormatInfo["stencil8"];
      } else if (texture.sampleCount > 1) {
        this.disableRecording();
        try {
          const textureUtils = this._getTextureUtils(device);
          texture = textureUtils.copyMultisampledTexture(texture);
          texture.__id = id;
          this._toDestroy.push(texture); // Destroy the temp texture at the end of the frame
        } catch (e) {
          this.enableRecording();
          console.log(e);
          return;
        }
        this.enableRecording();
      }

      const width = (texture.width >> copyMipLevel) || 1;
      const height = (texture.height >> copyMipLevel) || 1;
      const depthOrArrayLayers = texture.depthOrArrayLayers || 1;
      const texelByteSize = formatInfo.bytesPerBlock;
      const bytesPerRow = (width * texelByteSize + 255) & ~0xff;
      const rowsPerImage = height;
      let bufferSize = bytesPerRow * rowsPerImage * depthOrArrayLayers;
      if (!bufferSize || width < formatInfo.blockWidth || height < formatInfo.blockHeight) {
        return;
      }
      // Texture size cap: skip capturing pixels for textures larger than the cap
      // to keep captures light (the texture's descriptor is still recorded). The
      // devtools-panel path leaves this uncapped so the texture viewer works.
      if (this._captureMaxTextureSize >= 0 && bufferSize > this._captureMaxTextureSize) {
        return;
      }
      const copySize = { width, height, depthOrArrayLayers };

      const maxBufferSize = device.limits.maxBufferSize;
      if (bufferSize > maxBufferSize) {
        // Limit layers to fit within the max buffer size
        const maxLayers = Math.max(1, Math.floor(maxBufferSize / (bytesPerRow * rowsPerImage)));
        copySize.depthOrArrayLayers = Math.min(depthOrArrayLayers, maxLayers);
        bufferSize = bytesPerRow * rowsPerImage * copySize.depthOrArrayLayers;
        // If a single layer still exceeds the limit, limit the height
        if (bufferSize > maxBufferSize) {
          const blockHeight = formatInfo.blockHeight || 1;
          const maxRows = Math.max(blockHeight, Math.floor(maxBufferSize / bytesPerRow) & ~(blockHeight - 1));
          copySize.height = Math.min(height, maxRows);
          copySize.depthOrArrayLayers = 1;
          bufferSize = bytesPerRow * copySize.height;
        }
      }

      let tempBuffer = null;
      try {
        this.disableRecording();

        tempBuffer = device.createBuffer({
          size: bufferSize,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });

        const aspect = formatInfo.hasStencil ? "stencil-only" : "all";

        commandEncoder.copyTextureToBuffer(
          { texture, aspect, mipLevel: copyMipLevel },
          { buffer: tempBuffer, bytesPerRow, rowsPerImage: copySize.height },
          copySize
        );

      } catch (e) {
        console.log(e);
      }

      if (doSubmit) {
        device.queue.submit([commandEncoder.finish()]);
      }

      this.enableRecording();

      if (tempBuffer) {
        this._captureTexturedBuffers.push({ id, tempBuffer, width: copySize.width, height: copySize.height, depthOrArrayLayers: copySize.depthOrArrayLayers, format, passId, mipLevel });
        this._captureTextureKeys.add(captureKey);
        if (this._captureFrameRequest) {
          this._markTextureCaptured(sourceTexture, mipLevel);
        }
        this._updateStatusMessage();
      }
    }

    // Assign an id to a large array argument for its `@<id> <Type> <bytes>` placeholder.
    // Nothing is stored: the previous implementation kept every such array in a
    // per-frame list that was never read, pinning the page's typed arrays for the
    // duration of a capture. Consumers of the placeholder only read the type and
    // byte length.
    _addCommandData(data) {
      if (this._captureFrameRequest) {
        return this._commandDataCount++;
      }
      return -1;
    }

    _isHTMLImageElement(object) {
      if (!_window) {
        return false;
      }
      return object instanceof HTMLImageElement ||
        object instanceof HTMLCanvasElement ||
        object instanceof HTMLVideoElement;
    }

    // Convert any objects to a string representation that can be sent to the inspector server.
    _processCommandArgs(object) {
      if (!object || object.constructor === Number || object.constructor === String || object.constructor === Boolean) {
        return object;
      }
      if (object.__id !== undefined) {
        return { "__id": object.__id, "__class": object.constructor.name };
      }
      if (object instanceof ImageBitmap ||
        object instanceof ImageData ||
        object instanceof OffscreenCanvas ||
        object instanceof VideoFrame ||
        this._isHTMLImageElement(object)) {
        return `@-1 ${object.constructor.name} ${object.width} ${object.height}`;
      }
      if (this._isArray(object) || this._isTypedArray(object)) {
        const maxMessageArrayLength = 100;
        if (object.length > maxMessageArrayLength) {
          const id = this._addCommandData(object);
          return `@${id} ${object.constructor.name} ${object.byteLength}`;
        }
        // Indexed loop, not for...in: for...in materializes a string key per element and
        // walks the prototype chain, and this runs for every captured command's arguments.
        const length = object.length || 0;
        const newArray = new Array(length);
        for (let i = 0; i < length; ++i) {
          newArray[i] = this._processCommandArgs(object[i]);
        }
        return newArray;
      }
      if (this._isArrayBuffer(object)) {
        const id = this._addCommandData(object);
        return `@${id} ${object.constructor.name} ${object.byteLength}`;
      }
      if (object instanceof Object) {
        const newObject = {};
        for (const key in object) {
          newObject[key] = this._processCommandArgs(object[key]);
        }
       return newObject;
      }
      return object;
    }
  }

  webgpuInspector = new WebGPUInspector();

  // Expose the inspector instance on the global so a page that loaded
  // webgpu_inspector.js via a script tag (manual injection / CDN) can call
  // initialize(), beginFrameCapture(), endFrameCapture(), saveCaptureData(),
  // or initializeServer() for the Claude Code plugin live bridge.
  try {
    Object.defineProperty(_self, "webgpuInspector", {
      value: webgpuInspector,
      writable: true,
      configurable: true
    });
  } catch (e) {
    _self.webgpuInspector = webgpuInspector;
  }

  // ---------------------------------------------------------------------------
  // Web Worker support.
  //
  // When the DevTools panel's "Inspect Workers" setting is on, the Worker proxy
  // below injects the inspector into every Web Worker the page creates (and,
  // through the injected copy, into workers those workers create). Each injected
  // worker is created from a small `blob:` wrapper script that records the
  // worker's identity (self.__webgpuInspectorWorkerInfo), loads the inspector
  // source from a blob URL shared by all workers, then loads the real script.
  //
  // Inspector messages travel worker -> parent as postMessage({ __WebGPUInspector })
  // and are relayed up to the page, which dispatches them to the content script.
  // Panel messages travel the other way: the page (or a worker) forwards them to its
  // own child workers.
  // ---------------------------------------------------------------------------

  const _URL = URL;
  const _nativeRevokeObjectURL = _URL.revokeObjectURL;

  // An injected worker loads from a `blob:` URL, so it loses the URL of its real
  // script: self.location and relative URLs passed to fetch / importScripts /
  // new URL() / new WebSocket() / new Request() would resolve against the blob.
  // To compensate, the worker resolves relative URLs against its real script URL
  // and reports that URL as its location. None of this is installed on pages or in
  // manually-injected workers.
  const _isInjectedWorker = !_window && _workerInfo !== null && typeof _workerInfo.url === "string";
  const _workerScriptUrl = _isInjectedWorker ? _workerInfo.url : null;

  if (_isInjectedWorker) {
    // The wrapper's blob URL, which is what the worker's location natively reports.
    const _wrapperLocation = _self.location.href;

    // Resolve a possibly-relative URL against the worker's real script URL.
    const _getFixedUrl = (url) => {
      if (typeof url !== "string") {
        return url;
      }
      // A URL that parses standalone already has a scheme (http:, https:,
      // ws:, wss:, blob:, data:, ...). Leave it untouched so an already-
      // absolute URL is never re-encoded or normalized.
      try {
        new _URL(url);
        return url;
      } catch (e) {
        // Not absolute — fall through and resolve it against the base.
      }
      // `new URL(relative, base)` performs RFC-3986 resolution, which handles
      // "/abs", "rel", "./rel", "../rel", "?query" and "#hash". A blob: or data:
      // script URL can't be a base; the URL is then left as is, which fails the same
      // way it would have in the uninjected worker.
      try {
        return new _URL(url, _workerScriptUrl).href;
      } catch (e) {
        return url;
      }
    };

    // Report the real script URL as self.location, so `new URL("x.wasm", self.location)`,
    // `location.href` based path math, etc. see what they would in the uninjected worker.
    try {
      const real = new _URL(_workerScriptUrl);
      const proto = typeof WorkerLocation === "function" ? WorkerLocation.prototype : Object.prototype;
      const location = Object.create(proto);
      for (const key of ["href", "origin", "protocol", "host", "hostname", "port", "pathname", "search", "hash"]) {
        Object.defineProperty(location, key, { value: real[key], enumerable: true });
      }
      Object.defineProperty(location, "toString", { value: () => real.href });
      Object.defineProperty(_self, "location", { get: () => location, enumerable: true, configurable: true });
    } catch (e) {
      // Keep the native location.
    }

    const _origFetch = self.fetch;
    self.fetch = function (input, init) {
      // A Request argument already had its URL fixed when it was constructed
      // (Request is proxied below), so pass it through untouched.
      if (input instanceof Request) {
        return _origFetch(input, init);
      }
      return _origFetch(_getFixedUrl(input), init);
    };

    if (self.importScripts) {
      const _origImportScripts = self.importScripts;
      self.importScripts = function (...args) {
        return _origImportScripts(...args.map(_getFixedUrl));
      };
    }

    URL = new Proxy(URL, {
      construct(target, args, newTarget) {
        if (args.length > 0) {
          if (args.length < 2 || args[1] === undefined) {
            // Only rewrite when the URL is parsed standalone. When a base argument
            // is supplied, resolution is already correct relative to that base.
            args[0] = _getFixedUrl(args[0]);
          } else if (String(args[1]) === _wrapperLocation) {
            // A base captured from the native (blob) location.
            args[1] = _workerScriptUrl;
          }
        }
        return Reflect.construct(target, args, newTarget);
      }
    });

    WebSocket = new Proxy(WebSocket, {
      construct(target, args, newTarget) {
        if (args.length > 0) {
          args[0] = _getFixedUrl(args[0]);
        }
        return Reflect.construct(target, args, newTarget);
      }
    });

    Request = new Proxy(Request, {
      construct(target, args, newTarget) {
        // The first argument may be an existing Request to clone; only a
        // string URL needs to be rewritten.
        if (args.length > 0 && typeof args[0] === "string") {
          args[0] = _getFixedUrl(args[0]);
        }
        return Reflect.construct(target, args, newTarget);
      }
    });

    // Tell the panel when the worker closes itself, so it can drop the worker's objects.
    if (typeof _self.close === "function") {
      const _nativeClose = _self.close;
      _self.close = function () {
        try {
          webgpuInspector._postMessage({ action: Actions.WorkerTerminated, context: _contextIndex });
        } catch (e) {
          // ignore
        }
        return _nativeClose.call(_self);
      };
    }
  }

  // Workers created by this context that the inspector was injected into:
  // { ref: WeakRef<Worker>, index, terminated }. Held weakly: a strong reference
  // would pin every Worker the page ever created for the life of the page.
  const _childWorkers = new Set();

  // Panel requests that act on one object: sent only to the context that owns it.
  const _targetedPanelActions = new Set([
    PanelActions.RequestTexture,
    PanelActions.CompileShader,
    PanelActions.RevertShader
  ]);

  // Forward a message from the panel to this context's child workers.
  function _forwardToChildWorkers(message) {
    if (_childWorkers.size === 0) {
      return;
    }
    // A request for one object goes only toward the context that owns it. An object of a
    // nested worker is owned by a grandchild, whose index this context doesn't know; those
    // are sent to every child and ignored by the contexts that don't own the object.
    let target = -1;
    if (_targetedPanelActions.has(message.action) && typeof message.id === "number") {
      target = contextOfId(message.id);
      if (target === _contextIndex) {
        return;
      }
      let direct = false;
      for (const child of _childWorkers) {
        if (child.index === target) {
          direct = true;
          break;
        }
      }
      if (!direct) {
        target = -1;
      }
    }
    for (const child of _childWorkers) {
      const worker = child.ref.deref();
      if (worker === undefined || child.terminated) {
        _childWorkers.delete(child);
        continue;
      }
      if (target !== -1 && child.index !== target) {
        continue;
      }
      try {
        worker.postMessage({ __WebGPUInspector: message });
      } catch (e) {
        // ignore
      }
    }
  }

  // Relay a message from a child worker toward the panel.
  function _relayFromChildWorker(message) {
    // Tag this message as coming from a worker to enable proper forwarding in iframe contexts.
    message.__webgpuInspectorWorker = true;
    if (_window) {
      // Payload chunks from injected workers arrive as raw bytes; the extension's message
      // pipe is JSON-only, so encode them here. A parent worker passes them up as-is.
      encodeRelayedPayload(message);
      _window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: message }));
    } else {
      _postMessage({ __WebGPUInspector: message });
    }
  }

  // Bundlers' inline-worker helpers create a blob: URL, construct the Worker and revoke the
  // URL right away. The browser resolves the URL when the Worker is constructed, but the
  // injected wrapper loads the original script itself, later, from inside the worker, so it
  // would find the URL revoked. While a worker is loading, a revocation of its script URL is
  // deferred until it has loaded.
  const _deferredRevokes = new Map(); // url -> { pending, revoke }
  let _revokeHookInstalled = false;
  function _deferRevoke(url) {
    if (!_revokeHookInstalled) {
      _revokeHookInstalled = true;
      _URL.revokeObjectURL = function revokeObjectURL(objectUrl) {
        const entry = _deferredRevokes.get(String(objectUrl));
        if (entry) {
          entry.revoke = true;
          return;
        }
        return _nativeRevokeObjectURL.call(_URL, objectUrl);
      };
    }
    let entry = _deferredRevokes.get(url);
    if (!entry) {
      entry = { pending: 0, revoke: false };
      _deferredRevokes.set(url, entry);
    }
    entry.pending++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (--entry.pending <= 0) {
        _deferredRevokes.delete(url);
        if (entry.revoke) {
          _nativeRevokeObjectURL.call(_URL, url);
        }
      }
    };
  }

  // Intercept Worker creation to inject the inspector. Opt-in: the proxy is
  // only installed when the DevTools panel's "Inspect Workers" setting is on
  // (webgpu_inspector_loader.js sets this global before running the inspector),
  // or when a parent injected worker propagated the flag. Otherwise the native
  // Worker global is left untouched and workers run unmodified.
  if (_self.__webgpuInspectorInspectWorkers && typeof Worker === "function") {
    // The inspector source, shared by every worker this context (and its workers) create.
    let inspectorSrcUrl = _workerInfo?.srcUrl ?? null;
    const getInspectorSrcUrl = () => {
      if (!inspectorSrcUrl) {
        const src = `self.__webgpu_src = ${_self.__webgpu_src.toString()};self.__webgpu_src();`;
        inspectorSrcUrl = _URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      }
      return inspectorSrcUrl;
    };

    // A top-level page numbers its workers 1, 2, 3...; contexts that can't know which
    // indices are taken (workers, iframes) pick random ones from a separate range.
    let isTopLevelPage = false;
    try {
      isTopLevelPage = !!_window && _window.parent === _window;
    } catch (e) {
      isTopLevelPage = false;
    }
    let nextSequentialIndex = 1;
    let childCount = 0;
    const randomIndex = () => {
      const a = new Uint32Array(1);
      crypto.getRandomValues(a);
      return a[0] / 4294967296;
    };

    // Injection needs blob: workers and blob: scripts. A Content Security Policy that
    // forbids them makes the injected worker fail to load (asynchronously, so the
    // constructor can't catch it). Policies in <meta> tags are checked up front; a
    // violation reported for any other policy (e.g. an HTTP header) turns injection off
    // for the workers created after it.
    let blobWorkersBlocked = false;
    const cspBlocksInjection = () => {
      if (blobWorkersBlocked) {
        return true;
      }
      if (_document) {
        const policies = [];
        for (const meta of _document.querySelectorAll("meta[http-equiv]")) {
          if (meta.httpEquiv.toLowerCase() === "content-security-policy") {
            policies.push(meta.content);
          }
        }
        if (policies.length && cspBlocksBlobWorkers(policies)) {
          return true;
        }
      }
      return false;
    };
    const cspEventTarget = _document ?? _self;
    cspEventTarget.addEventListener?.("securitypolicyviolation", (event) => {
      if (!blobWorkersBlocked && String(event.blockedURI).startsWith("blob")) {
        blobWorkersBlocked = true;
        console.warn("[WebGPU Inspector] The page's Content Security Policy blocks blob: workers, " +
          "so a worker the inspector injected itself into may have failed to load. Workers created " +
          "from now on will not be inspected; turn off \"Inspect Workers\" to run all workers unmodified.");
      }
    });

    Worker = new Proxy(Worker, {
      construct(target, args, newTarget) {
        // Without the inspector source (e.g. manual injection) there is nothing to inject.
        if (typeof _self.__webgpu_src !== "function" || args.length === 0) {
          return Reflect.construct(target, args, newTarget);
        }
        if (cspBlocksInjection()) {
          if (!blobWorkersBlocked) {
            blobWorkersBlocked = true;
            console.warn("[WebGPU Inspector] Could not inject the inspector into a Worker; it will not be inspected: " +
              "the page's Content Security Policy blocks blob: workers or scripts.");
          }
          return Reflect.construct(target, args, newTarget);
        }

        const options = args[1];
        const isModule = options?.type === "module";
        let wrapperUrl = null;
        let backing = null;
        let scriptUrl = null;
        let index = 0;
        let name = "";
        try {
          // Resolve the script URL the way the Worker constructor would: against the
          // document's base URL on a page, and the worker's real script URL in a worker.
          const base = _document ? _document.baseURI : (_workerScriptUrl ?? _self.location.href);
          scriptUrl = resolveWorkerScriptUrl(args[0], base, _URL);
          if (scriptUrl === null) {
            // Let the native constructor throw its own error.
            return Reflect.construct(target, args, newTarget);
          }

          index = allocateContextIndex(isTopLevelPage, nextSequentialIndex, randomIndex);
          if (index === nextSequentialIndex) {
            nextSequentialIndex++;
          }
          childCount++;
          name = _workerInfo ? `${_workerInfo.name}.${childCount}` : `Worker ${childCount}`;

          const recordStacktraces = webgpuInspector?._gpuWrapper
            ? webgpuInspector._recordObjectStacktraces
            : !!_self.__webgpuInspectorRecordStacktraces;
          const src = buildWorkerWrapperSource({
            info: { index, name, url: scriptUrl, srcUrl: getInspectorSrcUrl() },
            recordStacktraces,
            module: isModule
          });
          wrapperUrl = _URL.createObjectURL(new Blob([src], { type: "text/javascript" }));

          const wrappedArgs = [...args];
          wrappedArgs[0] = wrapperUrl;
          backing = Reflect.construct(target, wrappedArgs, newTarget);
        } catch (e) {
          // A Content Security Policy that blocks blob: workers, Trusted Types, ... Run the
          // worker uninspected rather than break the page.
          if (wrapperUrl) {
            _nativeRevokeObjectURL.call(_URL, wrapperUrl);
          }
          console.warn("[WebGPU Inspector] Could not inject the inspector into a Worker; it will not be inspected.", e);
          return Reflect.construct(target, args, newTarget);
        }

        const child = { ref: new WeakRef(backing), index, terminated: false };
        _childWorkers.add(child);

        // Release the wrapper blob, and a deferred revocation of the script's blob URL,
        // once the worker has loaded its script (or failed to).
        const releaseRevoke = scriptUrl.startsWith("blob:") ? _deferRevoke(scriptUrl) : null;
        let loaded = false;
        let loadTimer = 0;
        const onLoaded = () => {
          if (loaded) {
            return;
          }
          loaded = true;
          clearTimeout(loadTimer);
          _nativeRevokeObjectURL.call(_URL, wrapperUrl);
          if (releaseRevoke) {
            releaseRevoke();
          }
        };
        loadTimer = setTimeout(onLoaded, 30000);
        backing.addEventListener("error", onLoaded);

        // Registered before the page can add its own listeners, so it runs first: inspector
        // traffic is relayed toward the panel and kept from the page's message handlers,
        // including worker.onmessage.
        backing.addEventListener("message", (event) => {
          const data = event.data;
          if (!data || typeof data !== "object") {
            return;
          }
          if (data.__WebGPUInspectorWorkerLoaded) {
            event.stopImmediatePropagation();
            onLoaded();
            return;
          }
          const message = data.__WebGPUInspector;
          if (!message || typeof message !== "object") {
            return;
          }
          event.stopImmediatePropagation();
          if (message.__webgpuInspector) {
            _relayFromChildWorker(message);
          }
        });

        // Tell the panel when the worker is terminated, so it can drop the worker's objects,
        // and stop forwarding panel messages to it.
        const nativeTerminate = backing.terminate;
        Object.defineProperty(backing, "terminate", {
          value: function terminate() {
            const result = nativeTerminate.call(this);
            if (this === backing && !child.terminated) {
              child.terminated = true;
              _childWorkers.delete(child);
              onLoaded();
              webgpuInspector?._postMessage({ action: Actions.WorkerTerminated, context: index });
            }
            return result;
          },
          writable: true,
          configurable: true
        });

        webgpuInspector?._postMessage({
          action: Actions.WorkerCreated,
          context: index,
          parent: _contextIndex,
          name,
          url: scriptUrl
        });

        return backing;
      }
    });

    // Forward panel messages to this page's workers. (A worker forwards to its own
    // children from its message listener; see the WebGPUInspector constructor.)
    if (_window) {
      _window.addEventListener("__WebGPUInspector", (event) => {
        const detail = event.detail;
        // Only forward messages from the panel, not the ones the page or its workers sent.
        if (detail && detail.__webgpuInspector && !detail.__webgpuInspectorPage) {
          _forwardToChildWorkers(detail);
        }
      });
    }
  }
})();
