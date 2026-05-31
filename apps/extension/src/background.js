// LocalBridge MV3 service worker.
//
// Internal structure (kept as a single module so the LocalBridge build can
// load it as `service_worker: "src/background.js"`):
//   1. Constants and module state.
//   2. Connection lifecycle: connect / heartbeat / scheduleReconnect / status.
//   3. Popup and side panel message bridge: handlePopupMessage.
//   4. Action registry: dispatchAction (single switch — extension tests assert
//      specific dispatch entries; do not move this without updating the
//      source-text assertions in tests/unit/extension_files.test.ts).
//   5. Action handlers: navigate / snapshot / click / fill / network*, etc.
//   6. CDP plumbing: withDebugger / sendCommand / detach helpers.
import { createTaskGroupManager } from "./task-groups.js";
import {
  buildAccessibilitySnapshot,
  clipFromBoxModel,
  createElementRefStore,
  createFillFunctionDeclaration,
  createKeyEvents,
  isHighRiskClickTarget,
  isSensitiveFillTarget,
  normalizePdfOptions,
  resolveFillValue,
} from "./browser-primitives.js";

const DAEMON_WS = "ws://127.0.0.1:17321/ws";
const DAEMON_HTTP = "http:" + "//127.0.0.1:17321";
const RECONNECT_MS = 1500;
const DEBUGGER_VERSION = "1.3";
const HEARTBEAT_MS = 5_000;
const MAX_NETWORK_BODY_CHARS = 256_000;
const MAX_NETWORK_ENTRIES_PER_TAB = 500;
const BADGE_STATES = {
  ready: { text: "", color: "#16784f", title: "LocalBridge: connected" },
  connecting: { text: "...", color: "#b67519", title: "LocalBridge: connecting" },
  disconnected: { text: "!", color: "#8f1f1f", title: "LocalBridge: disconnected" },
  stopped: { text: "■", color: "#333333", title: "LocalBridge: emergency stop" },
};
const LOCALBRIDGE_CAPABILITIES = [
  "navigate",
  "find_tab",
  "list_tabs",
  "list_links",
  "close_tab",
  "close_session",
  "snapshot",
  "click",
  "fill",
  "mouse_click",
  "key_type",
  "send_keys",
  "evaluate",
  "screenshot",
  "save_as_pdf",
  "upload",
  "network start",
  "network stop",
  "network list",
  "network detail",
];

let socket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let manualDisconnect = false;
const networkLogs = new Map();
const networkTargets = new Map();
const networkListeners = new Map();
const taskGroups = createTaskGroupManager(chrome);
const elementRefs = createElementRefStore();

void connect();
chrome.alarms.create("localbridge-reconnect", { periodInMinutes: 0.1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "localbridge-reconnect" && (!socket || socket.readyState > WebSocket.OPEN)) {
    void connect();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handlePopupMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || "LocalBridge extension request failed" });
    });
  return true;
});

async function connect() {
  const { connectionPaused, pairingSecret } = await chrome.storage.local.get(["connectionPaused", "pairingSecret"]);
  manualDisconnect = Boolean(connectionPaused);
  if (manualDisconnect) {
    await updateStatus("manual_disconnected");
    return;
  }

  if (socket && socket.readyState <= WebSocket.OPEN) {
    return;
  }

  const health = await daemonHealth();
  if (!health) {
    await updateStatus("disconnected");
    scheduleReconnect();
    return;
  }

  if (!canOpenDaemonSocket(health, pairingSecret)) {
    await updateStatus("waiting_for_pairing");
    scheduleReconnect();
    return;
  }

  const activeSocket = new WebSocket(DAEMON_WS);
  socket = activeSocket;
  updateStatus("connecting");

  activeSocket.addEventListener("open", async () => {
    if (activeSocket !== socket) {
      return;
    }
    updateStatus("connected");
  });

  activeSocket.addEventListener("message", async (event) => {
    if (activeSocket !== socket) {
      return;
    }
    const message = safeJsonParse(event.data);
    if (!message) {
      return;
    }
    if (message.type === "auth_required") {
      const { pairingSecret } = await chrome.storage.local.get("pairingSecret");
      sendSocketMessage({ type: "auth", secret: pairingSecret || "" }, activeSocket);
      return;
    }
    if (message.type === "pairing_secret" && message.secret) {
      await chrome.storage.local.set({ pairingSecret: String(message.secret) });
      return;
    }
    if (message.type === "auth_ok") {
      updateStatus("authenticated");
      sendAuthenticatedHello(activeSocket);
      startHeartbeat(activeSocket);
      return;
    }
    if (message.type === "auth_failed") {
      await chrome.storage.local.remove("pairingSecret");
      await updateStatus("waiting_for_pairing");
      closeSocket(activeSocket);
      scheduleReconnect();
      return;
    }
    if (!message.id || !message.action) {
      return;
    }

    const result = await dispatchAction(message.action, message.args || {}, message.session);
    sendSocketMessage({ id: message.id, result }, activeSocket);
  });

  activeSocket.addEventListener("close", () => {
    if (activeSocket !== socket) {
      return;
    }
    socket = null;
    stopHeartbeat();
    if (manualDisconnect) {
      updateStatus("manual_disconnected");
      return;
    }
    updateStatus("disconnected");
    scheduleReconnect();
  });

  activeSocket.addEventListener("error", () => {
    if (activeSocket !== socket) {
      return;
    }
    socket = null;
    stopHeartbeat();
    if (manualDisconnect) {
      updateStatus("manual_disconnected");
      return;
    }
    updateStatus("error");
    scheduleReconnect();
  });
}

function sendAuthenticatedHello(targetSocket = socket) {
  sendSocketMessage({
    type: "hello",
    version: chrome.runtime.getManifest().version,
    capabilities: LOCALBRIDGE_CAPABILITIES,
  }, targetSocket);
}

function startHeartbeat(targetSocket = socket) {
  stopHeartbeat();
  sendSocketMessage({ type: "heartbeat" }, targetSocket);
  heartbeatTimer = setInterval(() => {
    sendSocketMessage({ type: "heartbeat" }, targetSocket);
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function sendSocketMessage(message, targetSocket = socket) {
  if (!targetSocket || targetSocket !== socket || targetSocket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    targetSocket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function closeSocket(targetSocket = socket) {
  if (!targetSocket) {
    return;
  }
  if (targetSocket === socket) {
    socket = null;
  }
  try {
    if (targetSocket.readyState === WebSocket.CONNECTING || targetSocket.readyState === WebSocket.OPEN) {
      targetSocket.close();
    }
  } catch {
    /* ignore close races */
  }
}

function safeJsonParse(value) {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function scheduleReconnect() {
  if (manualDisconnect) {
    return;
  }

  if (reconnectTimer) {
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, RECONNECT_MS);
}

function canOpenDaemonSocket(health, pairingSecret) {
  return Boolean(pairingSecret || health?.data?.extensionAutoPairingOpen);
}

async function daemonHealth() {
  try {
    const response = await fetch(new URL("/health", DAEMON_HTTP));
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

async function updateStatus(status) {
  await chrome.storage.local.set({ daemonStatus: status, updatedAt: new Date().toISOString() });
  await updateActionBadge(status);
}

async function updateActionBadge(status) {
  if (!chrome.action) return;
  const { emergencyStop } = await chrome.storage.local.get("emergencyStop");
  let key = "disconnected";
  if (emergencyStop) {
    key = "stopped";
  } else if (status === "authenticated" || status === "connected") {
    key = "ready";
  } else if (status === "connecting") {
    key = "connecting";
  } else if (status === "manual_disconnected") {
    key = "stopped";
  }
  const badge = BADGE_STATES[key];
  try {
    await chrome.action.setBadgeText({ text: badge.text });
    if (chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: badge.color });
    }
    if (chrome.action.setTitle) {
      await chrome.action.setTitle({ title: badge.title });
    }
  } catch {
    /* ignore badge errors on platforms that do not support setBadgeText */
  }
}

async function handlePopupMessage(message) {
  if (message?.type === "get_status") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const storage = await chrome.storage.local.get([
      "daemonStatus",
      "pairingSecret",
      "temporaryApprovals",
      "emergencyStop",
      "connectionPaused",
    ]);
    manualDisconnect = Boolean(storage.connectionPaused);
    const health = manualDisconnect ? null : await daemonHealth();
    if (!manualDisconnect && (!socket || socket.readyState > WebSocket.OPEN)) {
      void connect();
    }
    const origin = tab?.url ? safeOrigin(tab.url) : null;
    const daemon = origin && health ? await daemonRequest("/extension/status", { origin }, "GET") : null;
    const waitingForPairing = Boolean(
      health
        && !storage.pairingSecret
        && !health.data?.extensionConnected
        && !health.data?.extensionAutoPairingOpen,
    );
    const status = manualDisconnect
      ? "manual_disconnected"
      : health?.data?.extensionConnected
        ? "authenticated"
        : waitingForPairing
          ? "waiting_for_pairing"
          : storage.daemonStatus || (health ? "connecting" : "disconnected");
    return {
      ok: true,
      status,
      connectionPaused: manualDisconnect,
      paired: Boolean(storage.pairingSecret),
      origin,
      permissions: daemon?.ok ? daemon.data.permissions : [],
      temporaryApprovals: daemon?.ok ? daemon.data.temporaryApprovals : [],
      emergencyStop: daemon?.ok ? daemon.data.emergencyStop : Boolean(storage.emergencyStop),
      trustedMode: health?.data?.trustedMode ?? daemon?.data?.trustedMode ?? true,
      daemonVersion: health?.data?.version || "",
      extensionVersion: health?.data?.extensionVersion || chrome.runtime.getManifest().version,
      extensionCapabilities: health?.data?.extensionCapabilities || LOCALBRIDGE_CAPABILITIES,
      extensionConnectedAt: health?.data?.extensionConnectedAt || "",
      lastExtensionHeartbeat: health?.data?.lastExtensionHeartbeat || "",
      autoPairingOpen: Boolean(health?.data?.extensionAutoPairingOpen),
    };
  }

  if (message?.type === "connection_action") {
    const action = String(message.action || "");
    if (action === "disconnect") {
      manualDisconnect = true;
      await chrome.storage.local.set({ connectionPaused: true });
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket) {
        closeSocket(socket);
      }
      stopHeartbeat();
      await updateStatus("manual_disconnected");
      return { ok: true };
    }
    if (action === "reconnect") {
      manualDisconnect = false;
      await chrome.storage.local.set({ connectionPaused: false });
      if (socket) {
        closeSocket(socket);
      }
      void connect();
      return { ok: true };
    }
    return { ok: false, error: "Unsupported connection action" };
  }

  if (message?.type === "test_connection") {
    const health = await daemonHealth();
    return {
      ok: Boolean(health),
      daemonUrl: DAEMON_WS,
      version: health?.data?.version || "",
    };
  }

  if (message?.type === "temporary_approval") {
    return daemonRequest("/extension/temporary-approval", {
      action: String(message.action),
      origin: String(message.origin),
    });
  }

  if (message?.type === "revoke_approval") {
    const result = await daemonRequest("/extension/revoke-approval", {
      approvalId: String(message.approvalId),
    });
    if (result?.ok && result.data?.revoked) {
      await clearStoredTemporaryApproval(String(message.approvalId));
    }
    return result;
  }

  if (message?.type === "emergency_stop") {
    const result = await daemonRequest("/extension/emergency-stop", { enabled: Boolean(message.enabled) });
    await chrome.storage.local.set({ emergencyStop: Boolean(message.enabled) });
    await updateActionBadge((await chrome.storage.local.get("daemonStatus")).daemonStatus || "disconnected");
    return result;
  }

  if (message?.type === "side_panel_summary") {
    const result = await daemonRequest("/extension/summary", {}, "GET");
    return result;
  }

  if (message?.type === "open_side_panel") {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
        return { ok: true };
      }
    } catch (error) {
      return { ok: false, error: error?.message || "Side panel unavailable" };
    }
    return { ok: false, error: "Side panel unavailable" };
  }

  if (message?.type === "set_permission") {
    return daemonRequest("/extension/permission", {
      origin: String(message.origin),
      capability: String(message.capability),
      allow: Boolean(message.allow),
    });
  }

  return { ok: false, error: "Unsupported popup message" };
}

async function clearStoredTemporaryApproval(approvalId) {
  const storage = await chrome.storage.local.get(["temporaryApprovals"]);
  const approvals = Array.isArray(storage.temporaryApprovals) ? storage.temporaryApprovals : [];
  await chrome.storage.local.set({
    temporaryApprovals: approvals.filter((approval) => approval?.id !== approvalId),
  });
}

async function daemonRequest(path, body, method = "POST") {
  const { pairingSecret } = await chrome.storage.local.get("pairingSecret");
  if (!pairingSecret) {
    return { ok: false, error: "Pairing secret is not set" };
  }
  const url = new URL(path, DAEMON_HTTP);
  const options = {
    method,
    headers: { "x-localbridge-extension-secret": pairingSecret },
  };
  if (method === "GET") {
    for (const [key, value] of Object.entries(body || {})) {
      url.searchParams.set(key, String(value));
    }
  } else {
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body || {});
  }
  try {
    const response = await fetch(url, options);
    return response.json();
  } catch (error) {
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      error: error?.message || "LocalBridge daemon is unavailable",
    };
  }
}

async function dispatchAction(action, args, session) {
  try {
    if (action === "health") return { ok: true, data: { browser: "chromium", session } };
    if (action === "navigate") return navigate(args, session);
    if (action === "find_tab") return findTab(args, session);
    if (action === "list_tabs") return listTabs(args);
    if (action === "list_links") return listLinks(args);
    if (action === "close_tab") return closeTab(args);
    if (action === "close_session") return closeSession(args, session);
    if (action === "snapshot") return snapshot(args);
    if (action === "click") return click(args);
    if (action === "fill") return fill(args);
    if (action === "mouse_click") return mouseClick(args);
    if (action === "key_type") return keyType(args);
    if (action === "send_keys") return sendKeys(args);
    if (action === "evaluate") return evaluateAction(args);
    if (action === "screenshot") return screenshot(args);
    if (action === "save_as_pdf") return saveAsPdf(args);
    if (action === "upload") return upload(args);
    if (action === "network start") return networkStart(args);
    if (action === "network stop") return networkStop(args);
    if (action === "network list") return networkList(args);
    if (action === "network detail") return networkDetail(args);
    if (action === "network") return networkDispatch(args);
    return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported action" };
  } catch (error) {
    return { ok: false, code: "BROWSER_ERROR", error: error.message };
  }
}

async function navigate(args, session) {
  if (args.group_title && !args.groupTitle) {
    args = { ...args, groupTitle: args.group_title };
  }
  let tab = session ? await taskGroups.prepareNavigate(args, session) : await getOrCreateTab(args);
  if (isRestrictedBrowserUrl(tab.url)) {
    tab = await chrome.tabs.create({ url: String(args.url), active: true, windowId: tab.windowId });
  } else if (tab.url === String(args.url) || tab.url === `${String(args.url)}/`) {
    await withDebugger(tab.id, (target) => sendCommand(target, "Page.reload", { ignoreCache: true }));
  } else {
    await chrome.tabs.update(tab.id, { url: String(args.url) });
  }
  await waitForTabComplete(tab.id, 30_000);
  const updated = await chrome.tabs.get(tab.id);
  const group = session ? taskGroups.getSessionInfo(session) : null;
  return { ok: true, data: tabData(updated, group ? { session, groupTitle: group.title } : {}) };
}

async function findTab(args, session) {
  const found = await taskGroups.findTab(args, session);
  const group = session ? taskGroups.getSessionInfo(session) : null;
  return { ok: true, data: { tab: found ? tabData(found, group ? { session, groupTitle: group.title } : {}) : null } };
}

async function listTabs(args) {
  const origin = args.origin ? safeOrigin(String(args.origin)) : null;
  const tabs = await taskGroups.listTabs();
  return {
    ok: true,
    data: {
      tabs: tabs
        .filter((entry) => !origin || safeOrigin(entry.tab.url || "") === origin)
        .map((entry) => tabData(entry.tab, {
          session: entry.session,
          groupTitle: entry.groupTitle,
        })),
    },
  };
}

async function closeTab(args) {
  const tabId = await resolveTabIdForOrigin(args, "close_tab");
  await detachDebuggerForTab(tabId);
  await chrome.tabs.remove(tabId);
  return { ok: true, data: { closed: true, tabId } };
}

async function closeSession(args, session) {
  if (session) {
    await assertSessionTabsMatchOrigin(args, session);
    const result = await taskGroups.closeSession(session, detachDebuggerForTab);
    return { ok: true, data: result };
  }
  for (const tabId of Array.from(networkTargets.keys())) {
    await detachDebuggerForTab(tabId);
  }
  return { ok: true, data: { closed: true, session: session || null } };
}

async function snapshot(args) {
  const tabId = await resolveTabIdForOrigin(args, "snapshot");
  return withDebugger(tabId, async (target) => {
    const tab = await chrome.tabs.get(tabId);
    const result = await sendCommand(target, "Accessibility.getFullAXTree", {});
    return { ok: true, data: buildAccessibilitySnapshot(result.nodes || [], elementRefs, tab) };
  });
}

async function click(args) {
  const tabId = await resolveTabIdForOrigin(args, "click");
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Runtime.enable", {});
    const objectId = await resolveElementObject(target, args.selector, "click");
    const metadata = await readElementRiskMetadata(target, objectId);
    if (!args.submit && !args.destructive && isHighRiskClickTarget(metadata)) {
      return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Explicit approval is required for submit or destructive clicks" };
    }
    const result = await sendCommand(target, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function() {
        this.scrollIntoView({ block: "center", inline: "center" });
        this.click();
        return { tag: this.tagName };
      }`,
      returnByValue: true,
    });
    return { ok: true, data: { clicked: true, selector: args.selector, tag: result.result.value?.tag || "" } };
  });
}

async function fill(args) {
  const tabId = await resolveTabIdForOrigin(args, "fill");
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Runtime.enable", {});
    const objectId = await resolveElementObject(target, args.selector, "fill");
    const metadata = await readElementRiskMetadata(target, objectId);
    if (!args.privateField && isSensitiveFillTarget(metadata)) {
      return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Explicit approval is required for private fields" };
    }
    const result = await sendCommand(target, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: createFillFunctionDeclaration(resolveFillValue(args)),
      returnByValue: true,
    });
    return { ok: true, data: { filled: true, selector: args.selector, mode: result.result.value?.mode || "value", tag: result.result.value?.tag || "" } };
  });
}

async function mouseClick(args) {
  const tabId = await resolveTabIdForOrigin(args, "mouse_click");
  return withDebugger(tabId, async (target) => {
    let x = Number(args.x);
    let y = Number(args.y);
    if (args.selector) {
      await sendCommand(target, "Runtime.enable", {});
      const objectId = await resolveElementObject(target, args.selector, "mouse_click");
      await sendCommand(target, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() { this.scrollIntoView({ block: "center", inline: "center" }); }`,
      });
      const clip = clipFromBoxModel(await sendCommand(target, "DOM.getBoxModel", { objectId }));
      x = Math.round(clip.x + clip.width / 2);
      y = Math.round(clip.y + clip.height / 2);
    }
    await sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return { ok: true, data: { clicked: true, x, y } };
  });
}

async function keyType(args) {
  const tabId = await resolveTabIdForOrigin(args, "key_type");
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Input.insertText", { text: String(args.text || "") });
    return { ok: true, data: { typed: true, length: String(args.text || "").length } };
  });
}

async function sendKeys(args) {
  const tabId = await resolveTabIdForOrigin(args, "send_keys");
  return withDebugger(tabId, async (target) => {
    const platform = await chrome.runtime.getPlatformInfo().catch(() => ({ os: "mac" }));
    const events = createKeyEvents(args.keys, platform.os, args.repeat);
    for (const event of events) {
      await sendCommand(target, "Input.dispatchKeyEvent", event);
    }
    return { ok: true, data: { sent: events.length } };
  });
}

async function resolveElementObject(target, selector, actionName) {
  const selectorText = String(selector || "");
  if (!selectorText) {
    throw new Error(`${actionName}: selector is required`);
  }
  if (elementRefs.isRef(selectorText)) {
    const ref = elementRefs.get(selectorText);
    if (!ref) {
      throw new Error(`${actionName}: unknown ref "${selectorText}". Run snapshot first.`);
    }
    const resolved = await sendCommand(target, "DOM.resolveNode", { backendNodeId: ref.backendDOMNodeId });
    if (!resolved.object?.objectId) {
      throw new Error(`${actionName}: could not resolve ref "${selectorText}"`);
    }
    return resolved.object.objectId;
  }

  const evaluated = await sendCommand(target, "Runtime.evaluate", {
    expression: `document.querySelector(${JSON.stringify(selectorText)})`,
    returnByValue: false,
  });
  if (evaluated.exceptionDetails) {
    throw new Error(`${actionName}: ${evaluated.exceptionDetails.text || "selector evaluation failed"}`);
  }
  if (evaluated.result?.subtype === "null" || !evaluated.result?.objectId) {
    throw new Error(`${actionName}: element not found: ${selectorText}`);
  }
  return evaluated.result.objectId;
}

async function evaluateAction(args) {
  const tabId = await resolveTabIdForOrigin(args, "evaluate");
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Runtime.enable", {});
    const result = await sendCommand(target, "Runtime.evaluate", {
      expression: String(args.expression ?? args.code ?? "undefined"),
      awaitPromise: true,
      returnByValue: true,
    });
    return { ok: true, data: { result: result.result.value ?? null } };
  });
}

async function screenshot(args) {
  const tabId = await resolveTabIdForOrigin(args, "screenshot");
  return withDebugger(tabId, async (target) => {
    const format = args.format === "jpeg" ? "jpeg" : "png";
    const options = { format };
    if (format === "jpeg" && args.quality !== undefined) {
      options.quality = Math.max(0, Math.min(100, Number(args.quality)));
    }
    if (args.selector) {
      await sendCommand(target, "Runtime.enable", {});
      const objectId = await resolveElementObject(target, args.selector, "screenshot");
      await sendCommand(target, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() { this.scrollIntoView({ block: "center", inline: "center" }); }`,
      });
      options.clip = clipFromBoxModel(await sendCommand(target, "DOM.getBoxModel", { objectId }));
    } else if (args.fullPage) {
      const metrics = await sendCommand(target, "Page.getLayoutMetrics", {});
      const contentSize = metrics.contentSize || {};
      options.captureBeyondViewport = true;
      options.clip = {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(Number(contentSize.width || 1))),
        height: Math.max(1, Math.ceil(Number(contentSize.height || 1))),
        scale: 1,
      };
    }
    const result = await sendCommand(target, "Page.captureScreenshot", options);
    return { ok: true, data: { mimeType: `image/${format}`, base64: result.data, dataLength: result.data?.length || 0 } };
  });
}

async function listLinks(args) {
  const tabId = await resolveTabIdForOrigin(args, "list_links");
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Runtime.enable", {});
    const result = await sendCommand(target, "Runtime.evaluate", {
      expression: "Array.from(document.links).map((link) => link.href).filter(Boolean)",
      awaitPromise: true,
      returnByValue: true,
    });
    return { ok: true, data: { links: Array.isArray(result.result.value) ? result.result.value : [] } };
  });
}

async function saveAsPdf(args) {
  const tabId = await resolveTabIdForOrigin(args, "save_as_pdf");
  return withDebugger(tabId, async (target) => {
    const options = normalizePdfOptions(args);
    const requestedFileName = options.requestedFileName;
    delete options.requestedFileName;
    const result = await sendCommand(target, "Page.printToPDF", options);
    const title = await pageTitle(target);
    return {
      ok: true,
      data: {
        mimeType: "application/pdf",
        base64: result.data,
        dataLength: result.data?.length || 0,
        pageTitle: title,
        requestedFileName,
      },
    };
  });
}

async function upload(args) {
  const tabId = await resolveTabIdForOrigin(args, "upload");
  const selector = JSON.stringify(String(args.selector));
  const files = JSON.stringify(Array.isArray(args.files) ? args.files : []);
  return withDebugger(tabId, async (target) => {
    await sendCommand(target, "Runtime.enable", {});
    const evaluated = await sendCommand(target, "Runtime.evaluate", {
      expression: `document.querySelector(${selector})`,
    });
    await sendCommand(target, "DOM.setFileInputFiles", {
      objectId: evaluated.result.objectId,
      files: JSON.parse(files),
    });
    return { ok: true, data: { uploaded: true, selector: args.selector, count: JSON.parse(files).length } };
  });
}

async function networkStart(args) {
  const tabId = await resolveTabIdForOrigin(args, "network start");
  networkLogs.set(tabId, []);
  const target = { tabId };
  if (!networkTargets.has(tabId)) {
    await chrome.debugger.attach(target, DEBUGGER_VERSION);
    networkTargets.set(tabId, target);
  }
  await sendCommand(target, "Network.enable", {});
  if (!networkListeners.has(tabId)) {
    const listener = (source, method, params) => {
      if (source.tabId !== tabId || !networkLogs.has(tabId)) return;
      if (method === "Network.requestWillBeSent") {
        const log = networkLogs.get(tabId);
        log.push({
          requestId: params.requestId,
          url: params.request?.url || "",
          method: params.request?.method || "",
          timestamp: params.timestamp,
          completed: false,
        });
        while (log.length > MAX_NETWORK_ENTRIES_PER_TAB) {
          log.shift();
        }
      }
      if (method === "Network.responseReceived") {
        const entry = findNetworkEntry(tabId, params.requestId);
        if (entry) {
          entry.url = entry.url || params.response.url;
          entry.status = params.response.status;
          entry.mimeType = params.response.mimeType;
        }
      }
      if (method === "Network.loadingFinished") {
        const entry = findNetworkEntry(tabId, params.requestId);
        if (entry) {
          entry.completed = true;
        }
      }
    };
    chrome.debugger.onEvent.addListener(listener);
    networkListeners.set(tabId, listener);
  }
  return { ok: true, data: { network: "started", tabId } };
}

async function networkStop(args) {
  const tabId = await resolveTabIdForOrigin(args, "network stop");
  networkLogs.delete(tabId);
  removeNetworkListener(tabId);
  const target = networkTargets.get(tabId);
  if (target) {
    await sendCommand(target, "Network.disable", {}).catch(() => {});
    await detachDebuggerTarget(target);
    networkTargets.delete(tabId);
  }
  return { ok: true, data: { network: "stopped", tabId } };
}

async function networkList(args) {
  const tabId = await resolveTabIdForOrigin(args, "network list");
  const entries = (networkLogs.get(tabId) || [])
    .filter((entry) => !args.filter || String(entry.url || "").includes(String(args.filter)));
  return { ok: true, data: { entries, count: entries.length } };
}

async function networkDetail(args) {
  const tabId = await resolveTabIdForOrigin(args, "network detail");
  const entries = networkLogs.get(tabId) || [];
  const entry = entries.find((item) => item.requestId === args.requestId) || null;
  if (!entry || !args.includeBody) {
    return { ok: true, data: { entry } };
  }
  const target = networkTargets.get(tabId);
  if (!target) {
    return { ok: true, data: { entry } };
  }
  const bodyResult = await sendCommand(target, "Network.getResponseBody", { requestId: String(args.requestId) });
  const body = String(bodyResult.body || "");
  return {
    ok: true,
    data: {
      entry: {
        ...entry,
        base64Encoded: Boolean(bodyResult.base64Encoded),
        body: body.slice(0, MAX_NETWORK_BODY_CHARS),
        bodyTruncated: body.length > MAX_NETWORK_BODY_CHARS,
      },
    },
  };
}

async function networkDispatch(args) {
  const cmd = String(args.cmd || "");
  if (cmd === "start") return networkStart(args);
  if (cmd === "stop") return networkStop(args);
  if (cmd === "list") return networkList(args);
  if (cmd === "detail") return networkDetail(args);
  return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported network command" };
}

function findNetworkEntry(tabId, requestId) {
  return (networkLogs.get(tabId) || []).find((entry) => entry.requestId === requestId);
}

async function pageTitle(target) {
  try {
    const result = await sendCommand(target, "Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    return String(result.result?.value || "");
  } catch {
    return "";
  }
}

async function getOrCreateTab(args) {
  if (args.tabId) {
    return chrome.tabs.get(Number(args.tabId));
  }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active || chrome.tabs.create({});
}

async function resolveTabId(args) {
  if (args.tabId) return Number(args.tabId);
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.id) throw new Error("No active tab");
  return active.id;
}

async function resolveTabIdForOrigin(args, actionName) {
  const tabId = await resolveTabId(args);
  const tab = await chrome.tabs.get(tabId);
  assertTabMatchesOrigin(tab, args, actionName);
  return tabId;
}

function assertTabMatchesOrigin(tab, args, actionName) {
  const expected = args.origin || args.url;
  const expectedOrigin = expected ? safeOrigin(String(expected)) : null;
  if (!expectedOrigin) {
    throw new Error(`${actionName}: origin is required`);
  }
  const actualOrigin = safeOrigin(tab.url || "");
  if (actualOrigin !== expectedOrigin) {
    throw new Error(`${actionName}: active tab origin does not match approved origin`);
  }
}

async function assertSessionTabsMatchOrigin(args, session) {
  const info = taskGroups.getSessionInfo(session);
  if (!info) {
    return;
  }
  for (const tabId of info.tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      assertTabMatchesOrigin(tab, args, "close_session");
    } catch (error) {
      if (String(error?.message || "").includes("No tab")) {
        continue;
      }
      throw error;
    }
  }
}

async function readElementRiskMetadata(target, objectId) {
  const result = await sendCommand(target, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: `function() {
      const label = this.id ? document.querySelector('label[for="' + CSS.escape(this.id) + '"]') : null;
      return {
        tagName: this.tagName || "",
        type: this.getAttribute("type") || "",
        name: this.getAttribute("name") || "",
        id: this.id || "",
        role: this.getAttribute("role") || "",
        autocomplete: this.getAttribute("autocomplete") || "",
        placeholder: this.getAttribute("placeholder") || "",
        ariaLabel: this.getAttribute("aria-label") || "",
        title: this.getAttribute("title") || "",
        value: this.tagName === "INPUT" || this.tagName === "BUTTON" ? this.getAttribute("value") || "" : "",
        text: (this.textContent || label?.textContent || "").trim().slice(0, 120),
        label: (label?.textContent || "").trim().slice(0, 120)
      };
    }`,
    returnByValue: true,
  });
  return result.result?.value || {};
}

async function waitForTabComplete(tabId, timeoutMs = 30_000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === "complete") {
    return;
  }
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("navigate: page load timeout"));
    }, timeoutMs);
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timeout);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function isRestrictedBrowserUrl(url = "") {
  return /^(chrome|edge|brave|vivaldi|opera|about):\/\//.test(String(url));
}

async function withDebugger(tabId, callback, detach = true) {
  const existingTarget = networkTargets.get(tabId);
  const target = existingTarget || { tabId };
  if (!existingTarget) {
    await chrome.debugger.attach(target, DEBUGGER_VERSION);
  }
  try {
    return await callback(target);
  } finally {
    if (detach && !existingTarget) {
      await chrome.debugger.detach(target).catch(() => {});
    }
  }
}

async function detachDebuggerForTab(tabId) {
  removeNetworkListener(tabId);
  const target = networkTargets.get(tabId);
  if (!target) {
    return;
  }
  await detachDebuggerTarget(target);
  networkTargets.delete(tabId);
  networkLogs.delete(tabId);
}

function removeNetworkListener(tabId) {
  const listener = networkListeners.get(tabId);
  if (!listener) {
    return;
  }
  chrome.debugger.onEvent.removeListener(listener);
  networkListeners.delete(tabId);
}

async function detachDebuggerTarget(target) {
  await chrome.debugger.detach(target).catch(() => {});
}

function sendCommand(target, method, params) {
  return chrome.debugger.sendCommand(target, method, params);
}

function tabData(tab, group = {}) {
  return {
    id: tab.id,
    url: tab.url || "",
    origin: tab.url ? safeOrigin(tab.url) : null,
    title: tab.title || "",
    active: Boolean(tab.active),
    windowId: tab.windowId,
    groupId: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
    groupTitle: group.groupTitle || null,
    session: group.session || null,
  };
}

function safeOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}
