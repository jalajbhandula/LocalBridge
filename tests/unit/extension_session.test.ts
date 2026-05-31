import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, grantPermission } from "../../packages/shared/src/policy.ts";
import {
  createExtensionPairingSecret,
  verifyExtensionPairingSecret,
} from "../../apps/daemon/src/extension-auth.ts";
import { createSessionStore } from "../../apps/daemon/src/session-store.ts";
import { routeCommand } from "../../apps/daemon/src/router.ts";

test("extension pairing secret is shown once and stored hashed", async () => {
  const config = createDefaultConfig();
  const secret = await createExtensionPairingSecret(config);

  assert.match(secret, /^lb_ext_/);
  assert.notEqual(config.extensionPairingSecretHash, secret);
  assert.equal(await verifyExtensionPairingSecret(config, secret), true);
  assert.equal(await verifyExtensionPairingSecret(config, `${secret}x`), false);
});

test("extension auto-pair appends secrets while manual rotation replaces them", async () => {
  const config = createDefaultConfig();
  const firstSecret = await createExtensionPairingSecret(config);
  const secondSecret = await createExtensionPairingSecret(config, { mode: "append" });

  assert.equal(await verifyExtensionPairingSecret(config, firstSecret), true);
  assert.equal(await verifyExtensionPairingSecret(config, secondSecret), true);

  const rotatedSecret = await createExtensionPairingSecret(config);

  assert.equal(await verifyExtensionPairingSecret(config, firstSecret), false);
  assert.equal(await verifyExtensionPairingSecret(config, secondSecret), false);
  assert.equal(await verifyExtensionPairingSecret(config, rotatedSecret), true);
});

test("session store expires inactive sessions", () => {
  const sessions = createSessionStore(1000, () => 10000);
  sessions.touch("a");
  assert.equal(sessions.has("a"), true);

  sessions.sweep(11001);
  assert.equal(sessions.has("a"), false);
});

test("emergency stop blocks approved commands before extension forwarding", async () => {
  const config = createDefaultConfig();
  config.emergencyStop = true;
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantPermission(config, "http://127.0.0.1:18080", "read");
  let forwarded = false;

  const result = await routeCommand({
    action: "snapshot",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded = true; return { ok: true, data: {} }; } },
  });

  assert.equal(forwarded, false);
  assert.deepEqual(result, {
    ok: false,
    code: "EMERGENCY_STOP",
    error: "Emergency stop is active",
  });
});
