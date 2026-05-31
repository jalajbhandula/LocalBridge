import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig } from "../../packages/shared/src/policy.ts";
import { createExtensionPairingSecret } from "../../apps/daemon/src/extension-auth.ts";
import { handleExtensionManagementRequest } from "../../apps/daemon/src/extension-api.ts";

test("extension management API requires pairing-secret auth", async () => {
  const config = createDefaultConfig();
  await createExtensionPairingSecret(config);

  const result = await handleExtensionManagementRequest({
    config,
    headers: {},
    body: { origin: "http://127.0.0.1:18080", capability: "read", allow: true },
    path: "/extension/permission",
  });

  assert.deepEqual(result, {
    ok: false,
    code: "INVALID_TOKEN",
    error: "Invalid extension pairing secret",
  });
});

test("extension popup can grant site permission and temporary approval", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  const permission = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", capability: "read", allow: true },
    path: "/extension/permission",
  });
  const approval = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot" },
    path: "/extension/temporary-approval",
  });

  assert.equal(permission.ok, true);
  assert.equal(approval.ok, true);
  assert.equal(config.temporaryApprovals.length, 1);
  assert.equal(config.temporaryApprovals[0].action, "screenshot");
  assert.deepEqual(config.permissions["http://127.0.0.1:18080"], ["read"]);
  assert.equal(approval.data.capability, "export");
});

test("extension temporary approval renews matching active approvals instead of stacking duplicates", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  const first = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot" },
    path: "/extension/temporary-approval",
  });
  const second = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot" },
    path: "/extension/temporary-approval",
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.data.created, true);
  assert.equal(second.data.created, false);
  assert.equal(first.data.approvalId, second.data.approvalId);
  assert.equal(config.temporaryApprovals.length, 1);
});

test("extension temporary approval keeps separate scopes and sessions isolated", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot", scope: "batch", session: "capture-a" },
    path: "/extension/temporary-approval",
  });
  await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot", scope: "batch", session: "capture-b" },
    path: "/extension/temporary-approval",
  });
  const renewed = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "http://127.0.0.1:18080", action: "screenshot", scope: "batch", session: "capture-a" },
    path: "/extension/temporary-approval",
  });

  assert.equal(renewed.ok, true);
  if (!renewed.ok) {
    throw new Error("Temporary approval renewal failed");
  }
  assert.equal(renewed.data.created, false);
  assert.equal(config.temporaryApprovals.length, 2);
});

test("extension status rejects invalid origins with stable invalid-args errors", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  const result = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { origin: "chrome://extensions" },
    path: "/extension/status",
  });

  assert.deepEqual(result, {
    ok: false,
    code: "INVALID_ARGS",
    error: "Invalid origin",
  });
});

test("extension popup can revoke temporary approvals", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);
  const approval = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: {
      origin: "http://127.0.0.1:18080",
      action: "screenshot",
      scope: "batch",
      session: "capture-site",
      maxUses: 25,
    },
    path: "/extension/temporary-approval",
  });
  assert.equal(approval.ok, true);
  if (!approval.ok) {
    throw new Error("Temporary approval creation failed");
  }
  const revoked = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { approvalId: approval.data.approvalId },
    path: "/extension/revoke-approval",
  });

  assert.equal(revoked.ok, true);
  assert.equal(config.temporaryApprovals[0].consumed, true);
});

test("extension revoke reports an inactive approval as invalid args", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  const revoked = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { approvalId: "missing" },
    path: "/extension/revoke-approval",
  });

  assert.deepEqual(revoked, {
    ok: false,
    code: "INVALID_ARGS",
    error: "Approval is not active",
  });
});

test("extension popup can toggle emergency stop", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  const result = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: { enabled: true },
    path: "/extension/emergency-stop",
  });

  assert.equal(result.ok, true);
  assert.equal(config.emergencyStop, true);
});
