/**
 * Shared persistence for DevTools panel settings.
 *
 * Worker injection is on by default in the DevTools panel: the inspector
 * injects itself into Web Workers unless the user turns it off. The setting is
 * stored in localStorage so it survives DevTools being closed and reopened.
 * Both the Inspect panel (Start button) and the Capture panel read it, so a
 * panel-driven page reload always knows whether to inspect workers.
 * @module inspector_settings
 */

const INSPECT_WORKERS_KEY = "webgpu_inspector_inspect_workers";
const OBJECT_STACKTRACES_KEY = "webgpu_inspector_object_stacktraces";
const LAZY_SAMPLED_TEXTURES_KEY = "webgpu_inspector_lazy_sampled_textures";

/**
 * Whether the inspector should inject itself into Web Workers.
 * Defaults to true (enabled) when the user has not changed the setting.
 * @returns {boolean} True if worker inspection is enabled
 */
export function getInspectWorkers() {
  try {
    // Default on: only an explicit "false" disables it.
    return localStorage.getItem(INSPECT_WORKERS_KEY) !== "false";
  } catch (e) {
    return true;
  }
}

/**
 * Persist whether the inspector should inject itself into Web Workers.
 * @param {boolean} enabled - True to enable worker inspection
 */
export function setInspectWorkers(enabled) {
  try {
    localStorage.setItem(INSPECT_WORKERS_KEY, enabled ? "true" : "false");
  } catch (e) {
    // localStorage may be unavailable; the setting just won't persist.
  }
}

/**
 * Whether the inspector should record a creation stacktrace for every GPU
 * object. Defaults to false: capturing a stacktrace costs roughly 16us, so on a
 * page that creates views or bind groups per frame this is the single largest
 * source of inspection overhead. Turn it on when you need to know where an
 * object was created.
 * @returns {boolean} True if object creation stacktraces are enabled
 */
export function getObjectStacktraces() {
  try {
    // Default off: only an explicit "true" enables it.
    return localStorage.getItem(OBJECT_STACKTRACES_KEY) === "true";
  } catch (e) {
    return false;
  }
}

/**
 * Persist whether the inspector should record object creation stacktraces.
 * @param {boolean} enabled - True to enable object creation stacktraces
 */
export function setObjectStacktraces(enabled) {
  try {
    localStorage.setItem(OBJECT_STACKTRACES_KEY, enabled ? "true" : "false");
  } catch (e) {
    // localStorage may be unavailable; the setting just won't persist.
  }
}

/**
 * Whether a DevTools capture defers reading back static sampled textures (ones
 * the frame only samples: not render/storage targets and not written in the
 * frame) until the panel needs them. Defaults to true. Programmatic and plugin
 * captures always read every texture back during the capture.
 * @returns {boolean} True if sampled textures are loaded lazily
 */
export function getLazySampledTextures() {
  try {
    // Default on: only an explicit "false" disables it.
    return localStorage.getItem(LAZY_SAMPLED_TEXTURES_KEY) !== "false";
  } catch (e) {
    return true;
  }
}

/**
 * Persist whether DevTools captures load sampled textures lazily.
 * @param {boolean} enabled - True to defer static sampled texture readback
 */
export function setLazySampledTextures(enabled) {
  try {
    localStorage.setItem(LAZY_SAMPLED_TEXTURES_KEY, enabled ? "true" : "false");
  } catch (e) {
    // localStorage may be unavailable; the setting just won't persist.
  }
}
