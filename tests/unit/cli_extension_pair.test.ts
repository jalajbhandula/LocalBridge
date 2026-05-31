import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalBridgePaths, loadConfig } from "../../apps/daemon/src/config.ts";
import { runCli } from "../../apps/daemon/src/cli.ts";
import { verifyExtensionPairingSecret } from "../../apps/daemon/src/extension-auth.ts";

test("CLI can create a one-time extension pairing secret", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["extension-pair"], paths);
    const secret = output.match(/lb_ext_[A-Za-z0-9_-]+/)?.[0];
    const config = await loadConfig(paths);

    assert.ok(secret);
    assert.equal(config.extensionPairingSecretHash === secret, false);
    assert.equal(await verifyExtensionPairingSecret(config, secret), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
