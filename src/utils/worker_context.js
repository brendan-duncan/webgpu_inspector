// Helpers for inspecting WebGPU in Web Workers.
//
// Every JavaScript context the inspector runs in (the page, and each Web Worker the
// Worker proxy injects it into) allocates its own GPU object ids. To keep ids globally
// unique for the DevTools panel, each context gets a "context index" (0 for the page,
// non-zero for workers), and its object ids start at contextIndex * ContextIdStride.
// Canvas textures use the negated id of their canvas context and texture views of them
// subtract 0.5, so the context index is recovered from the id's magnitude.
//
// Ids stay exact doubles: the largest is (2^20 - 1) * 2^32 + 2^32 < 2^52, which leaves
// room for the fractional (x.5) canvas texture view ids.

export const ContextIdStride = 2 ** 32;
export const MaxContextIndex = 2 ** 20 - 1;
// Context indices below this are allocated sequentially by a top-level page; workers
// created elsewhere (nested workers, workers in iframes) draw a random index above it.
export const SequentialContextIndexLimit = 4096;

/**
 * The context index an object id belongs to (0 = the page).
 * @param {number} id
 * @returns {number}
 */
export function contextOfId(id) {
  if (typeof id !== "number" || !Number.isFinite(id)) {
    return 0;
  }
  return Math.floor(Math.abs(id) / ContextIdStride);
}

/**
 * The id with the context offset removed, keeping its sign (and any .5 fraction).
 * @param {number} id
 * @returns {number}
 */
export function localObjectId(id) {
  const context = contextOfId(id);
  if (context === 0) {
    return id;
  }
  return id < 0 ? id + context * ContextIdStride : id - context * ContextIdStride;
}

/**
 * Allocate a context index for a new worker.
 * @param {boolean} sequential - true for workers created by a top-level page.
 * @param {number} counter - the next sequential index (used when sequential).
 * @param {function(): number} [random] - returns a float in [0, 1).
 * @returns {number}
 */
export function allocateContextIndex(sequential, counter, random) {
  if (sequential && counter > 0 && counter < SequentialContextIndexLimit) {
    return counter;
  }
  const r = random ? random() : Math.random();
  const span = MaxContextIndex - SequentialContextIndexLimit + 1;
  return SequentialContextIndexLimit + Math.min(span - 1, Math.floor(r * span));
}

/**
 * Resolve the URL a Worker was constructed with to an absolute URL string, the way
 * the Worker constructor would: relative to `base` (the document's base URL on a page,
 * the worker's real script URL in a worker). Returns null if it can't be resolved.
 * @param {string|URL|object} url
 * @param {string} base
 * @param {typeof URL} [URLClass]
 * @returns {string|null}
 */
export function resolveWorkerScriptUrl(url, base, URLClass) {
  const U = URLClass || URL;
  const str = String(url);
  try {
    return new U(str).href;
  } catch (e) {
    // Relative: resolve against the base below.
  }
  try {
    return new U(str, base).href;
  } catch (e) {
    return null;
  }
}

/**
 * The source of the wrapper script an injected worker is created from. It records
 * the worker's identity for the inspector, loads the (shared) inspector source, and
 * then loads the worker's real script.
 *
 * @param {object} options
 * @param {object} options.info - JSON-serializable identity: { index, name, url, srcUrl }.
 * @param {boolean} options.recordStacktraces
 * @param {boolean} options.module - the worker is a module worker.
 * @returns {string}
 */
export function buildWorkerWrapperSource({ info, recordStacktraces, module }) {
  const prelude =
    `self.__webgpuInspectorWorkerInfo = ${JSON.stringify(info)};` +
    `self.__webgpuInspectorInspectWorkers = true;` +
    `self.__webgpuInspectorRecordStacktraces = ${recordStacktraces ? "true" : "false"};` +
    // Captured before the app's script runs, which may replace postMessage.
    `const __wgiPostMessage = self.postMessage.bind(self);` +
    // Tells the parent the worker's script has been loaded, so it can release the
    // wrapper blob URL and any deferred revocation of the script's own blob URL.
    `const __wgiLoaded = () => { try { __wgiPostMessage({ __WebGPUInspectorWorkerLoaded: true }); } catch (e) {} };`;

  if (!module) {
    return prelude +
      `importScripts(${JSON.stringify(info.srcUrl)});` +
      `try { importScripts(${JSON.stringify(info.url)}); } finally { __wgiLoaded(); }`;
  }

  // Use dynamic import rather than a static import. Static `import` is hoisted: the
  // imported modules would evaluate before the prelude above, so the inspector would
  // not know its identity, and the URL proxies it installs would not be in place when
  // the worker's code makes its first request against a relative URL.
  //
  // Messages posted by the parent while the imports are still loading are NOT queued:
  // the worker's port message queue is enabled when the initial evaluation suspends at
  // the first `await`, so those messages fire with no listener and are lost. Apps that
  // post a job to a worker right after constructing it would silently never get a
  // response. So buffer every message that arrives during the imports, registered
  // before the first await, and re-dispatch them once the worker's module has installed
  // its handlers. Once the inspector has loaded, its own listener (registered after the
  // buffer) handles inspector traffic immediately, so the buffer skips those.
  return prelude + `
const __wgiQueuedMessages = [];
const __wgiBufferMessage = (e) => {
  if (self.webgpuInspector && e.data && e.data.__WebGPUInspector) { return; }
  __wgiQueuedMessages.push(e);
};
self.addEventListener("message", __wgiBufferMessage);
try {
  await import(${JSON.stringify(info.srcUrl)});
  await import(${JSON.stringify(info.url)});
} finally {
  self.removeEventListener("message", __wgiBufferMessage);
  __wgiLoaded();
}
for (const e of __wgiQueuedMessages) {
  self.dispatchEvent(new MessageEvent("message", { data: e.data, origin: e.origin, lastEventId: e.lastEventId, ports: [...e.ports] }));
}
__wgiQueuedMessages.length = 0;`;
}

// Directive fallback chains (CSP Level 3): the first directive present governs.
const _workerDirectives = ["worker-src", "child-src", "script-src", "default-src"];
const _scriptDirectives = ["script-src-elem", "script-src", "default-src"];

function _directiveAllowsBlob(directives, chain) {
  for (const name of chain) {
    const sources = directives.get(name);
    if (sources !== undefined) {
      return sources.includes("blob:");
    }
  }
  return true; // not restricted
}

/**
 * Whether Content Security Policies block what an injected worker needs: a worker
 * created from a blob: URL (worker-src) that loads the inspector from a blob: URL
 * (importScripts / import(), script-src).
 * @param {string[]} policies - policy strings, e.g. the content of CSP <meta> tags.
 * @returns {boolean}
 */
export function cspBlocksBlobWorkers(policies) {
  for (const policy of policies) {
    if (typeof policy !== "string") {
      continue;
    }
    const directives = new Map();
    for (const part of policy.split(";")) {
      const tokens = part.trim().split(/\s+/).filter((t) => t.length > 0);
      if (tokens.length === 0) {
        continue;
      }
      const name = tokens[0].toLowerCase();
      if (!directives.has(name)) {
        directives.set(name, tokens.slice(1).map((t) => t.toLowerCase()));
      }
    }
    if (!_directiveAllowsBlob(directives, _workerDirectives) || !_directiveAllowsBlob(directives, _scriptDirectives)) {
      return true;
    }
  }
  return false;
}
