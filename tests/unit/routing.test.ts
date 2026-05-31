import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { routeCommand } from "../../apps/daemon/src/router.ts";
import { createDefaultConfig, createTemporaryApproval, grantPermission, grantTemporaryCapturePermission } from "../../packages/shared/src/policy.ts";

test("unsupported actions fail with a stable error code", async () => {
  const result = await routeCommand({
    action: "unsupported",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config: createDefaultConfig(),
    extension: null,
  });

  assert.deepEqual(result, {
    ok: false,
    code: "UNSUPPORTED_ACTION",
    error: "Unsupported action",
  });
});

test("read actions are denied before they reach the extension", async () => {
  const config = createDefaultConfig();
  config.trustedMode = false;
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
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
  assert.equal(result.ok, false);
  assert.equal(result.code, "POLICY_DENIED");
});

test("trusted mode forwards normal commands without site permissions", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  const forwarded: string[] = [];
  const extension = {
    send: async (command: { action: string }) => {
      forwarded.push(command.action);
      return { ok: true as const, data: { ok: true } };
    },
  };

  for (const command of [
    { action: "navigate", args: { url: "http://127.0.0.1:18080" } },
    { action: "snapshot", args: { origin: "http://127.0.0.1:18080" } },
    { action: "click", args: { origin: "http://127.0.0.1:18080", selector: "#go" } },
    { action: "fill", args: { origin: "http://127.0.0.1:18080", selector: "#q", text: "hello" } },
  ]) {
    const result = await routeCommand({
      action: command.action,
      args: command.args,
      agentName: "agent",
      origin: "http://127.0.0.1:18080",
      config,
      extension,
    });
    assert.equal(result.ok, true);
  }

  assert.deepEqual(forwarded, ["navigate", "snapshot", "click", "fill"]);
});

test("dry-run click returns a preview without extension mutation", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantPermission(config, "http://127.0.0.1:18080", "click");
  let forwarded = false;

  const result = await routeCommand({
    action: "click",
    args: { selector: "#buy", dryRun: true },
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded = true; return { ok: true, data: {} }; } },
  });

  assert.equal(forwarded, false);
  assert.deepEqual(result, {
    ok: true,
    data: {
      dryRun: true,
      action: "click",
      selector: "#buy",
      capability: "click",
    },
  });
});

test("sensitive commands return confirmation required without temporary approval", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  const cases = [
    { action: "screenshot", args: { origin: "http://127.0.0.1:18080" } },
    { action: "save_as_pdf", args: { origin: "http://127.0.0.1:18080" } },
    { action: "upload", args: { origin: "http://127.0.0.1:18080", selector: "#file", files: ["/tmp/a.txt"] } },
    { action: "evaluate", args: { origin: "http://127.0.0.1:18080", expression: "document.title" } },
    { action: "fill", args: { origin: "http://127.0.0.1:18080", selector: "#password", text: "secret" } },
    { action: "click", args: { origin: "http://127.0.0.1:18080", selector: "#submit", submit: true } },
    { action: "click", args: { origin: "http://127.0.0.1:18080", selector: "#delete", destructive: true } },
    { action: "network detail", args: { origin: "http://127.0.0.1:18080", requestId: "req-1" } },
  ];

  for (const command of cases) {
    const result = await routeCommand({
      action: command.action,
      args: command.args,
      agentName: "agent",
      origin: "http://127.0.0.1:18080",
      config,
      extension: { send: async () => ({ ok: true, data: {} }) },
    });

    assert.equal(result.ok, false, command.action);
    assert.equal(result.code, "CONFIRMATION_REQUIRED", command.action);
  }
});

test("active high-risk temporary approval is sufficient without persistent export permission", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  config.temporaryApprovals.push(createTemporaryApproval("http://127.0.0.1:18080", "screenshot"));
  let forwarded = 0;

  const result = await routeCommand({
    action: "screenshot",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded += 1; return { ok: true, data: { ok: true } }; } },
  });
  const exhausted = await routeCommand({
    action: "screenshot",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded += 1; return { ok: true, data: { ok: true } }; } },
  });

  assert.equal(result.ok, true);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, "CONFIRMATION_REQUIRED");
  assert.equal(config.permissions["http://127.0.0.1:18080"], undefined);
  assert.equal(forwarded, 1);
});

test("high-risk approval is not consumed while extension is disconnected", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  config.temporaryApprovals.push(createTemporaryApproval("http://127.0.0.1:18080", "screenshot"));

  const disconnected = await routeCommand({
    action: "screenshot",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: null,
  });
  const connected = await routeCommand({
    action: "screenshot",
    args: {},
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => ({ ok: true, data: { ok: true } }) },
  });

  assert.equal(disconnected.ok, false);
  assert.equal(disconnected.code, "EXTENSION_DISCONNECTED");
  assert.equal(connected.ok, true);
  assert.equal(config.temporaryApprovals[0].consumed, true);
});

test("batch screenshot approval allows screenshots only for the approved session", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantTemporaryCapturePermission(config, "http://127.0.0.1:18080", "capture-site");
  config.temporaryApprovals.push(createTemporaryApproval("http://127.0.0.1:18080", "screenshot", 300_000, {
    scope: "batch",
    session: "capture-site",
    maxUses: 1,
  }));
  let forwarded = 0;

  const wrongSession = await routeCommand({
    action: "screenshot",
    args: {},
    session: "other",
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded += 1; return { ok: true, data: { ok: true } }; } },
  });
  const approvedSession = await routeCommand({
    action: "screenshot",
    args: {},
    session: "capture-site",
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded += 1; return { ok: true, data: { ok: true } }; } },
  });
  const exhausted = await routeCommand({
    action: "screenshot",
    args: {},
    session: "capture-site",
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: { send: async () => { forwarded += 1; return { ok: true, data: { ok: true } }; } },
  });

  assert.equal(wrongSession.ok, false);
  assert.equal(wrongSession.code, "CONFIRMATION_REQUIRED");
  assert.equal(approvedSession.ok, true);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, "CONFIRMATION_REQUIRED");
  assert.equal(forwarded, 1);
});

test("network action accepts cmd aliases and forwards stable action names", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  grantPermission(config, "http://127.0.0.1:18080", "network");
  let forwarded: { action: string; args: Record<string, unknown> } | null = null;

  const result = await routeCommand({
    action: "network",
    args: { cmd: "start", origin: "http://127.0.0.1:18080" },
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: {
      send: async (command) => {
        forwarded = { action: command.action, args: command.args };
        return { ok: true, data: { started: true } };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(forwarded, {
    action: "network start",
    args: { origin: "http://127.0.0.1:18080" },
  });
});

test("evaluate accepts code alias before forwarding to the extension", async () => {
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  config.temporaryApprovals.push(createTemporaryApproval("http://127.0.0.1:18080", "evaluate"));
  let forwarded: { action: string; args: Record<string, unknown> } | null = null;

  const result = await routeCommand({
    action: "evaluate",
    args: { code: "location.href", origin: "http://127.0.0.1:18080" },
    agentName: "agent",
    origin: "http://127.0.0.1:18080",
    config,
    extension: {
      send: async (command) => {
        forwarded = { action: command.action, args: command.args };
        return { ok: true, data: { result: "http://127.0.0.1:18080/" } };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(forwarded, {
    action: "evaluate",
    args: { expression: "location.href", origin: "http://127.0.0.1:18080" },
  });
});

test("export actions can save base64 payloads as local artifacts", async () => {
  const artifactRoot = await mkdtemp(join(tmpdir(), "localbridge-artifacts-"));
  const config = createDefaultConfig();
  config.agents.agent = { tokenHash: "hash", enabled: true, createdAt: "2026-05-23T00:00:00.000Z" };
  config.temporaryApprovals.push(createTemporaryApproval("http://127.0.0.1:18080", "screenshot"));
  try {
    const result = await routeCommand({
      action: "screenshot",
      args: { saveToFile: true, origin: "http://127.0.0.1:18080", format: "png" },
      agentName: "agent",
      origin: "http://127.0.0.1:18080",
      config,
      artifactRoot,
      extension: {
        send: async () => ({
          ok: true,
          data: {
            mimeType: "image/png",
            base64: Buffer.from("image-bytes").toString("base64"),
            pageTitle: "Example Page",
            url: "http://127.0.0.1:18080/page",
          },
        }),
      },
    });

    assert.equal(result.ok, true);
    assert.equal(typeof result.data.path, "string");
    assert.equal(result.data.mimeType, "image/png");
    assert.equal(result.data.sizeBytes, 11);
    assert.equal(result.data.base64, undefined);
    assert.equal(await readFile(String(result.data.path), "utf8"), "image-bytes");
  } finally {
    await rm(artifactRoot, { recursive: true, force: true });
  }
});
