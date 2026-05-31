import test from "node:test";
import assert from "node:assert/strict";
import { createDaemonServer } from "../../apps/daemon/src/server.ts";
import { createDefaultConfig } from "../../packages/shared/src/policy.ts";

test("daemon defaults to localhost and rejects non-local socket addresses", () => {
  const server = createDaemonServer({ config: createDefaultConfig() });

  assert.equal(server.host, "127.0.0.1");
  assert.equal(server.port, 17321);
  assert.equal(server.isLocalAddress("127.0.0.1"), true);
  assert.equal(server.isLocalAddress("::1"), true);
  assert.equal(server.isLocalAddress("::ffff:127.0.0.1"), true);
  assert.equal(server.isLocalAddress("192.168.1.20"), false);
  assert.equal(server.isLocalAddress("10.0.0.2"), false);
});

test("agent commands require bearer token auth", async () => {
  const server = createDaemonServer({ config: createDefaultConfig() });

  const missing = await server.handleCommandRequest({ headers: {}, body: { action: "health", args: {} } });
  const invalid = await server.handleCommandRequest({
    headers: { authorization: "Bearer invalid" },
    body: { action: "health", args: {} },
  });

  assert.equal(missing.ok, false);
  assert.equal(missing.code, "MISSING_TOKEN");
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "INVALID_TOKEN");
});

test("daemon HTTP API returns invalid-args for malformed JSON", async () => {
  const config = createDefaultConfig();
  config.port = 17995;
  const daemon = createDaemonServer({ config });
  const httpServer = await daemon.listen();

  try {
    const response = await fetch("http://127.0.0.1:17995/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    const result = await response.json();

    assert.equal(response.status, 400);
    assert.deepEqual(result, {
      ok: false,
      code: "INVALID_ARGS",
      error: "Invalid JSON",
    });
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
