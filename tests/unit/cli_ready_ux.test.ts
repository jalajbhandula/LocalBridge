import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalBridgePaths, loadConfig, saveConfig } from "../../apps/daemon/src/config.ts";
import { pairAgent, runCli } from "../../apps/daemon/src/cli.ts";
import { createExtensionPairingSecret } from "../../apps/daemon/src/extension-auth.ts";
import { verifyAgentToken } from "../../packages/shared/src/token.ts";
import { createTemporaryApproval, grantTemporaryCapturePermission } from "../../packages/shared/src/policy.ts";

const GOOGLE_ORIGIN = "https:" + "//www.google.com";
const GOOGLE_SEARCH_URL = `${GOOGLE_ORIGIN}/search?q=private`;
const EXAMPLE_ORIGIN = "https:" + "//example.com";
const EXAMPLE_ACCOUNT_URL = `${EXAMPLE_ORIGIN}/account`;
const GOOGLE_LOW_RISK_TASK = JSON.stringify({
  site: GOOGLE_ORIGIN,
  session: "default",
  actions: [
    { action: "navigate", args: { url: GOOGLE_ORIGIN } },
    { action: "fill", args: { origin: GOOGLE_ORIGIN, selector: "textarea[name=q]" } },
  ],
});
const GOOGLE_OPEN_TASK = JSON.stringify({
  site: GOOGLE_ORIGIN,
  session: "open-youtube",
  actions: [
    { action: "navigate", args: { url: GOOGLE_ORIGIN, groupTitle: "YouTube" } },
  ],
});

function processIsRunning(pid: number | undefined): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("doctor reports ready and action-needed states", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const stopped = await runCli(["doctor"], paths, {
      fetchHealth: async () => null,
    });
    assert.match(stopped, /action_needed/);
    assert.match(stopped, /daemon_stopped/);

    const config = await loadConfig(paths);
    config.extensionPairingSecretHash = "hashed-extension-secret";
    await saveConfig(paths, config);
    const ready = await runCli(["doctor"], paths, {
      fetchHealth: async () => ({
        data: {
          extensionConnected: true,
          browserAvailable: true,
        },
      }),
    });
    assert.match(ready, /ready/);
    assert.match(ready, /extension_connected/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status distinguishes unreachable daemon from stopped process and reports agent credential readiness", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    await saveConfig(paths, config);
    await writeFile(join(paths.root, "localbridge.pid"), `${process.pid}\n`);

    const output = await runCli(["status", "--agent", "agent-a"], paths, {
      fetchHealth: async () => null,
      credentialStore: {
        read: async () => paired.token,
        write: async () => {
          throw new Error("write should not be called");
        },
      },
    });
    const status = JSON.parse(output);

    assert.equal(status.daemon, "unreachable");
    assert.equal(status.processRunning, true);
    assert.equal(status.healthReachable, false);
    assert.equal(status.agent, "agent-a");
    assert.equal(status.agentConfigured, true);
    assert.equal(status.credentialAvailable, true);
    assert.equal(status.credentialMatchesConfig, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor reports missing and mismatched agent credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    await pairAgent(config, "agent-a");
    config.extensionPairingSecretHash = "hashed-extension-secret";
    await saveConfig(paths, config);

    const missing = JSON.parse(await runCli(["doctor", "--agent", "agent-a"], paths, {
      fetchHealth: async () => ({ data: { extensionConnected: true } }),
      credentialStore: {
        read: async () => null,
        write: async () => {
          throw new Error("write should not be called");
        },
      },
    }));
    const mismatched = JSON.parse(await runCli(["doctor", "--agent", "agent-a"], paths, {
      fetchHealth: async () => ({ data: { extensionConnected: true } }),
      credentialStore: {
        read: async () => "lb_wrong_token",
        write: async () => {
          throw new Error("write should not be called");
        },
      },
    }));

    assert.equal(missing.status, "action_needed");
    assert.equal(missing.checks.includes("agent_credential_missing"), true);
    assert.equal(missing.agent.credentialAvailable, false);
    assert.equal(mismatched.status, "action_needed");
    assert.equal(mismatched.checks.includes("agent_credential_mismatch"), true);
    assert.equal(mismatched.agent.credentialMatchesConfig, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap starts daemon and opens automatic extension pairing without printing secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const stored: Array<{ agent: string; token: string }> = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["bootstrap", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => null,
        write: async (agent, token) => {
          stored.push({ agent, token });
        },
      },
      startDaemon: async () => "started",
      fetchHealth: async () => null,
    });
    const config = await loadConfig(paths);
    const log = await readFile(join(paths.logs, "localbridge.jsonl"), "utf8").catch(() => "");

    assert.equal(stored.length, 1);
    assert.equal(stored[0].agent, "agent-a");
    assert.match(stored[0].token, /^lb_/);
    assert.equal(await verifyAgentToken(stored[0].token, config.agents["agent-a"].tokenHash), true);
    assert.equal(JSON.stringify(config).includes(stored[0].token), false);
    assert.equal(output.includes(stored[0].token), false);
    assert.equal(log.includes(stored[0].token), false);
    assert.equal(output.includes("lb_ext_"), false);
    assert.equal(Boolean(config.extensionPairingSecretHash), false);
    assert.equal(Date.parse(String(config.extensionAutoPairUntil)) > Date.now(), true);
    assert.match(output, /agent_credential_stored/);
    assert.match(output, /extension_auto_pairing_open/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap restarts a running daemon after opening automatic pairing", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["bootstrap", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => null,
        write: async () => undefined,
      },
      fetchHealth: async () => ({ data: { extensionConnected: false } }),
      startDaemon: async () => {
        calls.push("start");
        return "started";
      },
      restartDaemon: async () => {
        calls.push("restart");
        return "restarted";
      },
    });

    assert.deepEqual(calls, ["restart"]);
    assert.match(output, /daemon_restarted/);
    assert.match(output, /extension_auto_pairing_open/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap opens automatic pairing for a new browser when an old extension secret exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.extensionPairingSecretHash = "stored-extension-hash";
    await saveConfig(paths, config);

    const output = await runCli(["bootstrap", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => null,
        write: async () => undefined,
      },
      fetchHealth: async () => ({ data: { extensionConnected: false } }),
      restartDaemon: async () => {
        calls.push("restart");
        return "restarted";
      },
    });
    const updated = await loadConfig(paths);

    assert.deepEqual(calls, ["restart"]);
    assert.equal(Date.parse(String(updated.extensionAutoPairUntil)) > Date.now(), true);
    assert.match(output, /extension_auto_pairing_open/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap does not restart when daemon and extension are already connected", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.agents["agent-a"] = {
      tokenHash: "stored-hash",
      enabled: true,
      createdAt: "2026-05-24T00:00:00.000Z",
    };
    config.extensionPairingSecretHash = "stored-extension-hash";
    await saveConfig(paths, config);

    const output = await runCli(["bootstrap", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => "lb_existing_agent_token",
        write: async () => {
          throw new Error("credential write should not happen");
        },
      },
      fetchHealth: async () => ({ data: { extensionConnected: true } }),
      startDaemon: async () => {
        calls.push("start");
        return "started";
      },
      restartDaemon: async () => {
        calls.push("restart");
        return "restarted";
      },
    });

    assert.deepEqual(calls, []);
    assert.match(output, /agent_credential_present/);
    assert.doesNotMatch(output, /extension_auto_pairing_open/);
    assert.doesNotMatch(output, /daemon_restarted/);
    assert.doesNotMatch(output, /Start LocalBridge daemon/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor points a ready agent to extension reload when secure auto-pair is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    config.extensionPairingSecretHash = "stored-extension-hash";
    await saveConfig(paths, config);

    const output = await runCli(["doctor", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => paired.token,
        write: async () => undefined,
      },
      fetchHealth: async () => ({ data: { extensionConnected: false } }),
    });

    assert.match(output, /Open or reload the LocalBridge extension/);
    assert.doesNotMatch(output, /Run localbridge bootstrap --agent agent-a to open automatic extension pairing/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap waits for daemon health after restart before reporting actions", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  let healthCalls = 0;
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["bootstrap", "--agent", "agent-a"], paths, {
      credentialStore: {
        read: async () => "lb_existing_agent_token",
        write: async () => undefined,
      },
      fetchHealth: async () => {
        healthCalls += 1;
        if (healthCalls === 1) {
          return { data: { extensionConnected: false } };
        }
        if (healthCalls === 2) {
          return null;
        }
        return { data: { extensionConnected: false } };
      },
      restartDaemon: async () => "restarted",
    });

    assert.match(output, /extension_auto_pairing_open/);
    assert.doesNotMatch(output, /Start LocalBridge daemon/);
    assert.match(output, /Open or reload the LocalBridge extension/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension-pair restarts a running daemon so the new secret is accepted", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["extension-pair"], paths, {
      fetchHealth: async () => ({ data: { extensionConnected: false } }),
      restartDaemon: async () => {
        calls.push("restart");
        return "restarted";
      },
    });

    assert.deepEqual(calls, ["restart"]);
    assert.match(output, /Extension pairing secret: lb_ext_/);
    assert.match(output, /LocalBridge daemon restarted/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stop waits until the daemon process has exited", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const child = spawn(process.execPath, [
    "-e",
    "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200)); setInterval(() => {}, 1000);",
  ], {
    stdio: "ignore",
  });
  try {
    const paths = getLocalBridgePaths(root);
    await writeFile(join(paths.root, "localbridge.pid"), `${child.pid}\n`);

    await runCli(["stop"], paths);

    assert.equal(processIsRunning(child.pid), false);
  } finally {
    if (processIsRunning(child.pid)) {
      child.kill("SIGKILL");
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("command helper reads agent credential and sends bearer auth internally", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    await saveConfig(paths, config);
    let authorization = "";
    const output = await runCli(
      ["command", "--agent", "agent-a", "--json", JSON.stringify({ action: "health", args: {} })],
      paths,
      {
        credentialStore: {
          read: async () => paired.token,
          write: async () => {
            throw new Error("write should not be called");
          },
        },
        fetchHealth: async () => ({ data: { extensionConnected: true } }),
        commandFetch: async (_url, init) => {
          authorization = String((init?.headers as Record<string, string>).authorization);
          return new Response(JSON.stringify({ ok: true, data: { action: "health" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    assert.equal(authorization, `Bearer ${paired.token}`);
    assert.deepEqual(JSON.parse(output), { ok: true, data: { action: "health" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command helper starts a stopped daemon after validating the local agent credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    await saveConfig(paths, config);
    let healthCalls = 0;

    const output = await runCli(
      ["command", "--agent", "agent-a", "--json", JSON.stringify({ action: "health", args: {} })],
      paths,
      {
        credentialStore: {
          read: async () => paired.token,
          write: async () => {
            throw new Error("write should not be called");
          },
        },
        fetchHealth: async () => {
          healthCalls += 1;
          return healthCalls === 1 ? null : { data: { extensionConnected: false } };
        },
        startDaemon: async () => {
          calls.push("start");
          return "started";
        },
        commandFetch: async () => new Response(JSON.stringify({ ok: true, data: { action: "health" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      },
    );

    assert.deepEqual(calls, ["start"]);
    assert.deepEqual(JSON.parse(output), { ok: true, data: { action: "health" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command helper opens auto-pairing and retries once when the extension is disconnected", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    await createExtensionPairingSecret(config);
    await saveConfig(paths, config);
    let commandCalls = 0;
    let healthCalls = 0;

    const output = await runCli(
      ["command", "--agent", "agent-a", "--json", JSON.stringify({ action: "snapshot", args: { origin: EXAMPLE_ORIGIN } })],
      paths,
      {
        credentialStore: {
          read: async () => paired.token,
          write: async () => {
            throw new Error("write should not be called");
          },
        },
        fetchHealth: async () => {
          healthCalls += 1;
          return { data: { extensionConnected: healthCalls >= 3 } };
        },
        restartDaemon: async () => {
          calls.push("restart");
          return "restarted";
        },
        commandFetch: async () => {
          commandCalls += 1;
          const body = commandCalls === 1
            ? { ok: false, code: "EXTENSION_DISCONNECTED", error: "Extension is disconnected" }
            : { ok: true, data: { snapshot: [] } };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    const updated = await loadConfig(paths);
    assert.deepEqual(calls, ["restart"]);
    assert.equal(commandCalls, 2);
    assert.equal(Date.parse(String(updated.extensionAutoPairUntil)) > Date.now(), true);
    assert.deepEqual(JSON.parse(output), { ok: true, data: { snapshot: [] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command helper rejects mismatched local agent credentials before startup or auto-pairing", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    await pairAgent(config, "agent-a");
    await saveConfig(paths, config);

    await assert.rejects(
      runCli(["command", "--agent", "agent-a", "--json", JSON.stringify({ action: "health", args: {} })], paths, {
        credentialStore: {
          read: async () => "lb_wrong_agent_secret",
          write: async () => {
            throw new Error("write should not be called");
          },
        },
        fetchHealth: async () => null,
        startDaemon: async () => {
          calls.push("start");
          return "started";
        },
        commandFetch: async () => {
          throw new Error("command fetch should not be called");
        },
      }),
      /credential does not match/,
    );
    assert.deepEqual(calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command helper refuses to run without an agent credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await assert.rejects(
      runCli(["command", "--agent", "agent-a", "--json", JSON.stringify({ action: "health" })], paths, {
        credentialStore: {
          read: async () => null,
          write: async () => {
            throw new Error("write should not be called");
          },
        },
      }),
      /No credential found/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review command returns ready for a new low-risk site in trusted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "navigate", args: { url: GOOGLE_SEARCH_URL } })],
      paths,
    );
    const review = JSON.parse(output);

    assert.equal(review.status, "ready");
    assert.equal(review.site, GOOGLE_ORIGIN);
    assert.equal(review.permissionNeeded, "read");
    assert.equal(review.action, "open page");
    assert.equal(review.risk, "low");
    assert.deepEqual(review.checks, ["policy_check", "risk_check"]);
    assert.equal(review.prompt, undefined);
    assert.equal(output.includes("q=private"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review command returns a chat approval prompt for a new low-risk site permission in restricted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.trustedMode = false;
    await saveConfig(paths, config);

    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "navigate", args: { url: GOOGLE_SEARCH_URL } })],
      paths,
    );
    const review = JSON.parse(output);

    assert.equal(review.status, "approval_required");
    assert.equal(review.site, GOOGLE_ORIGIN);
    assert.equal(review.permissionNeeded, "read");
    assert.equal(review.action, "open page");
    assert.equal(review.risk, "low");
    assert.deepEqual(review.checks, ["policy_check", "risk_check"]);
    assert.equal(review.recommendedWorkflow, "review-task");
    assert.match(review.taskApprovalHint, /use review-task/i);
    assert.match(review.prompt, /For natural-language one-site browser tasks, use review-task/i);
    assert.match(review.prompt, /Reply "approve" to allow this site permission/);
    assert.equal(output.includes("q=private"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review command reports ready when the site permission is already approved", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.trustedMode = false;
    config.permissions[GOOGLE_ORIGIN] = ["read"];
    await saveConfig(paths, config);

    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "navigate", args: { url: GOOGLE_ORIGIN } })],
      paths,
    );

    assert.deepEqual(JSON.parse(output), {
      status: "ready",
      site: GOOGLE_ORIGIN,
      permissionNeeded: "read",
      action: "open page",
      risk: "low",
      checks: ["policy_check", "risk_check"],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve command grants chat-approved low-risk site permission and reloads running daemon", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "approve",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ action: "navigate", args: { url: GOOGLE_SEARCH_URL } }),
        "--user-approved",
      ],
      paths,
      {
        fetchHealth: async () => ({ data: { extensionConnected: true } }),
        restartDaemon: async () => {
          calls.push("restart");
          return "restarted";
        },
      },
    );
    const config = await loadConfig(paths);
    const approved = JSON.parse(output);

    assert.deepEqual(config.permissions[GOOGLE_ORIGIN], ["read"]);
    assert.deepEqual(calls, ["restart"]);
    assert.equal(approved.status, "approved");
    assert.equal(approved.site, GOOGLE_ORIGIN);
    assert.equal(approved.permissionGranted, true);
    assert.equal(approved.temporaryApprovalCreated, false);
    assert.equal(approved.daemonReloaded, true);
    assert.equal(output.includes("q=private"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve command waits for daemon health after reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  let healthCalls = 0;
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "approve",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ action: "navigate", args: { url: GOOGLE_SEARCH_URL } }),
        "--user-approved",
      ],
      paths,
      {
        fetchHealth: async () => {
          healthCalls += 1;
          if (healthCalls === 1) {
            return { data: { extensionConnected: true } };
          }
          if (healthCalls === 2) {
            return null;
          }
          return { data: { extensionConnected: true } };
        },
        restartDaemon: async () => "restarted",
      },
    );
    const approved = JSON.parse(output);

    assert.equal(approved.daemonReloaded, true);
    assert.equal(healthCalls, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve command creates temporary approval for high-risk actions after user approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "approve",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ action: "screenshot", args: { url: EXAMPLE_ACCOUNT_URL } }),
        "--user-approved",
      ],
      paths,
      {
        fetchHealth: async () => null,
      },
    );
    const config = await loadConfig(paths);
    const approved = JSON.parse(output);

    assert.equal(config.permissions[EXAMPLE_ORIGIN], undefined);
    assert.equal(config.temporaryApprovals.length, 1);
    assert.equal(config.temporaryApprovals[0].origin, EXAMPLE_ORIGIN);
    assert.equal(config.temporaryApprovals[0].action, "screenshot");
    assert.equal(approved.status, "approved");
    assert.equal(approved.risk, "high");
    assert.equal(approved.temporaryApprovalCreated, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review command reports ready while a high-risk temporary approval is active", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await runCli(
      [
        "approve",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ action: "screenshot", args: { origin: EXAMPLE_ORIGIN } }),
        "--user-approved",
      ],
      paths,
      {
        fetchHealth: async () => null,
      },
    );

    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "screenshot", args: { origin: EXAMPLE_ORIGIN } })],
      paths,
    );
    const review = JSON.parse(output);

    assert.equal(review.status, "ready");
    assert.equal(review.prompt, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review command treats active high-risk temporary approval as sufficient without persistent permission", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.temporaryApprovals.push(createTemporaryApproval(EXAMPLE_ORIGIN, "screenshot"));
    await saveConfig(paths, config);

    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "screenshot", args: { origin: EXAMPLE_ORIGIN } })],
      paths,
    );
    const review = JSON.parse(output);

    assert.equal(config.permissions[EXAMPLE_ORIGIN], undefined);
    assert.equal(review.status, "ready");
    assert.equal(review.prompt, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review-capture describes bounded screenshot batch approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "review-capture",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ startUrl: GOOGLE_SEARCH_URL, session: "capture-google" }),
      ],
      paths,
      { captureWorkspaceRoot: root },
    );
    const review = JSON.parse(output);

    assert.equal(review.status, "approval_required");
    assert.equal(review.origin, GOOGLE_ORIGIN);
    assert.equal(review.session, "capture-google");
    assert.equal(review.maxPages, 25);
    assert.equal(review.durationSeconds, 300);
    assert.equal(review.risk, "high");
    assert.match(review.outputDir, /localbridge-captures\/www-google-com\//);
    assert.match(review.prompt, /screenshots can capture private page content/);
    assert.equal(output.includes("q=private"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve-capture creates scoped screenshot batch approval and temporary permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "approve-capture",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ startUrl: GOOGLE_SEARCH_URL, session: "capture-google", maxPages: 3 }),
        "--user-approved",
      ],
      paths,
      {
        captureWorkspaceRoot: root,
        fetchHealth: async () => null,
      },
    );
    const config = await loadConfig(paths);
    const approved = JSON.parse(output);

    assert.equal(config.permissions[GOOGLE_ORIGIN], undefined);
    assert.deepEqual(config.temporaryPermissions[0].capabilities, ["export", "read"]);
    assert.equal(config.temporaryPermissions[0].session, "capture-google");
    assert.equal(config.temporaryApprovals[0].scope, "batch");
    assert.equal(config.temporaryApprovals[0].session, "capture-google");
    assert.equal(config.temporaryApprovals[0].maxUses, 3);
    assert.equal(config.temporaryApprovals[0].usedCount, 0);
    assert.equal(approved.status, "approved");
    assert.equal(approved.origin, GOOGLE_ORIGIN);
    assert.equal(approved.maxPages, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("capture-site saves screenshots in a structured workspace directory without returning base64", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: Array<{ action: string; args: Record<string, unknown>; session?: string }> = [];
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    grantTemporaryCapturePermission(config, GOOGLE_ORIGIN, "capture-google");
    config.temporaryApprovals.push(createTemporaryApproval(GOOGLE_ORIGIN, "screenshot", 300_000, {
      scope: "batch",
      session: "capture-google",
      maxUses: 2,
    }));
    await saveConfig(paths, config);
    const responses = [
      { ok: true, data: { id: 1, url: GOOGLE_ORIGIN, origin: GOOGLE_ORIGIN } },
      {
        ok: true,
        data: {
          mimeType: "image/png",
          base64: Buffer.from("page-one").toString("base64"),
          dataLength: 12,
        },
      },
      {
        ok: true,
        data: {
          links: [
            `${GOOGLE_ORIGIN}/about`,
            `${EXAMPLE_ORIGIN}/outside`,
            `${GOOGLE_ORIGIN}/logout`,
            `${GOOGLE_ORIGIN}/account?token=secret`,
          ],
        },
      },
      { ok: true, data: { id: 1, url: `${GOOGLE_ORIGIN}/about`, origin: GOOGLE_ORIGIN } },
      {
        ok: true,
        data: {
          mimeType: "image/png",
          base64: Buffer.from("page-two").toString("base64"),
          dataLength: 12,
        },
      },
      { ok: true, data: { links: [] } },
    ];
    const output = await runCli(
      [
        "capture-site",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ startUrl: GOOGLE_ORIGIN, session: "capture-google", maxPages: 2 }),
      ],
      paths,
      {
        captureWorkspaceRoot: root,
        credentialStore: {
          read: async () => paired.token,
          write: async () => {},
        },
        fetchHealth: async () => ({ data: { extensionConnected: true } }),
        commandFetch: async (_url, init) => {
          calls.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify(responses.shift()), { status: 200 });
        },
      },
    );
    const result = JSON.parse(output);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    const firstPng = await readFile(result.captured[0].path, "utf8");

    assert.equal(result.status, "captured");
    assert.equal(result.captured.length, 2);
    assert.equal(firstPng, "page-one");
    assert.equal(output.includes("base64"), false);
    assert.equal(output.includes(Buffer.from("page-one").toString("base64")), false);
    assert.equal(manifest.captured.length, 2);
    assert.equal(manifest.skipped.some((entry: { reason: string }) => entry.reason === "external_origin"), true);
    assert.equal(manifest.skipped.some((entry: { reason: string }) => entry.reason === "sensitive_url"), true);
    assert.equal(JSON.stringify(manifest).includes("token=secret"), false);
    assert.deepEqual(calls.map((call) => call.action), [
      "navigate",
      "screenshot",
      "list_links",
      "navigate",
      "screenshot",
      "list_links",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("capture-site returns approval_required before creating output when scoped approval is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      [
        "capture-site",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ startUrl: GOOGLE_ORIGIN, session: "capture-google", maxPages: 2 }),
      ],
      paths,
      { captureWorkspaceRoot: root },
    );
    const result = JSON.parse(output);

    assert.equal(result.status, "approval_required");
    await assert.rejects(access(result.outputDir), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("capture-site validates screenshot payloads and dedupes skipped URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    const paired = await pairAgent(config, "agent-a");
    grantTemporaryCapturePermission(config, GOOGLE_ORIGIN, "capture-google");
    config.temporaryApprovals.push(createTemporaryApproval(GOOGLE_ORIGIN, "screenshot", 300_000, {
      scope: "batch",
      session: "capture-google",
      maxUses: 2,
    }));
    await saveConfig(paths, config);
    const responses = [
      { ok: true, data: { id: 1, url: GOOGLE_ORIGIN, origin: GOOGLE_ORIGIN } },
      { ok: true, data: { mimeType: "image/png", base64: "not-base64!!" } },
      {
        ok: true,
        data: {
          links: [
            `${EXAMPLE_ORIGIN}/outside`,
            `${EXAMPLE_ORIGIN}/outside`,
            `${GOOGLE_ORIGIN}/account?access_token=secret`,
            `${GOOGLE_ORIGIN}/account?access_token=secret`,
          ],
        },
      },
    ];

    const output = await runCli(
      [
        "capture-site",
        "--agent",
        "agent-a",
        "--json",
        JSON.stringify({ startUrl: GOOGLE_ORIGIN, session: "capture-google", maxPages: 2 }),
      ],
      paths,
      {
        captureWorkspaceRoot: root,
        credentialStore: {
          read: async () => paired.token,
          write: async () => {},
        },
        fetchHealth: async () => ({ data: { extensionConnected: true } }),
        commandFetch: async () => new Response(JSON.stringify(responses.shift()), { status: 200 }),
      },
    );
    const result = JSON.parse(output);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));

    assert.equal(result.status, "captured");
    assert.equal(result.captured.length, 0);
    assert.equal(result.errors.some((entry: { error: string }) => entry.error.includes("Invalid screenshot payload")), true);
    assert.equal(manifest.skipped.filter((entry: { reason: string }) => entry.reason === "external_origin").length, 1);
    assert.equal(manifest.skipped.filter((entry: { reason: string }) => entry.reason === "sensitive_url").length, 1);
    assert.equal(JSON.stringify(manifest).includes("access_token=secret"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("capture review rejects token-bearing start URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await assert.rejects(
      runCli(
        [
          "review-capture",
          "--agent",
          "agent-a",
          "--json",
          JSON.stringify({ startUrl: `${GOOGLE_ORIGIN}/account?api_key=secret`, session: "capture-google" }),
        ],
        paths,
        { captureWorkspaceRoot: root },
      ),
      /sensitive query/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve command requires explicit user approval flag", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await assert.rejects(
      runCli(["approve", "--agent", "agent-a", "--json", JSON.stringify({ action: "navigate", args: { url: GOOGLE_ORIGIN } })], paths),
      /Missing --user-approved/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("permissions command reloads a running daemon after CLI permission changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["permissions", "allow", GOOGLE_ORIGIN, "read"], paths, {
      fetchHealth: async () => ({ data: { extensionConnected: true } }),
      restartDaemon: async () => {
        calls.push("restart");
        return "restarted";
      },
    });

    assert.deepEqual(calls, ["restart"]);
    assert.match(output, /Allowed read for https:\/\/www\.google\.com/);
    assert.match(output, /LocalBridge daemon reloaded/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trust commands read and update trusted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const initial = JSON.parse(await runCli(["trust", "status"], paths));
    assert.equal(initial.trustedMode, true);

    const disabledOutput = await runCli(["trust", "disable"], paths, {
      fetchHealth: async () => null,
    });
    const disabled = await loadConfig(paths);
    assert.equal(disabled.trustedMode, false);
    assert.match(disabledOutput, /Trusted mode disabled/);

    const enabledOutput = await runCli(["trust", "enable"], paths, {
      fetchHealth: async () => null,
    });
    const enabled = await loadConfig(paths);
    assert.equal(enabled.trustedMode, true);
    assert.match(enabledOutput, /Trusted mode enabled/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status and doctor expose trusted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const status = JSON.parse(await runCli(["status"], paths, { fetchHealth: async () => null }));
    const doctor = JSON.parse(await runCli(["doctor"], paths, { fetchHealth: async () => null }));

    assert.equal(status.trustedMode, true);
    assert.equal(doctor.trustedMode, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review-task returns one chat prompt for the low-risk site bundle in restricted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const config = await loadConfig(paths);
    config.trustedMode = false;
    await saveConfig(paths, config);
    const output = await runCli(["review-task", "--agent", "agent-a", "--json", GOOGLE_LOW_RISK_TASK], paths);
    const review = JSON.parse(output);

    assert.equal(review.status, "approval_required");
    assert.equal(review.site, GOOGLE_ORIGIN);
    assert.equal(review.session, "default");
    assert.equal(review.risk, "low");
    assert.equal(review.groupTitle, "Google");
    assert.deepEqual(review.permissionsNeeded, ["read", "click", "type"]);
    assert.deepEqual(review.scopeOptions, ["session", "remember-low-risk"]);
    assert.match(review.prompt, /Browser tabs will be grouped as: Google/);
    assert.match(review.prompt, /approve for this task/);
    assert.match(review.prompt, /approve and remember low-risk for this site/);
    assert.equal(output.includes("textarea"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review-task handles a one-action open-page task without prompts in trusted mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["review-task", "--agent", "agent-a", "--json", GOOGLE_OPEN_TASK], paths);
    const review = JSON.parse(output);

    assert.equal(review.status, "ready");
    assert.equal(review.site, GOOGLE_ORIGIN);
    assert.equal(review.session, "open-youtube");
    assert.equal(review.groupTitle, "YouTube");
    assert.deepEqual(review.permissionsNeeded, ["read", "click", "type"]);
    assert.equal(review.prompt, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve-task with session scope creates temporary low-risk permissions only", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const calls: string[] = [];
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      ["approve-task", "--agent", "agent-a", "--json", GOOGLE_LOW_RISK_TASK, "--scope", "session", "--user-approved"],
      paths,
      {
        fetchHealth: async () => ({ data: { extensionConnected: true } }),
        restartDaemon: async () => {
          calls.push("restart");
          return "restarted";
        },
      },
    );
    const config = await loadConfig(paths);
    const approved = JSON.parse(output);

    assert.equal(config.permissions[GOOGLE_ORIGIN], undefined);
    assert.equal(config.temporaryPermissions.length, 1);
    assert.equal(config.temporaryPermissions[0].origin, GOOGLE_ORIGIN);
    assert.equal(config.temporaryPermissions[0].session, "default");
    assert.deepEqual(config.temporaryPermissions[0].capabilities, ["read", "click", "type"]);
    assert.equal(Date.parse(config.temporaryPermissions[0].expiresAt) > Date.now(), true);
    assert.deepEqual(calls, ["restart"]);
    assert.equal(approved.status, "approved");
    assert.equal(approved.scope, "session");
    assert.deepEqual(approved.permissionsGranted, ["read", "click", "type"]);
    assert.equal(approved.daemonReloaded, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve-task with remembered scope persists low-risk permissions for the site", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(
      ["approve-task", "--agent", "agent-a", "--json", GOOGLE_LOW_RISK_TASK, "--scope", "remember-low-risk", "--user-approved"],
      paths,
      {
        fetchHealth: async () => null,
      },
    );
    const config = await loadConfig(paths);
    const approved = JSON.parse(output);

    assert.deepEqual(config.permissions[GOOGLE_ORIGIN], ["click", "read", "type"]);
    assert.equal(config.temporaryPermissions.length, 0);
    assert.equal(approved.status, "approved");
    assert.equal(approved.scope, "remember-low-risk");
    assert.deepEqual(approved.permissionsGranted, ["read", "click", "type"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("task approval does not satisfy high-risk action approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await runCli(
      ["approve-task", "--agent", "agent-a", "--json", GOOGLE_LOW_RISK_TASK, "--scope", "session", "--user-approved"],
      paths,
      {
        fetchHealth: async () => null,
      },
    );

    const output = await runCli(
      ["review", "--agent", "agent-a", "--json", JSON.stringify({ action: "screenshot", args: { origin: GOOGLE_ORIGIN }, session: "default" })],
      paths,
    );
    const review = JSON.parse(output);

    assert.equal(review.status, "approval_required");
    assert.equal(review.risk, "high");
    assert.equal(review.permissionNeeded, "export");
    assert.match(review.prompt, /sensitive confirmation/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("approve-task requires explicit user approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  try {
    const paths = getLocalBridgePaths(root);
    await assert.rejects(
      runCli(["approve-task", "--agent", "agent-a", "--json", GOOGLE_LOW_RISK_TASK, "--scope", "session"], paths),
      /Missing --user-approved/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("install-agent writes built-in compact communication guidance without external skill dependency", async () => {
  const root = await mkdtemp(join(tmpdir(), "localbridge-"));
  const skillRoot = await mkdtemp(join(tmpdir(), "localbridge-skills-"));
  try {
    const paths = getLocalBridgePaths(root);
    const output = await runCli(["install-agent"], paths, { agentSkillRoot: skillRoot });
    const agentDoc = await readFile(join(paths.agentDocs, "LOCALBRIDGE_AGENT.md"), "utf8");
    const skillDoc = await readFile(join(skillRoot, "localbridge", "SKILL.md"), "utf8");

    assert.match(output, /Installed agent instructions/);
    for (const source of [agentDoc, skillDoc]) {
      assert.equal(source.includes("compact LocalBridge replies"), true);
      assert.equal(source.includes("Keep security approvals explicit and readable"), true);
      assert.equal(source.includes("caveman-style"), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(skillRoot, { recursive: true, force: true });
  }
});
