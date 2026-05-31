import { describePopupState } from "./state.js";

const heroEl = document.querySelector("#hero");
const statusEl = document.querySelector("#status");
const stateTitle = document.querySelector("#stateTitle");
const stateDetail = document.querySelector("#stateDetail");
const originEl = document.querySelector("#origin");
const siteNotice = document.querySelector("#siteNotice");
const trustModeEl = document.querySelector("#trustMode");
const permissionsEl = document.querySelector("#permissionsSection");
const onboardingEl = document.querySelector("#onboarding");
const connectionLabel = document.querySelector("#connectionLabel");
const connectionControl = document.querySelector("#connectionControl");
const daemonUrl = document.querySelector("#daemonUrl");
const versionInfo = document.querySelector("#versionInfo");
const capabilitiesInfo = document.querySelector("#capabilitiesInfo");
const testConnection = document.querySelector("#testConnection");
const connectionTestStatus = document.querySelector("#connectionTestStatus");
const approvalAction = document.querySelector("#approvalAction");
const approve = document.querySelector("#approve");
const approvalStatus = document.querySelector("#approvalStatus");
const activeApprovals = document.querySelector("#activeApprovals");
const emergencyStop = document.querySelector("#emergencyStop");
const openSidePanel = document.querySelector("#openSidePanel");
const ORIGIN_UNAVAILABLE_MESSAGE = "Open an http or https page to approve screenshots.";
let approvalCountdownTimer = null;
let activeApprovalTimer = null;
let approvalBusy = false;

async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: "get_status" });
  const popupState = describePopupState(state);
  const originAvailable = isWebOrigin(state.origin);
  heroEl.classList.toggle("ready", popupState.level === "ready");
  heroEl.classList.toggle("disconnected", popupState.level === "disconnected");
  heroEl.classList.toggle("connecting", popupState.level === "connecting");
  heroEl.classList.toggle("stopped", popupState.level === "stopped");
  stateTitle.textContent = popupState.title;
  stateDetail.textContent = popupState.detail;
  statusEl.textContent = state.status || "disconnected";
  originEl.textContent = state.origin || "Unavailable";
  daemonUrl.textContent = "ws://127.0.0.1:17321/ws";
  versionInfo.textContent = formatVersionInfo(state);
  capabilitiesInfo.textContent = formatCapabilities(state.extensionCapabilities);
  siteNotice.hidden = !popupState.siteNotice;
  siteNotice.textContent = popupState.siteNotice || "";
  if (trustModeEl) {
    trustModeEl.textContent = state.trustedMode === false ? "Restricted mode" : "Trusted mode";
  }
  if (permissionsEl) {
    permissionsEl.hidden = state.trustedMode !== false || popupState.level !== "ready";
  }
  connectionLabel.textContent = popupState.level === "ready" ? "Connected" : popupState.title;
  connectionControl.hidden = !popupState.connectionControlAction;
  connectionControl.dataset.action = popupState.connectionControlAction || "";
  connectionControl.textContent = popupState.connectionControlLabel || "";
  emergencyStop.classList.toggle("active", Boolean(state.emergencyStop));
  approvalAction.disabled = !originAvailable || approvalBusy;
  approve.disabled = !originAvailable || approvalBusy;
  if (!originAvailable) {
    approvalStatus.className = "approvalStatus";
    approvalStatus.textContent = ORIGIN_UNAVAILABLE_MESSAGE;
  } else if (approvalStatus.textContent === ORIGIN_UNAVAILABLE_MESSAGE) {
    approvalStatus.textContent = "";
  }
  toggleOnboarding(state, popupState);
  renderActiveApprovals(state.temporaryApprovals || []);
  for (const input of document.querySelectorAll("[data-capability]")) {
    input.disabled = !originAvailable;
    input.checked = Boolean(state.permissions?.includes(input.dataset.capability));
  }
}

function toggleOnboarding(state, popupState) {
  if (!onboardingEl) {
    return;
  }
  const showOnboarding =
    popupState.level !== "ready"
    && !state.paired
    && !state.autoPairingOpen
    && !state.emergencyStop
    && state.status !== "manual_disconnected";
  onboardingEl.hidden = !showOnboarding;
}

connectionControl.addEventListener("click", async () => {
  const action = connectionControl.dataset.action;
  if (action === "resume") {
    await chrome.runtime.sendMessage({ type: "emergency_stop", enabled: false });
    await chrome.runtime.sendMessage({ type: "connection_action", action: "reconnect" });
  } else if (action) {
    await chrome.runtime.sendMessage({ type: "connection_action", action });
  }
  await refresh();
});

testConnection.addEventListener("click", async () => {
  testConnection.disabled = true;
  testConnection.setAttribute("aria-busy", "true");
  connectionTestStatus.className = "approvalStatus";
  connectionTestStatus.textContent = "Testing connection...";
  try {
    const result = await chrome.runtime.sendMessage({ type: "test_connection" });
    if (!result?.ok) {
      throw new Error(result?.error || "Connection failed.");
    }
    connectionTestStatus.classList.add("success");
    connectionTestStatus.textContent = `Connection OK | ${result.daemonUrl}`;
  } catch (error) {
    connectionTestStatus.classList.add("error");
    connectionTestStatus.textContent = error?.message || "Connection failed.";
  } finally {
    testConnection.removeAttribute("aria-busy");
    testConnection.disabled = false;
  }
});

approve.addEventListener("click", async () => {
  const action = approvalAction.value;
  approvalBusy = true;
  approve.disabled = true;
  approve.setAttribute("aria-busy", "true");
  clearApprovalCountdown();
  approvalStatus.className = "approvalStatus";
  approvalStatus.textContent = `Approving ${formatAction(action)}...`;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "temporary_approval",
      action,
      origin: originEl.textContent,
    });
    if (!result?.ok) {
      throw new Error(result?.error || "Temporary approval failed");
    }
    const expiresAt = result.data?.expiresAt ? new Date(result.data.expiresAt) : null;
    approvalStatus.classList.add("success");
    if (expiresAt) {
      startApprovalCountdown(action, expiresAt);
    } else {
      approvalStatus.textContent = `${formatAction(action)} approved for 60 seconds.`;
    }
  } catch (error) {
    approvalStatus.classList.add("error");
    approvalStatus.textContent = error?.message || "Temporary approval failed.";
  } finally {
    approvalBusy = false;
    approve.removeAttribute("aria-busy");
    approve.disabled = false;
    await refresh();
  }
});

emergencyStop.addEventListener("click", async () => {
  const enabled = !emergencyStop.classList.contains("active");
  await chrome.runtime.sendMessage({ type: "emergency_stop", enabled });
  await refresh();
});

if (openSidePanel) {
  openSidePanel.addEventListener("click", async () => {
    try {
      const tab = await getActiveTab();
      if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
        window.close();
        return;
      }
    } catch {
      /* fall through to background fallback */
    }
    await chrome.runtime.sendMessage({ type: "open_side_panel" });
    window.close();
  });
}

activeApprovals.addEventListener("click", async (event) => {
  event.preventDefault();
  const button = event.target instanceof Element
    ? event.target.closest("[data-revoke-approval]")
    : null;
  if (!button) {
    return;
  }
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  approvalStatus.className = "approvalStatus";
  approvalStatus.textContent = "Revoking approval...";
  try {
    const result = await chrome.runtime.sendMessage({
      type: "revoke_approval",
      approvalId: button.dataset.revokeApproval,
    });
    if (!result?.ok || !result?.data?.revoked) {
      throw new Error(result?.error || "Approval was not revoked.");
    }
    clearApprovalCountdown();
    approvalStatus.classList.add("success");
    approvalStatus.textContent = "Approval revoked.";
  } catch (error) {
    approvalStatus.classList.add("error");
    approvalStatus.textContent = error?.message || "Approval was not revoked.";
  } finally {
    button.removeAttribute("aria-busy");
    button.disabled = false;
    await refresh();
  }
});

document.querySelector("#capabilities").addEventListener("change", async (event) => {
  const input = event.target;
  await chrome.runtime.sendMessage({
    type: "set_permission",
    origin: originEl.textContent,
    capability: input.dataset.capability,
    allow: input.checked,
  });
  await refresh();
});

if (chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.daemonStatus || changes.emergencyStop || changes.connectionPaused || changes.temporaryApprovals) {
      refresh();
    }
  });
}

refresh();
setInterval(refresh, 5000);

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function formatAction(action) {
  const labels = {
    screenshot: "Screenshot",
    save_as_pdf: "PDF export",
    upload: "Upload",
    evaluate: "Evaluate",
    "network detail": "Network detail",
  };
  return labels[action] || "Temporary action";
}

function startApprovalCountdown(action, expiresAt) {
  const update = () => {
    const secondsLeft = Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
    approvalStatus.textContent = `${formatAction(action)} approved for ${secondsLeft}s.`;
    if (secondsLeft <= 0) {
      clearApprovalCountdown();
      approvalStatus.textContent = `${formatAction(action)} approval expired.`;
    }
  };

  update();
  approvalCountdownTimer = setInterval(update, 1000);
}

function clearApprovalCountdown() {
  if (approvalCountdownTimer) {
    clearInterval(approvalCountdownTimer);
    approvalCountdownTimer = null;
  }
}

function renderActiveApprovals(approvals) {
  const active = approvals.filter((approval) => Date.parse(approval.expiresAt) > Date.now());
  if (active.length === 0) {
    clearApprovalCountdown();
    clearActiveApprovalTimer();
    renderEmptyApprovals();
    return;
  }

  const existing = new Map();
  for (const item of activeApprovals.querySelectorAll("[data-approval-id]")) {
    existing.set(item.dataset.approvalId, item);
  }
  activeApprovals.querySelector(".approvalEmpty")?.remove();

  for (const approval of active) {
    const item = existing.get(approval.id) || document.createElement("div");
    existing.delete(approval.id);
    item.dataset.approvalId = approval.id;
    item.className = approval.scope === "batch" ? "approvalItem batch" : "approvalItem";

    let detail = item.querySelector("[data-approval-detail]");
    let title = item.querySelector("[data-approval-title]");
    let meta = item.querySelector("[data-approval-meta]");
    let revoke = item.querySelector("[data-revoke-approval]");
    if (!detail) {
      detail = document.createElement("div");
      detail.dataset.approvalDetail = "true";
      title = document.createElement("strong");
      title.dataset.approvalTitle = "true";
      meta = document.createElement("span");
      meta.dataset.approvalMeta = "true";
      revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "revokeApproval";
      revoke.textContent = "Revoke";
      detail.append(title, meta);
      item.append(detail, revoke);
    }

    title.textContent = `${formatAction(approval.action)} ${approval.scope === "batch" ? "batch confirmation" : "confirmation"}`;
    meta.dataset.action = approval.action || "";
    meta.dataset.scope = approval.scope || "";
    meta.dataset.expiresAt = approval.expiresAt || "";
    meta.dataset.maxUses = String(approval.maxUses || 0);
    meta.dataset.usedCount = String(approval.usedCount || 0);
    meta.dataset.origin = approval.origin || "";
    revoke.dataset.revokeApproval = approval.id;
    activeApprovals.append(item);
  }

  for (const item of existing.values()) {
    item.remove();
  }
  updateActiveApprovalCountdown();
  if (!activeApprovalTimer) {
    activeApprovalTimer = setInterval(updateActiveApprovalCountdown, 1000);
  }
}

function updateActiveApprovalCountdown() {
  let activeCount = 0;
  for (const meta of activeApprovals.querySelectorAll("[data-approval-meta]")) {
    const secondsLeft = Math.max(0, Math.ceil((Date.parse(meta.dataset.expiresAt) - Date.now()) / 1000));
    if (secondsLeft <= 0) {
      meta.closest("[data-approval-id]")?.remove();
      continue;
    }
    const remaining = meta.dataset.scope === "batch"
      ? Math.max(0, Number(meta.dataset.maxUses || 0) - Number(meta.dataset.usedCount || 0))
      : 1;
    const remainingLabel = meta.dataset.action === "screenshot" && meta.dataset.scope === "batch"
      ? `${remaining} captures remaining`
      : `${remaining} uses remaining`;
    meta.textContent = `${secondsLeft}s left | ${remainingLabel} | ${meta.dataset.origin}`;
    activeCount += 1;
  }
  if (activeCount === 0) {
    clearActiveApprovalTimer();
    renderEmptyApprovals();
  }
}

function clearActiveApprovalTimer() {
  if (activeApprovalTimer) {
    clearInterval(activeApprovalTimer);
    activeApprovalTimer = null;
  }
}

function renderEmptyApprovals() {
  if (activeApprovals.querySelector(".approvalEmpty")) {
    return;
  }
  activeApprovals.replaceChildren();
  const empty = document.createElement("p");
  empty.className = "approvalEmpty";
  empty.textContent = "No active confirmations.";
  activeApprovals.append(empty);
}

function isWebOrigin(origin) {
  return /^https?:\/\//.test(String(origin || ""));
}

function formatVersionInfo(state) {
  const daemonVersion = state.daemonVersion || "daemon ?";
  const extensionVersion = state.extensionVersion || "extension ?";
  return `${daemonVersion} | ${extensionVersion}`;
}

function formatCapabilities(capabilities) {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    return "Unavailable";
  }
  return `${capabilities.length} tools`;
}
