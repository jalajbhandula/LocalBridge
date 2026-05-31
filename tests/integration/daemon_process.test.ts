import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalBridgePaths, loadConfig, saveConfig } from "../../apps/daemon/src/config.ts";

test("daemon main process stays alive while listening", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-process-"));
  const paths = getLocalBridgePaths(root);
  const config = await loadConfig(paths);
  config.port = 17992;
  await saveConfig(paths, config);

  const child = spawn(process.execPath, ["apps/daemon/src/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, LOCALBRIDGE_ROOT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForHealth("http://127.0.0.1:17992/health");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(root, { recursive: true, force: true });
  }
});

async function waitForHealth(url: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // Keep polling until the process has either started or timed out.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("daemon health endpoint did not become ready");
}
