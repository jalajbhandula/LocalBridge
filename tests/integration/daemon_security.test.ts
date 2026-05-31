import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, grantPermission } from "../../packages/shared/src/policy.ts";
import { hashToken } from "../../packages/shared/src/token.ts";
import { createDaemonServer } from "../../apps/daemon/src/server.ts";

const SECURITY_HEADER_NAMES = [
  "x-content-type-options",
  "referrer-policy",
  "cross-origin-resource-policy",
  "cache-control",
];

test("daemon HTTP responses ship the standard security headers", async () => {
  const config = createDefaultConfig();
  config.port = 17501;
  const server = createDaemonServer({ config });
  const httpServer = await server.listen();
  try {
    const response = await fetch("http://127.0.0.1:17501/health");
    for (const header of SECURITY_HEADER_NAMES) {
      assert.equal(
        Boolean(response.headers.get(header)),
        true,
        `expected ${header} header`,
      );
    }
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("daemon rejects POST /command with disallowed Origin", async () => {
  const config = createDefaultConfig();
  config.port = 17502;
  const server = createDaemonServer({ config });
  const httpServer = await server.listen();
  try {
    const response = await fetch("http://127.0.0.1:17502/command", {
      method: "POST",
      headers: {
        origin: "http:" + "//evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "health", args: {} }),
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.code, "POLICY_DENIED");
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("daemon rejects POST /command bodies that exceed the size cap", async () => {
  const token = "lb_request_size_cap_token_for_test_only";
  const config = createDefaultConfig();
  config.port = 17503;
  config.agents.agent = {
    tokenHash: await hashToken(token),
    enabled: true,
    createdAt: "2026-05-23T00:00:00.000Z",
  };
  const server = createDaemonServer({ config });
  const httpServer = await server.listen();
  try {
    const huge = "x".repeat(5 * 1024 * 1024);
    const response = await fetch("http://127.0.0.1:17503/command", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "health", args: { junk: huge } }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "INVALID_ARGS");
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("daemon rate-limits repeated invalid bearer tokens", async () => {
  const config = createDefaultConfig();
  config.port = 17504;
  const server = createDaemonServer({ config });
  const httpServer = await server.listen();
  try {
    const codes: string[] = [];
    for (let i = 0; i < 7; i++) {
      const response = await fetch("http://127.0.0.1:17504/command", {
        method: "POST",
        headers: {
          authorization: "Bearer lb_definitely_wrong_token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "health", args: {} }),
      });
      const body = await response.json();
      codes.push(body.code);
    }
    assert.equal(codes.includes("POLICY_DENIED"), true);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("requestId idempotency cache returns identical results for repeated submissions", async () => {
  const token = "lb_idempotency_token_for_repeat_protection";
  const config = createDefaultConfig();
  config.port = 17505;
  config.agents.agent = {
    tokenHash: await hashToken(token),
    enabled: true,
    createdAt: "2026-05-23T00:00:00.000Z",
  };
  grantPermission(config, "http://127.0.0.1:18080", "read");
  let forwarded = 0;
  const server = createDaemonServer({
    config,
    extension: {
      send: async () => {
        forwarded += 1;
        return { ok: true, data: { forwarded } };
      },
    },
  });
  const httpServer = await server.listen();
  try {
    const requestId = "req-12345";
    const first = await postCommand(token, 17505, {
      action: "snapshot",
      args: { url: "http://127.0.0.1:18080" },
      requestId,
    });
    const second = await postCommand(token, 17505, {
      action: "snapshot",
      args: { url: "http://127.0.0.1:18080" },
      requestId,
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(forwarded, 1);
    assert.deepEqual(first.data, second.data);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

async function postCommand(token: string, port: number, body: Record<string, unknown>) {
  const response = await fetch(`http://127.0.0.1:${port}/command`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json() as Promise<Record<string, unknown> & { ok: boolean; data?: Record<string, unknown> }>;
}
