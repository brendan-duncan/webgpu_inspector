/**
 * The content script runs in the context of the web page, can send and receive messages
 * to/from the extension background script, and can inject scripts into the web page.
 * We use this to inject the webgpu_inspector_loader.js script into the page context,
 * and register to listen to messages from the background script and forward them to the page,
 * as well as messages from the page to the background script.
 * @module content_script
 */

import { MessagePort } from "../utils/message_port.js";
import { Actions, PanelActions } from "../utils/actions.js";

const webgpuInspectorLoadedKey = "WEBGPU_INSPECTOR_LOADED";
const webgpuRecorderLoadedKey = "WEBGPU_RECORDER_LOADED";
const webgpuInspectorCaptureFrameKey = "WEBGPU_INSPECTOR_CAPTURE_FRAME";
// Tells the injected inspector whether to inject itself into Web Workers.
// Driven by the DevTools panel's "Inspect Workers" setting; off by default.
const webgpuInspectorWorkersKey = "WEBGPU_INSPECTOR_WORKERS";
// Tells the injected inspector whether to record a creation stacktrace for every
// GPU object. Driven by the DevTools panel's "Object Stacktraces" setting; off by
// default because each capture costs ~16us.
const webgpuInspectorStacktracesKey = "WEBGPU_INSPECTOR_STACKTRACES";

/** Reload delay in milliseconds */
const RELOAD_DELAY_MS = 50;

/**
 * True when this content script is running in the top-level frame (not an iframe).
 * Comparing window references is allowed across origins; only property access throws.
 * @returns {boolean}
 */
function isTopFrame() {
  return window === window.top;
}

/**
 * Reloads the page to (re)start the inspector/recorder from the sessionStorage
 * key each frame set above.
 *
 * Only the top frame actually reloads: reloading the top document recreates the
 * entire subframe tree, and every recreated frame's loader auto-starts from its
 * own-origin key. If subframes also self-reloaded, a cross-origin iframe whose
 * timer fired before the top frame's would start, consume (clear) its own-origin
 * key on its load event, and then be recreated key-less by the top reload —
 * leaving that frame permanently un-inspected. Letting only the top frame reload
 * removes that race. Subframes still set their sessionStorage key (above) so they
 * are ready when the top reload recreates them.
 */
function reloadFromTopFrame() {
  if (!isTopFrame()) {
    return;
  }
  setTimeout(function () {
    window.location.reload();
  }, RELOAD_DELAY_MS);
}

/**
 * Checks if the browser is Firefox.
 * @returns {boolean} True if running in Firefox
 */
function isFirefox() {
  return navigator.userAgent.toLowerCase().includes('firefox');
}

/**
 * Checks if the browser is Chrome-based (Chrome, Edge, etc.)
 * @returns {boolean} True if running in a Chromium-based browser
 */
function isChromium() {
  return navigator.userAgent.indexOf("Chrom") !== -1;
}

/**
 * Forwards a valid inspector message to the background script.
 * @param {Object} message - The message to forward
 */
function forwardToBackground(message) {
  if (!message.action || !Actions.values.has(message.action)) {
    return;
  }

  try {
    pagePort().postMessage(message);
  } catch (e) {
    console.error("[WebGPU Inspector] Error sending message from page:", e);
  }
}

/**
 * Forwards a valid inspector/recorder message to the background script.
 * @param {CustomEvent} event - The event containing the message
 */
function handleMessageEvent(event) {
  const message = event.detail;
  if (typeof message !== 'object' || message === null) {
    return;
  }
  forwardToBackground(message);
}

/**
 * Injects a script element into the document.
 * @param {string} name - The id name for the script
 * @param {string} url - The URL of the script
 * @param {Object|null} attributes - Optional attributes to set on the script
 */
function injectScriptNode(name, url, attributes) {
  const script = document.createElement("script");
  script.id = name;
  script.src = url;

  if (attributes) {
    for (const key in attributes) {
      script.setAttribute(key, attributes[key]);
    }
  }

  (document.head || document.documentElement).appendChild(script);
}

// Idle documents need only the control listener. Create the persistent port
// on the first outgoing event so ordinary navigation doesn't wake the worker.
let port = null;
function pagePort() {
  return port ??= new MessagePort("webgpu-inspector-page", 0, handleControl, Actions.PageReady);
}

function handleControl(message) {
  let action = message.action;
  if (!action) {
    return;
  }

  // PanelReady arrives whenever the panel reconnects. It exists to register the
  // panel port in the background; the content script doesn't need to do anything
  // with it.
  if (action === Actions.PanelReady) {
    return;
  }

  if (action === PanelActions.RequestTexture || action === PanelActions.CompileShader || action === PanelActions.RevertShader ||
      action === PanelActions.FramePause || action === PanelActions.PanelConnection) {
    const msg = isFirefox() ? cloneInto(message, document.defaultView) : message;
    window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: msg }));
    return;
  }

  if (action === PanelActions.InitializeRecorder) {
    // Field order: frames%filename%download%recordMode%recordFrame%continuous%output
    // recordFrame is a (possibly empty) comma-joined list of absolute frame indices.
    const recordMode = message.recordMode ?? 0;
    const recordFrame = message.recordFrame ?? "";
    const continuous = message.continuous ? "true" : "false";
    const output = message.output || "html";
    sessionStorage.setItem(webgpuRecorderLoadedKey,
      `${message.frames}%${message.filename}%${message.download}%${recordMode}%${recordFrame}%${continuous}%${output}`);
    reloadFromTopFrame();
    return;
  }

  // On-demand capture trigger for a recorder already running in stateful mode. Forward it to the
  // page as the recorder's "webgpu_recorder_record_frame" event (also picked up by worker recorders).
  if (action === PanelActions.RecordFrame) {
    const detail = { __webgpuRecorder: true, action: "webgpu_recorder_record_frame" };
    if (typeof message.frame === "number") {
      detail.frame = message.frame;
    }
    const msg = isFirefox() ? cloneInto(detail, document.defaultView) : detail;
    window.dispatchEvent(new CustomEvent("__WebGPURecorder", { detail: msg }));
    return;
  }

  // If a capture is requested and either the inspector hasn't been initialized yet or the frame is not -1,
  // we need to initialize the inspector. If the frame is not -1, then a specific frame has been requested
  // to be captured. We need to put this information into the inspector initialization so that it doesn't
  // get lost in the reload.
  let inspectMessage = "true";
  if (action === PanelActions.Capture) {
    const messageString = JSON.stringify(message);
    if (message.frame >= 0) {
      action = PanelActions.InitializeInspector;
      inspectMessage = messageString;
    } else {
      sessionStorage.setItem(webgpuInspectorCaptureFrameKey, messageString);
      const captureMsg = { __webgpuInspector: true, __webgpuInspectorPanel: true, action: PanelActions.Capture,
        data: messageString };
      const msg = isFirefox() ? cloneInto(captureMsg, document.defaultView) : captureMsg;
      window.dispatchEvent(new CustomEvent("__WebGPUInspector", { detail: msg }))
    }
  }
  
  if (action === PanelActions.InitializeInspector) {
    sessionStorage.setItem(webgpuInspectorLoadedKey, inspectMessage);
    // Carry the panel's "Inspect Workers" choice across the reload. Both the
    // Inspect panel (InitializeInspector) and the Capture panel (Capture with
    // a specific frame, which is routed here) set message.inspectWorkers.
    if (message.inspectWorkers) {
      sessionStorage.setItem(webgpuInspectorWorkersKey, "true");
    } else {
      sessionStorage.removeItem(webgpuInspectorWorkersKey);
    }
    // Same for the panel's "Object Stacktraces" choice.
    if (message.objectStacktraces) {
      sessionStorage.setItem(webgpuInspectorStacktracesKey, "true");
    } else {
      sessionStorage.removeItem(webgpuInspectorStacktracesKey);
    }
    reloadFromTopFrame();
  }
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.__webgpuInspector) handleControl(message);
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    port?.reset();
  }
});

// Listen for messages from the page and forward to background script
window.addEventListener("__WebGPUInspector", handleMessageEvent);
window.addEventListener("__WebGPURecorder", handleMessageEvent);

// Fallback for browsers which don't support the "world" property on content_scripts
if (!isChromium() && (navigator.userAgent.indexOf("Safari") !== -1 || isFirefox())) {
  let recordMessage;
  try {
    if (sessionStorage.getItem(webgpuInspectorLoadedKey)) {
      injectScriptNode("__webgpu_inspector", chrome.runtime.getURL("webgpu_inspector_loader.js"));
    }
    recordMessage = sessionStorage.getItem(webgpuRecorderLoadedKey);
  } catch {
    // Opaque frames can deny access to session storage.
  }
  if (recordMessage) {
    const data = recordMessage.split("%");
    const attributes = {
      filename: data[1],
      frames: data[0],
      download: data[2],
      removeUnusedResources: 1,
      messageRecording: 1,
      recordMode: data[3] ?? "0"
    };
    // The recorder parses recordFrame's commas itself; only set it when non-empty.
    if (data[4]) {
      attributes.recordFrame = data[4];
    }
    // The recorder treats the mere presence of the continuous attribute as true, so only set it when on.
    if (data[5] === "true") {
      attributes.continuous = "true";
    }
    if (data[6]) {
      attributes.output = data[6];
    }
    injectScriptNode("__webgpu_recorder", chrome.runtime.getURL("webgpu_recorder_loader.js"), attributes);
  }
}
