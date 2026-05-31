import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTemporaryApproval, grantPermission, grantTemporaryPermission } from "../../packages/shared/src/policy.ts";
import { loadConfig, saveConfig, getLocalBridgePaths } from "../../apps/daemon/src/config.ts";
import { appendMetadataLog } from "../../apps/daemon/src/logger.ts";
import { pairAgent, listPermissions } from "../../apps/daemon/src/cli.ts";
import { verifyAgentToken } from "../../packages/shared/src/token.ts";

test("config read/write creates local-only daemon directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.port = 17444;
    await saveConfig(paths, config);
    const reloaded = await loadConfig(paths);

    assert.equal(paths.root, root);
    assert.equal(reloaded.host, "127.0.0.1");
    assert.equal(reloaded.port, 17444);
    assert.equal(reloaded.emergencyStop, false);
    assert.equal(reloaded.trustedMode, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("config load/save prunes expired and consumed temporary access", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const consumed = createTemporaryApproval("http://127.0.0.1:18080", "screenshot", 300_000);
    consumed.consumed = true;
    const expired = createTemporaryApproval("http://127.0.0.1:18080", "screenshot", -1000);
    const active = createTemporaryApproval("http://127.0.0.1:18080", "screenshot", 300_000);
    grantTemporaryPermission(config, "http://127.0.0.1:18080", "old-task", ["read"], -1000);
    grantTemporaryPermission(config, "http://127.0.0.1:18080", "new-task", ["read"], 300_000);
    config.temporaryApprovals.push(consumed, expired, active);
    await saveConfig(paths, config);

    const reloaded = await loadConfig(paths);

    assert.deepEqual(reloaded.temporaryApprovals.map((approval) => approval.id), [active.id]);
    assert.deepEqual(reloaded.temporaryPermissions.map((permission) => permission.session), ["new-task"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pairing shows the token once and stores only a hash", async () => {
  const config = await loadConfig(getLocalBridgePaths(await mkdtemp(join(tmpdir(), "localbridge-"))));
  const paired = await pairAgent(config, "agent-a");

  assert.equal(paired.agent, "agent-a");
  assert.match(paired.token, /^lb_/);
  assert.notEqual(config.agents["agent-a"].tokenHash, paired.token);
  assert.equal(await verifyAgentToken(paired.token, config.agents["agent-a"].tokenHash), true);
});

test("metadata log appends only sanitized event metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await appendMetadataLog(paths, {
      event: "command",
      action: "fill",
      origin: "http://127.0.0.1:18080",
      typedValue: "do-not-log",
      authorization: "Bearer lb_secret",
    });
    const logText = await readFile(join(paths.logs, "localbridge.jsonl"), "utf8");

    assert.equal(logText.includes("do-not-log"), false);
    assert.equal(logText.includes("lb_secret"), false);
    assert.equal(logText.includes("http://127.0.0.1:18080"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("permission listing is keyed by origin and capability", () => {
  const config = {
    version: 1,
    host: "127.0.0.1" as const,
    port: 17321,
    emergencyStop: false,
    trustedMode: true,
    sessionTimeoutMs: 900000,
    agents: {},
    permissions: {},
    temporaryApprovals: [],
    temporaryPermissions: [],
    createdAt: "2026-05-23T00:00:00.000Z",
    updatedAt: "2026-05-23T00:00:00.000Z",
  };
  grantPermission(config, "http://127.0.0.1:18080/page", "read");
  grantPermission(config, "http://127.0.0.1:18080/other", "click");

  assert.deepEqual(listPermissions(config), [
    { origin: "http://127.0.0.1:18080", capabilities: ["click", "read"] },
  ]);
});
