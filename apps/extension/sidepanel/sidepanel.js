const subtitleEl = document.querySelector("#subtitle");
const badgeEl = document.querySelector("#badge");
const agentsList = document.querySelector("#agentsList");
const permissionsList = document.querySelector("#permissionsList");
const approvalsList = document.querySelector("#approvalsList");
const logsList = document.querySelector("#logsList");
const emergencyToggle = document.querySelector("#emergencyToggle");

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: "get_status" });
  const summary = await chrome.runtime.sendMessage({ type: "side_panel_summary" });

  badgeEl.classList.remove("ready", "stopped");
  if (status?.emergencyStop) {
    badgeEl.classList.add("stopped");
    badgeEl.textContent = "emergency stop";
  } else if (status?.status === "authenticated" || status?.status === "connected") {
    badgeEl.classList.add("ready");
    badgeEl.textContent = "connected";
  } else {
    badgeEl.textContent = status?.status || "disconnected";
  }
  subtitleEl.textContent = status?.origin || "Local browser control bridge";

  emergencyToggle.classList.toggle("active", Boolean(status?.emergencyStop));
  emergencyToggle.textContent = status?.emergencyStop ? "Resume browser control" : "Activate emergency stop";

  renderAgents(summary?.data?.agents || []);
  renderPermissions(summary?.data?.permissions || {});
  renderApprovals(status?.temporaryApprovals || []);
  renderLogs(summary?.data?.logs || []);
}

emergencyToggle.addEventListener("click", async () => {
  const status = await chrome.runtime.sendMessage({ type: "get_status" });
  await chrome.runtime.sendMessage({ type: "emergency_stop", enabled: !status?.emergencyStop });
  await refresh();
});

if (chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.daemonStatus || changes.emergencyStop || changes.temporaryApprovals) {
      refresh();
    }
  });
}

refresh();
setInterval(refresh, 5000);

function renderAgents(agents) {
  agentsList.replaceChildren();
  if (!agents.length) {
    agentsList.append(emptyItem("No agents paired."));
    return;
  }
  for (const agent of agents) {
    const li = document.createElement("li");
    const main = document.createElement("strong");
    main.textContent = agent.name;
    const meta = document.createElement("span");
    meta.textContent = `${agent.enabled ? "enabled" : "disabled"} | ${formatDate(agent.createdAt)}`;
    li.append(main, meta);
    agentsList.append(li);
  }
}

function renderPermissions(permissions) {
  permissionsList.replaceChildren();
  const entries = Object.entries(permissions);
  if (!entries.length) {
    permissionsList.append(emptyItem("No site permissions granted."));
    return;
  }
  for (const [origin, capabilities] of entries) {
    const li = document.createElement("li");
    const main = document.createElement("strong");
    main.textContent = origin;
    const meta = document.createElement("span");
    meta.textContent = (capabilities || []).join(", ") || "—";
    li.append(main, meta);
    permissionsList.append(li);
  }
}

function renderApprovals(approvals) {
  approvalsList.replaceChildren();
  const active = approvals.filter((a) => Date.parse(a.expiresAt) > Date.now());
  if (!active.length) {
    approvalsList.append(emptyItem("No active approvals."));
    return;
  }
  for (const approval of active) {
    const li = document.createElement("li");
    const main = document.createElement("strong");
    main.textContent = `${approval.action} for ${approval.origin}`;
    const meta = document.createElement("span");
    const seconds = Math.max(0, Math.ceil((Date.parse(approval.expiresAt) - Date.now()) / 1000));
    meta.textContent = `${seconds}s left | ${approval.scope || "single"}`;
    li.append(main, meta);
    approvalsList.append(li);
  }
}

function renderLogs(logs) {
  logsList.replaceChildren();
  if (!logs.length) {
    logsList.append(emptyItem("No recent activity."));
    return;
  }
  for (const entry of logs.slice(-25).reverse()) {
    const li = document.createElement("li");
    li.textContent = `${entry.timestamp || ""} ${entry.event || ""} ${entry.action || ""} ${entry.origin || ""}`.trim();
    logsList.append(li);
  }
}

function emptyItem(text) {
  const li = document.createElement("li");
  li.className = "empty";
  li.textContent = text;
  return li;
}

function formatDate(value) {
  if (!value) return "unknown";
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
}
