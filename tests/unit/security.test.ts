import test from "node:test";
import assert from "node:assert/strict";
import {
  createAgentToken,
  hashToken,
  verifyAgentToken,
} from "../../packages/shared/src/token.ts";
import {
  checkPermission,
  consumeTemporaryApproval,
  createDefaultConfig,
  createTemporaryApproval,
  grantTemporaryPermission,
  grantPermission,
  requireConfirmation,
  revokeTemporaryApproval,
} from "../../packages/shared/src/policy.ts";
import {
  redactSnapshot,
  sanitizeArgsForLog,
  sanitizeMetadataLog,
} from "../../packages/shared/src/redaction.ts";
import { parseOrigin } from "../../packages/shared/src/origin.ts";

const GOOGLE_ORIGIN = "https:" + "//www.google.com";
const EXAMPLE_ORIGIN = "https:" + "//example.com";

test("tokens are shown once and stored as non-reversible hashes", async () => {
  const token = createAgentToken();
  const storedHash = await hashToken(token.plaintext);

  assert.match(token.plaintext, /^lb_[A-Za-z0-9_-]{32,}$/);
  assert.notEqual(storedHash, token.plaintext);
  assert.equal(await verifyAgentToken(token.plaintext, storedHash), true);
  assert.equal(await verifyAgentToken(`${token.plaintext}x`, storedHash), false);
});

test("trusted mode is default and lets enabled agents use normal site capabilities", () => {
  const config = createDefaultConfig();
  const origin = parseOrigin("http://127.0.0.1:18080/path");

  assert.equal(config.trustedMode, true);
  assert.equal(checkPermission(config, "unknown", origin, "read").ok, false);
  config.agents.local = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  assert.equal(checkPermission(config, "local", origin, "read").ok, true);
  assert.equal(checkPermission(config, "local", origin, "click").ok, true);
  assert.equal(checkPermission(config, "local", origin, "type").ok, true);
});

test("trusted mode still denies disabled agents and emergency stop", () => {
  const config = createDefaultConfig();
  const origin = parseOrigin("http://127.0.0.1:18080/path");
  config.agents.local = { tokenHash: "hash", enabled: false, createdAt: "2026-05-23T00:00:00.000Z" };

  assert.equal(checkPermission(config, "local", origin, "read").ok, false);

  config.agents.local.enabled = true;
  config.emergencyStop = true;
  assert.equal(checkPermission(config, "local", origin, "read").ok, false);
});

test("restricted mode keeps new sites denied by default", () => {
  const config = createDefaultConfig();
  const origin = parseOrigin("http://127.0.0.1:18080/path");

  config.trustedMode = false;
  assert.equal(checkPermission(config, "unknown", origin, "read").ok, false);
  config.agents.local = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  assert.equal(checkPermission(config, "local", origin, "read").ok, false);
});

test("permissions are per-origin and per-capability", () => {
  const config = createDefaultConfig();
  config.trustedMode = false;
  config.agents.local = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantPermission(config, "http://127.0.0.1:18080", "read");

  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "read").ok, true);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "click").ok, false);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18081", "read").ok, false);
});

test("temporary task permissions are per-origin, per-capability, and per-session", () => {
  const config = createDefaultConfig();
  config.trustedMode = false;
  config.agents.local = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantTemporaryPermission(config, "http://127.0.0.1:18080", "task-a", ["read", "type"]);

  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "read", "task-a").ok, true);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "type", "task-a").ok, true);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "click", "task-a").ok, false);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18080/page", "read", "task-b").ok, false);
  assert.equal(checkPermission(config, "local", "http://127.0.0.1:18081/page", "read", "task-a").ok, false);
});

test("high-risk actions always require explicit confirmation", () => {
  assert.equal(requireConfirmation("upload", { files: ["/tmp/a.txt"] }), true);
  assert.equal(requireConfirmation("fill", { privateField: true, value: "secret" }), true);
  assert.equal(requireConfirmation("screenshot", {}), true);
  assert.equal(requireConfirmation("save_as_pdf", {}), true);
  assert.equal(requireConfirmation("evaluate", { expression: "document.title" }), true);
  assert.equal(requireConfirmation("click", { destructive: true }), true);
  assert.equal(requireConfirmation("click", { submit: true }), true);
  assert.equal(requireConfirmation("network detail", { includeBody: true }), true);
});

test("batch screenshot approvals are scoped by origin, session, and max uses", () => {
  const config = createDefaultConfig();
  const approval = createTemporaryApproval(`${GOOGLE_ORIGIN}/search?q=private`, "screenshot", 300_000, {
    scope: "batch",
    session: "capture-google",
    maxUses: 2,
  });
  config.temporaryApprovals.push(approval);

  assert.equal(consumeTemporaryApproval(config, GOOGLE_ORIGIN, "screenshot", "other-session"), false);
  assert.equal(consumeTemporaryApproval(config, EXAMPLE_ORIGIN, "screenshot", "capture-google"), false);
  assert.equal(consumeTemporaryApproval(config, GOOGLE_ORIGIN, "screenshot", "capture-google"), true);
  assert.equal(config.temporaryApprovals[0].usedCount, 1);
  assert.equal(config.temporaryApprovals[0].consumed, undefined);
  assert.equal(consumeTemporaryApproval(config, GOOGLE_ORIGIN, "screenshot", "capture-google"), true);
  assert.equal(config.temporaryApprovals[0].usedCount, 2);
  assert.equal(config.temporaryApprovals[0].consumed, true);
  assert.equal(consumeTemporaryApproval(config, GOOGLE_ORIGIN, "screenshot", "capture-google"), false);
});

test("temporary approvals can be revoked by id", () => {
  const config = createDefaultConfig();
  const approval = createTemporaryApproval(GOOGLE_ORIGIN, "screenshot", 300_000, {
    scope: "batch",
    session: "capture-google",
    maxUses: 25,
  });
  config.temporaryApprovals.push(approval);

  assert.equal(revokeTemporaryApproval(config, approval.id), true);
  assert.equal(consumeTemporaryApproval(config, GOOGLE_ORIGIN, "screenshot", "capture-google"), false);
});

test("snapshots and logs redact page text, form values, credentials, and binary data", () => {
  const snapshot = redactSnapshot({
    url: "http://127.0.0.1:18080/private",
    title: "Bank Account",
    text: "Balance is 1234",
    nodes: [
      { tag: "input", type: "password", value: "hunter2", text: "Password" },
      { tag: "button", text: "Pay now", value: "999" },
    ],
  });

  assert.equal(snapshot.title, "[redacted]");
  assert.equal(snapshot.text, "[redacted]");
  assert.equal(snapshot.nodes[0].value, "[redacted]");
  assert.equal(snapshot.nodes[1].text, "[redacted]");

  const args = sanitizeArgsForLog({
    value: "typed secret",
    password: "hunter2",
    token: "lb_secret",
    screenshot: "base64",
    pdf: "binary",
    url: "http://127.0.0.1:18080",
    capability: "read",
  });

  assert.deepEqual(args, {
    value: "[redacted]",
    password: "[redacted]",
    token: "[redacted]",
    screenshot: "[redacted]",
    pdf: "[redacted]",
    url: "http://127.0.0.1:18080",
    capability: "read",
  });

  const log = sanitizeMetadataLog({
    action: "fill",
    origin: "http://127.0.0.1:18080",
    typedValue: "secret",
    requestHeaders: { authorization: "Bearer token" },
    networkBody: "body",
  });

  assert.equal(JSON.stringify(log).includes("secret"), false);
  assert.equal(JSON.stringify(log).includes("Bearer"), false);
  assert.equal(JSON.stringify(log).includes("body"), false);
});

test("origin parsing rejects non-web origins for page permissions", () => {
  assert.equal(parseOrigin("http://127.0.0.1:18080/path"), "http://127.0.0.1:18080");
  assert.equal(parseOrigin("http://127.0.0.1:8080/a"), "http://127.0.0.1:8080");
  assert.throws(() => parseOrigin("file:///etc/passwd"), /unsupported origin/i);
  assert.throws(() => parseOrigin("chrome://extensions"), /unsupported origin/i);
});
