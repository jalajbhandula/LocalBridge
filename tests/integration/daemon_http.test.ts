import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, grantPermission } from "../../packages/shared/src/policy.ts";
import { hashToken } from "../../packages/shared/src/token.ts";
import { createDaemonServer } from "../../apps/daemon/src/server.ts";

test("daemon HTTP API enforces token auth and policy before forwarding", async () => {
  const token = "lb_test_token_for_http_integration";
  const config = createDefaultConfig();
  config.trustedMode = false;
  config.port = 17991;
  config.agents.agent = {
    tokenHash: await hashToken(token),
    enabled: true,
    createdAt: "2026-05-23T00:00:00.000Z",
  };
  let forwarded = 0;
  const server = createDaemonServer({
    config,
    extension: {
      send: async (command) => {
        forwarded += 1;
        return { ok: true, data: { action: command.action, args: command.args } };
      },
    },
  });
  const httpServer = await server.listen();
  try {
    const health = await fetch("http://127.0.0.1:17991/health");
    assert.equal(health.status, 200);

    const missing = await postCommand(null, { action: "snapshot", args: { url: "http://127.0.0.1:18080" } });
    assert.equal(missing.code, "MISSING_TOKEN");

    const denied = await postCommand(token, { action: "snapshot", args: { url: "http://127.0.0.1:18080" } });
    assert.equal(denied.code, "POLICY_DENIED");
    assert.equal(forwarded, 0);

    grantPermission(config, "http://127.0.0.1:18080", "read");
    const approved = await postCommand(token, { action: "snapshot", args: { url: "http://127.0.0.1:18080" } });
    assert.equal(approved.ok, true);
    assert.equal(forwarded, 1);

    grantPermission(config, "http://127.0.0.1", "click");
    const missingOrigin = await postCommand(token, { action: "click", args: { selector: "#danger" } });
    assert.equal(missingOrigin.ok, false);
    assert.equal(missingOrigin.code, "INVALID_ARGS");
    assert.equal(forwarded, 1);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

async function postCommand(token: string | null, body: Record<string, unknown>) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch("http://127.0.0.1:17991/command", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return response.json() as Promise<Record<string, unknown>>;
}
