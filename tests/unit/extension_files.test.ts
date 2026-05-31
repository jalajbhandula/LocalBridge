import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const extensionRoot = join(process.cwd(), "apps", "extension");

test("extension manifest declares the required MV3 browser-control permissions", async () => {
  const manifest = JSON.parse(await readFile(join(extensionRoot, "manifest.json"), "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.default_locale, "en");
  assert.deepEqual(manifest.icons, {
    "16": "icon/16.png",
    "32": "icon/32.png",
    "48": "icon/48.png",
    "128": "icon/128.png",
  });
  assert.equal(deriveChromiumExtensionId(String(manifest.key)), "ccfihcfkndlcbpcbnabdmkkfkaoaioma");
  for (const permission of ["debugger", "tabs", "activeTab", "storage", "alarms", "tabGroups", "windows"]) {
    assert.equal(manifest.permissions.includes(permission), true);
  }
  assert.deepEqual(manifest.host_permissions, ["<all_urls>"]);
  assert.equal(manifest.background.service_worker, "src/background.js");
});

function deriveChromiumExtensionId(manifestKey: string): string {
  const alphabet = "abcdefghijklmnop";
  const hash = createHash("sha256").update(Buffer.from(manifestKey, "base64")).digest();
  return Array.from(hash.subarray(0, 16))
    .map((byte) => `${alphabet[byte >> 4]}${alphabet[byte & 0xf]}`)
    .join("");
}

test("extension ships local-only locale messages and icon files", async () => {
  const messages = JSON.parse(await readFile(join(extensionRoot, "_locales", "en", "messages.json"), "utf8"));
  const icon = await readFile(join(extensionRoot, "icon", "16.png"));

  assert.equal(messages.description.message.includes("LocalBridge"), true);
  assert.equal(messages.readyMessage.message, "Browser assistant is ready");
  assert.equal(messages.fixedDaemonUrl.message, "ws://127.0.0.1:17321/ws");
  assert.equal(icon.subarray(1, 4).toString("ascii"), "PNG");
});

test("extension background connects only to the localhost daemon websocket", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("ws://127.0.0.1:17321/ws"), true);
  assert.equal(source.includes("daemonHealth"), true);
  assert.equal(source.includes("/health"), true);
  assert.equal(source.includes("pairing_secret"), true);
  assert.equal(/\bhttps?:\/\//.test(source), false);
  assert.equal(/\bwss:\/\//.test(source), false);
});

test("extension background supports manual disconnect without removing auto-connect defaults", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("void connect();"), true);
  assert.equal(source.includes("daemonHealth"), true);
  assert.equal(source.includes("health?.data?.extensionConnected"), true);
  assert.equal(source.includes("connectionPaused"), true);
  assert.equal(source.includes("manual_disconnected"), true);
  assert.equal(source.includes('message?.type === "connection_action"'), true);
  assert.equal(source.includes('action === "disconnect"'), true);
  assert.equal(source.includes('action === "reconnect"'), true);
});

test("extension background handles daemon fetch failures without uncaught popup errors", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes(".catch((error) =>"), true);
  assert.equal(source.includes('code: "DAEMON_UNAVAILABLE"'), true);
  assert.equal(source.includes('origin && health ? await daemonRequest("/extension/status"'), true);
});

test("extension background exposes a URL-only link listing primitive for capture crawls", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes('if (action === "list_links") return listLinks(args);'), true);
  assert.equal(source.includes("Array.from(document.links"), true);
  assert.equal(source.includes("innerText"), false);
});

test("extension background sends versioned hello and heartbeat metadata after authentication", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("LOCALBRIDGE_CAPABILITIES"), true);
  assert.equal(source.includes("const HEARTBEAT_MS = 5_000"), true);
  assert.equal(source.includes('type: "hello"'), true);
  assert.equal(source.includes('type: "heartbeat"'), true);
  assert.equal(source.includes("chrome.runtime.getManifest().version"), true);
});

test("extension background gates network response bodies behind includeBody", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("includeBody"), true);
  assert.equal(source.includes("Network.getResponseBody"), true);
  assert.equal(source.includes("bodyTruncated"), true);
  assert.equal(source.includes("MAX_NETWORK_BODY_CHARS"), true);
});

test("extension background verifies tab origin and DOM risk before mutating pages", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("resolveTabIdForOrigin"), true);
  assert.equal(source.includes("assertTabMatchesOrigin"), true);
  assert.equal(source.includes("readElementRiskMetadata"), true);
  assert.equal(source.includes("isSensitiveFillTarget"), true);
  assert.equal(source.includes("isHighRiskClickTarget"), true);
});

test("extension background guards websocket JSON parsing and cleans network listeners", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("safeJsonParse"), true);
  assert.equal(source.includes("networkListeners"), true);
  assert.equal(source.includes("chrome.debugger.onEvent.removeListener"), true);
});

test("extension background avoids stale or non-open websocket sends", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("const activeSocket = new WebSocket(DAEMON_WS)"), true);
  assert.equal(source.includes("if (activeSocket !== socket)"), true);
  assert.equal(source.includes("function closeSocket("), true);
  assert.equal(source.includes("targetSocket.readyState !== WebSocket.OPEN"), true);
  assert.deepEqual(source.match(/\bsocket\.send\(/g) ?? [], []);
});

test("extension background gates websocket construction until pairing is possible", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");
  const gateIndex = source.indexOf("if (!canOpenDaemonSocket(health, pairingSecret))");
  const socketIndex = source.indexOf("const activeSocket = new WebSocket(DAEMON_WS)");

  assert.equal(source.includes('chrome.storage.local.get(["connectionPaused", "pairingSecret"])'), true);
  assert.equal(source.includes("const health = await daemonHealth();"), true);
  assert.equal(source.includes("function canOpenDaemonSocket("), true);
  assert.equal(source.includes("health?.data?.extensionAutoPairingOpen"), true);
  assert.equal(gateIndex >= 0 && socketIndex >= 0 && gateIndex < socketIndex, true);
});

test("extension background clears invalid pairing secrets after auth failure", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes('await chrome.storage.local.remove("pairingSecret")'), true);
  assert.equal(source.includes('await updateStatus("waiting_for_pairing")'), true);
  assert.equal(source.includes("closeSocket(activeSocket)"), true);
});

test("extension network capture disables collection and session cleanup releases the debugger", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("networkTargets.set(tabId, target)"), true);
  assert.equal(source.includes("await sendCommand(target, \"Network.disable\", {})"), true);
  assert.equal(source.includes("await detachDebuggerTarget(target)"), true);
});

test("extension popup keeps the ready state compact enough for the popup viewport", async () => {
  const css = await readFile(join(extensionRoot, "popup", "popup.css"), "utf8");

  assert.match(css, /body\s*{[\s\S]*width:\s*340px/);
  assert.match(css, /\.hero\s*{[\s\S]*min-height:\s*132px/);
  assert.match(css, /\.signal\s*{[\s\S]*width:\s*48px/);
  assert.match(css, /h2\s*{[\s\S]*font-size:\s*18px/);
  assert.match(css, /#status\s*{[\s\S]*font-size:\s*11px/);
});

test("extension popup uses a centered svg signal icon instead of fragile border arcs", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const css = await readFile(join(extensionRoot, "popup", "popup.css"), "utf8");

  assert.equal(html.includes('class="signalIcon"'), true);
  assert.equal(html.includes("<span></span>"), false);
  assert.match(css, /\.signalIcon\s*{/);
  assert.match(css, /\.signalIcon\s+path/);
  assert.match(css, /\.signalIcon\s+circle/);
});

test("extension popup uses connection status hero and keeps manual controls secondary", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(html.includes('id="connectionAction"'), false);
  assert.equal(html.includes('id="connectionControl"'), true);
  assert.equal(html.includes('id="siteNotice"'), true);
  assert.equal(html.includes("pairingSecret"), false);
  assert.equal(html.includes("Pairing secret"), false);
  assert.equal(html.includes("recovery secret"), false);
  assert.equal(js.includes("pairingSecret"), false);
  assert.equal(js.includes("set_pairing_secret"), false);
  assert.equal(js.includes('type: "connection_action"'), true);
  assert.equal(js.includes('action === "resume"'), true);
  assert.equal(js.includes("siteNotice"), true);
  assert.equal(js.includes("&& !state.autoPairingOpen"), true);
});

test("extension popup shows trusted mode and keeps site permissions restricted-mode only", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(html.includes('id="trustMode"'), true);
  assert.equal(html.includes("New sites stay denied until you approve them."), false);
  assert.equal(js.includes("trustedMode"), true);
  assert.equal(js.includes('permissionsEl.hidden = state.trustedMode !== false || popupState.level !== "ready"'), true);
  assert.equal(js.includes("trustModeEl.textContent"), true);
});

test("extension popup labels temporary access as sensitive confirmations", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(html.includes("Sensitive confirmations"), true);
  assert.equal(html.includes("Scoped access for sensitive browser actions."), true);
  assert.equal(html.includes("Sensitive action"), true);
  assert.equal(html.includes("<h3 id=\"approvalsTitle\">Approvals</h3>"), false);
  assert.equal(html.includes(">Temporary approval</label>"), false);
  assert.equal(js.includes("No active confirmations."), true);
});

test("extension popup shows a live temporary approval countdown", async () => {
  const source = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(source.includes("startApprovalCountdown"), true);
  assert.equal(source.includes("setInterval(update, 1000)"), true);
  assert.equal(source.includes("secondsLeft"), true);
  assert.equal(source.includes("approved for ${secondsLeft}s"), true);
  assert.equal(source.includes("approved until"), false);
});

test("extension popup exposes visible approvals with revoke outside advanced controls", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.match(html, /<section class="approvals"/);
  assert.equal(html.indexOf('class="approvals"') < html.indexOf("<details>"), true);
  assert.equal(html.includes('id="activeApprovals"'), true);
  assert.equal(js.includes('type: "revoke_approval"'), true);
  assert.equal(js.includes("captures remaining"), true);
});

test("extension popup labels single temporary approvals as one-use approvals", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");

  assert.equal(html.includes("Approve once (60s)"), true);
  assert.equal(html.includes("Approve 60s"), false);
});

test("extension popup reports revoke success and failure instead of silently refreshing", async () => {
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(js.includes("Revoking approval..."), true);
  assert.equal(js.includes("Approval revoked."), true);
  assert.equal(js.includes("Approval was not revoked"), true);
  assert.equal(js.includes("result?.data?.revoked"), true);
  assert.equal(js.includes("event.preventDefault()"), true);
  assert.equal(js.includes("event.target instanceof Element"), true);
  assert.match(js, /type:\s*"revoke_approval"[\s\S]*clearApprovalCountdown\(\);[\s\S]*Approval revoked\./);
});

test("extension popup keeps revoke buttons stable while countdowns tick", async () => {
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(js.includes("setInterval(refresh, 1000)"), false);
  assert.equal(js.includes("setInterval(refresh, 5000)"), true);
  assert.equal(js.includes("data-approval-id"), true);
  assert.equal(js.includes("updateActiveApprovalCountdown"), true);
  assert.equal(js.includes("activeApprovalTimer = setInterval(updateActiveApprovalCountdown, 1000)"), true);
  assert.match(js, /if \(active\.length === 0\) \{[\s\S]*clearApprovalCountdown\(\);[\s\S]*clearActiveApprovalTimer\(\);/);
});

test("extension background does not show stale stored approvals when daemon status is unavailable", async () => {
  const source = await readFile(join(extensionRoot, "src", "background.js"), "utf8");

  assert.equal(source.includes("temporaryApprovals: daemon?.ok ? daemon.data.temporaryApprovals : []"), true);
  assert.equal(source.includes("clearStoredTemporaryApproval"), true);
});

test("extension popup disables origin-scoped controls when no web origin is active and labels remaining uses", async () => {
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(js.includes("isWebOrigin"), true);
  assert.equal(js.includes("approve.disabled = !originAvailable || approvalBusy"), true);
  assert.equal(js.includes("captures remaining"), true);
  assert.equal(js.includes("uses remaining"), true);
});

test("extension popup distinguishes disabled approval from busy approval", async () => {
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");
  const css = await readFile(join(extensionRoot, "popup", "popup.css"), "utf8");

  assert.equal(js.includes('approve.setAttribute("aria-busy", "true")'), true);
  assert.equal(js.includes('approve.removeAttribute("aria-busy")'), true);
  assert.equal(js.includes("Open an http or https page"), true);
  assert.doesNotMatch(css, /button:disabled\s*{[^}]*cursor:\s*progress/);
  assert.match(css, /button\[aria-busy="true"\]\s*{[^}]*cursor:\s*progress/);
});

test("extension popup exposes local-only advanced daemon details and version status", async () => {
  const html = await readFile(join(extensionRoot, "popup", "popup.html"), "utf8");
  const js = await readFile(join(extensionRoot, "popup", "popup.js"), "utf8");

  assert.equal(html.includes('id="daemonUrl"'), true);
  assert.equal(html.includes('id="versionInfo"'), true);
  assert.equal(html.includes('id="capabilitiesInfo"'), true);
  assert.equal(html.includes("ws://127.0.0.1:17321/ws"), true);
  assert.equal(html.includes("Custom server"), false);
  assert.equal(js.includes("extensionVersion"), true);
  assert.equal(js.includes("extensionCapabilities"), true);
  assert.equal(js.includes("test_connection"), true);
});
