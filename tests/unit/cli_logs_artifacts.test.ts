import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalBridgePaths, loadConfig, saveConfig } from "../../apps/daemon/src/config.ts";
import { runCli } from "../../apps/daemon/src/cli.ts";
import { appendMetadataLog } from "../../apps/daemon/src/logger.ts";

test("logs --tail returns the last N entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-logs-"));
  try {
    const paths = getLocalBridgePaths(root);
    for (let i = 0; i < 5; i++) {
      await appendMetadataLog(paths, {
        event: "command",
        action: "snapshot",
        origin: `http://127.0.0.1:1808${i}`,
      });
    }
    const output = await runCli(["logs", "--tail", "2"], paths);
    const lines = output.split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    assert.equal(lines[1].includes("18084"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("logs --json returns parsed entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-logs-"));
  try {
    const paths = getLocalBridgePaths(root);
    await appendMetadataLog(paths, {
      event: "command",
      action: "snapshot",
      origin: "http://127.0.0.1:18080",
    });
    const output = await runCli(["logs", "--json"], paths);
    const parsed = JSON.parse(output);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].action, "snapshot");
    assert.equal(parsed[0].origin, "http://127.0.0.1:18080");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("artifacts list reports stored exports as JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-artifacts-"));
  try {
    const paths = getLocalBridgePaths(root);
    const exports = join(paths.artifacts, "exports");
    await mkdir(exports, { recursive: true });
    await writeFile(join(exports, "2026-01-screenshot.png"), Buffer.from("data"));

    const output = await runCli(["artifacts", "list", "--json"], paths);
    const items = JSON.parse(output);
    assert.equal(items.length, 1);
    assert.equal(items[0].mimeType, "image/png");
    assert.equal(items[0].sizeBytes, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agents list, disable, enable, and remove round-trip through config", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-agents-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.agents["agent-a"] = {
      tokenHash: "stub-hash",
      enabled: true,
      createdAt: "2026-05-23T00:00:00.000Z",
    };
    await saveConfig(paths, config);

    const list = await runCli(["agents", "list"], paths, {
      fetchHealth: async () => null,
    });
    const parsed = JSON.parse(list);
    assert.equal(parsed[0].name, "agent-a");
    assert.equal(parsed[0].enabled, true);

    await runCli(["agents", "disable", "agent-a"], paths, { fetchHealth: async () => null });
    const disabled = await loadConfig(paths);
    assert.equal(disabled.agents["agent-a"].enabled, false);

    await runCli(["agents", "enable", "agent-a"], paths, { fetchHealth: async () => null });
    const enabled = await loadConfig(paths);
    assert.equal(enabled.agents["agent-a"].enabled, true);

    await runCli(["agents", "remove", "agent-a"], paths, { fetchHealth: async () => null });
    const removed = await loadConfig(paths);
    assert.equal(removed.agents["agent-a"], undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
