/**
 * The background script manages connections between the devtools panel and
 * the content scripts injected into web pages. It forwards messages between
 * these two contexts. The background script is persistent and runs as long
 * as the extension is active. It keeps a record of active connections from
 * tabs to their associated ports.
 * @module background
 */

import { PanelActions } from "../utils/actions.js";

/** Map of tabId to port name to port array */
const connections = new Map();

const PAGE_PORT = "webgpu-inspector-page";
const PANEL_PORT = "webgpu-inspector-panel";

// A page port that registers with no panel present is told so only after this delay.
// After a service-worker restart both ends reconnect within ~100ms of each other, and
// the page should not stop reporting in that gap.
const NO_PANEL_NOTIFY_DELAY_MS = 1000;

/**
 * Tells page ports whether a panel is connected for their tab
 * (PanelActions.PanelConnection). The page uses it to stop building messages while
 * nothing would receive them: everything a page port sends without a panel port is
 * dropped by handleMessage below.
 * @param {chrome.runtime.Port[]} ports - The page ports to notify
 * @param {boolean} connected
 */
function notifyPanelConnection(ports, connected) {
  postMessageToPorts(ports, {
    action: PanelActions.PanelConnection,
    connected,
    __webgpuInspector: true,
    __webgpuInspectorPanel: true
  });
}

/**
 * Called when a port has been registered for a tab: a new panel port announces itself
 * to the tab's pages, and a new page port learns whether a panel is there.
 * @param {chrome.runtime.Port} port
 * @param {number} tabId
 */
function onPortRegistered(port, tabId) {
  const portMap = connections.get(tabId);
  if (!portMap) {
    return;
  }
  if (port.name === PANEL_PORT) {
    if (portMap.has(PAGE_PORT)) {
      notifyPanelConnection(portMap.get(PAGE_PORT), true);
    }
  } else if (port.name === PAGE_PORT && !portMap.has(PANEL_PORT)) {
    setTimeout(() => {
      const current = connections.get(tabId);
      if (current?.get(PAGE_PORT)?.includes(port) && !current.has(PANEL_PORT)) {
        notifyPanelConnection([port], false);
      }
    }, NO_PANEL_NOTIFY_DELAY_MS);
  }
}

/**
 * Called when the last panel port of a tab disconnected (DevTools closed).
 * @param {number} tabId
 */
function onPanelGone(tabId) {
  const pagePorts = connections.get(tabId)?.get(PAGE_PORT);
  if (pagePorts) {
    notifyPanelConnection(pagePorts, false);
  }
}

/**
 * Gets or creates a connection map for a given tab.
 * @param {number} tabId - The tab ID
 * @returns {Map} The port map for the tab
 */
function getOrCreateTabConnection(tabId) {
  if (!connections.has(tabId)) {
    connections.set(tabId, new Map());
  }
  return connections.get(tabId);
}

/**
 * Registers a port for a given tab and sets up disconnect handling.
 * @param {chrome.runtime.Port} port - The port to register
 * @param {number} tabId - The tab ID
 */
function registerPort(port, tabId) {
  const portMap = getOrCreateTabConnection(tabId);

  if (!portMap.has(port.name)) {
    portMap.set(port.name, []);
  }

  const ports = portMap.get(port.name);
  if (!ports.includes(port)) {
    ports.push(port);

    port.onDisconnect.addListener(() => {
      const idx = ports.indexOf(port);
      if (idx !== -1) {
        ports.splice(idx, 1);
      }
      if (ports.length === 0) {
        portMap.delete(port.name);
      }
      if (portMap.size === 0) {
        connections.delete(tabId);
      }
      if (port.name === PANEL_PORT && ports.length === 0) {
        onPanelGone(tabId);
      }
    });
    onPortRegistered(port, tabId);
  }
}

/**
 * Posts a message to multiple ports, catching any errors.
 * @param {chrome.runtime.Port[]} ports - Array of ports to message
 * @param {Object} message - The message to send
 */
function postMessageToPorts(ports, message) {
  ports.forEach((p) => {
    try {
      p.postMessage(message);
    } catch (e) {
      console.error(`[WebGPU Inspector] Failed to post message to port ${p.name}:`, e);
    }
  });
}

/**
 * Handles incoming connections and message routing between panel and page scripts.
 * @param {chrome.runtime.Port} port - The connected port
 */
chrome.runtime.onConnect.addListener((port) => {
  /** @type {Object[]} Queue of messages received before registration */
  const pendingMessages = [];
  /** @type {boolean} Whether the port has been registered */
  let registered = false;

  // Page ports always carry tab info in port.sender, so register them eagerly.
  // Otherwise a service-worker restart can leave the reconnected page port
  // unregistered until the page sends a message — which it normally doesn't do
  // until the panel asks it to. The panel-driven Start command would then have
  // no page port to route to, and the user has to refresh the tab to unstick it.
  if (port.name === "webgpu-inspector-page" && port.sender?.tab?.id !== undefined) {
    registerPort(port, port.sender.tab.id);
    registered = true;
  }

  /**
   * Handles incoming messages, queuing them until registered.
   * @param {Object} message - The incoming message
   */
  port.onMessage.addListener((message) => {
    const tabId = message.tabId !== undefined ? message.tabId : (port.sender?.tab?.id ?? 0);

    if (!registered) {
      pendingMessages.push(message);
      registerPort(port, tabId);
      registered = true;

      while (pendingMessages.length > 0) {
        const pending = pendingMessages.shift();
        const pendingTabId = pending.tabId !== undefined ? pending.tabId : (port.sender?.tab?.id ?? 0);
        handleMessage(port, pendingTabId, pending);
      }
      return;
    }

    handleMessage(port, tabId, message);
  });

  /**
   * Routes a message to the appropriate destination ports.
   * @param {chrome.runtime.Port} port - The source port
   * @param {number} tabId - The tab ID
   * @param {Object} message - The message to route
   */
  function handleMessage(port, tabId, message) {
    const portMap = connections.get(tabId);
    if (!portMap) {
      console.error(`[WebGPU Inspector] No port map found for tab ${tabId}`);
      return;
    }

    // A tab can have idle frames with no open port, including a newly navigated
    // top frame. Wake all frames for session controls. Object traffic stays on
    // the registered ports and does not need a second delivery path.
    if (port.name === PANEL_PORT && chrome.tabs?.sendMessage &&
        [PanelActions.InitializeInspector, PanelActions.InitializeRecorder, PanelActions.Capture,
          PanelActions.RecordFrame, PanelActions.FramePause].includes(message.action)) {
      chrome.tabs.sendMessage(tabId, message, () => {
        // No receiver on restricted URLs or while a document is navigating.
        void chrome.runtime.lastError;
      });
      return;
    }

    if (port.name === "webgpu-inspector-panel" && portMap.has("webgpu-inspector-page")) {
      postMessageToPorts(portMap.get("webgpu-inspector-page"), message);
    }

    if (port.name === "webgpu-inspector-page" && portMap.has("webgpu-inspector-panel")) {
      postMessageToPorts(portMap.get("webgpu-inspector-panel"), message);
    }
  }
});
