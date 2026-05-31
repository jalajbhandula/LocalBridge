import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, grantPermission } from "../../packages/shared/src/policy.ts";
import { createExtensionPairingSecret } from "../../apps/daemon/src/extension-auth.ts";
import { handleExtensionManagementRequest } from "../../apps/daemon/src/extension-api.ts";

test("/extension/summary aggregates agents, permissions, and approvals", async () => {
  const config = createDefaultConfig();
  config.agents["agent-a"] = {
    tokenHash: "stub-hash",
    enabled: true,
    createdAt: "2026-05-23T00:00:00.000Z",
  };
  grantPermission(config, "http://127.0.0.1:18080", "read");
  const secret = await createExtensionPairingSecret(config);

  const result = await handleExtensionManagementRequest({
    config,
    headers: { "x-localbridge-extension-secret": secret },
    body: {},
    path: "/extension/summary",
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.data.agents, [
      { name: "agent-a", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" },
    ]);
    assert.deepEqual(result.data.permissions, { "http://127.0.0.1:18080": ["read"] });
    assert.equal(Array.isArray(result.data.temporaryApprovals), true);
    assert.equal(Array.isArray(result.data.logs), true);
  }
});

test("/extension/summary still requires pairing-secret authentication", async () => {
  const config = createDefaultConfig();
  await createExtensionPairingSecret(config);

  const result = await handleExtensionManagementRequest({
    config,
    headers: {},
    body: {},
    path: "/extension/summary",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "INVALID_TOKEN");
});
