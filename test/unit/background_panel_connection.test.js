// Unit tests for the panel-connection notifications in src/extension/background.js.
//
// The background tells a tab's page ports whether a DevTools panel port is connected
// (PanelActions.PanelConnection), so the page can stop building messages that would
// only be dropped. These tests drive the background's onConnect handler with fake
// ports.
//
// Run with: node --test "test/unit/*.test.js"

import { test, before, mock } from "node:test";
import assert from "node:assert/strict";
import { Actions, PanelActions } from "../../src/utils/actions.js";

let onConnect = null;

before(async () => {
  globalThis.chrome = {
    runtime: { onConnect: { addListener(f) { onConnect = f; } } }
  };
  await import("../../src/extension/background.js");
});

function fakePort(name, tabId) {
  const port = {
    name,
    sender: name === "webgpu-inspector-page" ? { tab: { id: tabId } } : {},
    sent: [],
    _onMessage: [],
    _onDisconnect: [],
    onMessage: { addListener(f) { port._onMessage.push(f); } },
    onDisconnect: { addListener(f) { port._onDisconnect.push(f); } },
    postMessage(m) { port.sent.push(m); },
    receive(m) { for (const f of port._onMessage) f(m); },
    disconnect() { for (const f of port._onDisconnect) f(); },
  };
  onConnect(port);
  return port;
}

const connectionStates = (port) => port.sent
  .filter((m) => m.action === PanelActions.PanelConnection)
  .map((m) => m.connected);

test("page ports learn when the panel comes and goes", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const tab = 101;
    const page = fakePort("webgpu-inspector-page", tab);
    // No panel yet: reported only after a grace period, so a service-worker restart
    // (both ends reconnect within ~100ms) doesn't switch the page off.
    assert.deepEqual(connectionStates(page), []);
    mock.timers.tick(1000);
    assert.deepEqual(connectionStates(page), [false]);

    const panel = fakePort("webgpu-inspector-panel", tab);
    panel.receive({ action: "webgpu_inspect_panel_ready", tabId: tab });
    assert.deepEqual(connectionStates(page), [false, true]);
    const notice = page.sent.find((m) => m.action === PanelActions.PanelConnection);
    assert.equal(notice.__webgpuInspector, true);

    panel.disconnect();
    assert.deepEqual(connectionStates(page), [false, true, false]);
  } finally {
    mock.timers.reset();
  }
});

test("a page that connects while the panel is open is not told anything", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const tab = 102;
    const panel = fakePort("webgpu-inspector-panel", tab);
    panel.receive({ action: "webgpu_inspect_panel_ready", tabId: tab });
    const page = fakePort("webgpu-inspector-page", tab);
    mock.timers.tick(2000);
    // The page assumes a panel by default, so no message is needed.
    assert.deepEqual(connectionStates(page), []);
  } finally {
    mock.timers.reset();
  }
});

test("the no-panel notice is skipped if a panel arrives within the grace period", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const tab = 103;
    const page = fakePort("webgpu-inspector-page", tab);
    mock.timers.tick(100);
    const panel = fakePort("webgpu-inspector-panel", tab);
    panel.receive({ action: "webgpu_inspect_panel_ready", tabId: tab });
    mock.timers.tick(2000);
    assert.deepEqual(connectionStates(page), [true]);
  } finally {
    mock.timers.reset();
  }
});

test("controls reach idle frames without a page port, with no duplicate port delivery", () => {
  const tab = 108;
  const sent = [];
  chrome.tabs = { sendMessage(id, message, callback) { sent.push([id, message.action]); callback(); } };
  try {
    const panel = fakePort("webgpu-inspector-panel", tab);
    panel.receive({ action: Actions.PanelReady, tabId: tab });
    panel.receive({ action: PanelActions.InitializeInspector, tabId: tab });
    const page = fakePort("webgpu-inspector-page", tab);
    panel.receive({ action: PanelActions.Capture, tabId: tab });
    assert.deepEqual(sent, [[tab, PanelActions.InitializeInspector], [tab, PanelActions.Capture]]);
    assert.equal(page.sent.some(m => m.action === PanelActions.Capture), false);
    panel.disconnect();
    page.disconnect();
  } finally {
    delete chrome.tabs;
  }
});
