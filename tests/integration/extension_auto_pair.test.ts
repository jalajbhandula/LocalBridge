import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { createDefaultConfig } from "../../packages/shared/src/policy.ts";
import { hashToken } from "../../packages/shared/src/token.ts";
import { createExtensionPairingSecret, verifyExtensionPairingSecret } from "../../apps/daemon/src/extension-auth.ts";
import { createDaemonServer } from "../../apps/daemon/src/server.ts";

const LOCALBRIDGE_ORIGIN = "chrome-extension://ccfihcfkndlcbpcbnabdmkkfkaoaioma";
const OTHER_EXTENSION_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("extension websocket auto-pairs during bootstrap pairing window", async () => {
  const config = createDefaultConfig();
  config.port = 17993;
  config.extensionAutoPairUntil = new Date(Date.now() + 60_000).toISOString();
  const credentialStore = await trustLocalAgent(config);
  let configChanged = 0;
  const server = createDaemonServer({
    config,
    credentialStore,
    onConfigChanged: () => {
      configChanged += 1;
    },
  });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(17993, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    const first = await messages.next();
    assert.deepEqual(first, { type: "auth_required" });

    socket.send({ type: "auth", secret: "" });

    const paired = await messages.next();
    assert.equal(paired.type, "pairing_secret");
    assert.match(String(paired.secret), /^lb_ext_/);

    const authed = await messages.next();
    assert.deepEqual(authed, { type: "auth_ok" });
    assert.equal(config.extensionAutoPairUntil, undefined);
    assert.equal(configChanged, 1);
    assert.equal(await verifyExtensionPairingSecret(config, String(paired.secret)), true);

    const health = await fetch("http://127.0.0.1:17993/health").then((response) => response.json()) as {
      data: { extensionConnected: boolean };
    };
    assert.equal(health.data.extensionConnected, true);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("extension websocket secure auto-pairs when a trusted local agent credential is present", async () => {
  const config = createDefaultConfig();
  config.port = 17994;
  const credentialStore = await trustLocalAgent(config);
  let configChanged = 0;
  const server = createDaemonServer({
    config,
    credentialStore,
    onConfigChanged: () => {
      configChanged += 1;
    },
  });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(17994, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    const health = await fetch("http://127.0.0.1:17994/health", {
      headers: { origin: LOCALBRIDGE_ORIGIN },
    }).then((response) => response.json()) as { data: { extensionAutoPairingOpen: boolean } };
    assert.equal(health.data.extensionAutoPairingOpen, true);

    const first = await messages.next();
    assert.deepEqual(first, { type: "auth_required" });

    socket.send({ type: "auth", secret: "" });

    const paired = await messages.next();
    assert.equal(paired.type, "pairing_secret");
    assert.match(String(paired.secret), /^lb_ext_/);

    const authed = await messages.next();
    assert.deepEqual(authed, { type: "auth_ok" });
    assert.equal(configChanged, 1);
    assert.equal(await verifyExtensionPairingSecret(config, String(paired.secret)), true);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("extension websocket refuses empty-secret auto-pair without a trusted local agent", async () => {
  const cases: Array<{
    name: string;
    port: number;
    configure: () => Promise<{
      config: ReturnType<typeof createDefaultConfig>;
      credential?: string | null;
      origin?: string;
    }>;
  }> = [
    {
      name: "missing credential",
      port: 18001,
      configure: async () => {
        const config = createDefaultConfig();
        config.port = 18001;
        config.agents["agent-a"] = {
          tokenHash: await hashToken("lb_agent_valid"),
          enabled: true,
          createdAt: new Date().toISOString(),
        };
        return { config, credential: null };
      },
    },
    {
      name: "mismatched credential",
      port: 18002,
      configure: async () => {
        const config = createDefaultConfig();
        config.port = 18002;
        config.agents["agent-a"] = {
          tokenHash: await hashToken("lb_agent_valid"),
          enabled: true,
          createdAt: new Date().toISOString(),
        };
        return { config, credential: "lb_agent_wrong" };
      },
    },
    {
      name: "disabled agent",
      port: 18003,
      configure: async () => {
        const config = createDefaultConfig();
        config.port = 18003;
        config.agents["agent-a"] = {
          tokenHash: await hashToken("lb_agent_valid"),
          enabled: false,
          createdAt: new Date().toISOString(),
        };
        return { config, credential: "lb_agent_valid" };
      },
    },
    {
      name: "emergency stop",
      port: 18004,
      configure: async () => {
        const config = createDefaultConfig();
        config.port = 18004;
        config.emergencyStop = true;
        config.agents["agent-a"] = {
          tokenHash: await hashToken("lb_agent_valid"),
          enabled: true,
          createdAt: new Date().toISOString(),
        };
        return { config, credential: "lb_agent_valid" };
      },
    },
    {
      name: "disallowed extension origin",
      port: 18005,
      configure: async () => {
        const config = createDefaultConfig();
        config.port = 18005;
        config.agents["agent-a"] = {
          tokenHash: await hashToken("lb_agent_valid"),
          enabled: true,
          createdAt: new Date().toISOString(),
        };
        return { config, credential: "lb_agent_valid", origin: OTHER_EXTENSION_ORIGIN };
      },
    },
  ];

  for (const entry of cases) {
    const { config, credential, origin = LOCALBRIDGE_ORIGIN } = await entry.configure();
    let configChanged = 0;
    const server = createDaemonServer({
      config,
      credentialStore: {
        read: async () => credential ?? null,
        write: async () => undefined,
      },
      onConfigChanged: () => {
        configChanged += 1;
      },
    });
    const httpServer = await server.listen();
    const socket = await createOriginWebSocket(entry.port, origin);
    const messages = createSocketMessageQueue(socket);
    try {
      assert.deepEqual(await messages.next(), { type: "auth_required" }, entry.name);
      socket.send({ type: "auth", secret: "" });
      assert.deepEqual(await messages.next(), { type: "auth_failed" }, entry.name);
      assert.equal(configChanged, 0, entry.name);
      assert.equal(await extensionConnected(entry.port), false, entry.name);
    } finally {
      socket.close();
      await closeServer(httpServer);
    }
  }
});

test("extension websocket direct connect does not silently replace an existing secret", async () => {
  const config = createDefaultConfig();
  config.port = 17995;
  const oldSecret = await createExtensionPairingSecret(config);
  let configChanged = 0;
  const server = createDaemonServer({
    config,
    onConfigChanged: () => {
      configChanged += 1;
    },
  });
  const httpServer = await server.listen();
  const socket = new WebSocket("ws://127.0.0.1:17995/ws");
  const messages = createSocketMessageQueue(socket);
  try {
    const first = await messages.next();
    assert.deepEqual(first, { type: "auth_required" });

    socket.send(JSON.stringify({ type: "auth", secret: "" }));

    const failed = await messages.next();
    assert.deepEqual(failed, { type: "auth_failed" });
    assert.equal(configChanged, 0);
    assert.equal(await verifyExtensionPairingSecret(config, oldSecret), true);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("extension websocket auto-pair appends a new secret while preserving existing extensions", async () => {
  const config = createDefaultConfig();
  config.port = 17998;
  config.extensionAutoPairUntil = new Date(Date.now() + 60_000).toISOString();
  const credentialStore = await trustLocalAgent(config);
  const oldSecret = await createExtensionPairingSecret(config);
  let configChanged = 0;
  const server = createDaemonServer({
    config,
    credentialStore,
    onConfigChanged: () => {
      configChanged += 1;
    },
  });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(17998, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    assert.deepEqual(await messages.next(), { type: "auth_required" });
    socket.send({ type: "auth", secret: "" });

    const paired = await messages.next();
    assert.equal(paired.type, "pairing_secret");
    assert.match(String(paired.secret), /^lb_ext_/);
    assert.deepEqual(await messages.next(), { type: "auth_ok" });

    assert.equal(configChanged, 1);
    assert.equal(await verifyExtensionPairingSecret(config, oldSecret), true);
    assert.equal(await verifyExtensionPairingSecret(config, String(paired.secret)), true);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("manual extension secret rotation invalidates old secrets but trusted extension can auto-pair again", async () => {
  const config = createDefaultConfig();
  config.port = 18006;
  const credentialStore = await trustLocalAgent(config);
  const oldSecret = await createExtensionPairingSecret(config);
  const rotatedSecret = await createExtensionPairingSecret(config);
  assert.equal(await verifyExtensionPairingSecret(config, oldSecret), false);
  assert.equal(await verifyExtensionPairingSecret(config, rotatedSecret), true);
  const server = createDaemonServer({
    config,
    credentialStore,
  });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(18006, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    assert.deepEqual(await messages.next(), { type: "auth_required" });
    socket.send({ type: "auth", secret: "" });

    const paired = await messages.next();
    assert.equal(paired.type, "pairing_secret");
    assert.deepEqual(await messages.next(), { type: "auth_ok" });
    assert.equal(await verifyExtensionPairingSecret(config, oldSecret), false);
    assert.equal(await verifyExtensionPairingSecret(config, rotatedSecret), true);
    assert.equal(await verifyExtensionPairingSecret(config, String(paired.secret)), true);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("daemon health clears extension connection after websocket closes", async () => {
  const config = createDefaultConfig();
  config.port = 17996;
  config.extensionAutoPairUntil = new Date(Date.now() + 60_000).toISOString();
  const server = createDaemonServer({ config, credentialStore: await trustLocalAgent(config) });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(17996, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    assert.deepEqual(await messages.next(), { type: "auth_required" });
    socket.send({ type: "auth", secret: "" });
    assert.equal((await messages.next()).type, "pairing_secret");
    assert.deepEqual(await messages.next(), { type: "auth_ok" });

    assert.equal(await extensionConnected(17996), true);
    socket.close();
    await waitFor(async () => (await extensionConnected(17996)) === false);
    assert.equal(await extensionConnected(17996), false);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

test("daemon health includes extension version, capabilities, and heartbeat metadata", async () => {
  const config = createDefaultConfig();
  config.port = 17997;
  config.extensionAutoPairUntil = new Date(Date.now() + 60_000).toISOString();
  const server = createDaemonServer({ config, credentialStore: await trustLocalAgent(config) });
  const httpServer = await server.listen();
  const socket = await createOriginWebSocket(17997, LOCALBRIDGE_ORIGIN);
  const messages = createSocketMessageQueue(socket);
  try {
    assert.deepEqual(await messages.next(), { type: "auth_required" });
    socket.send({ type: "auth", secret: "" });
    assert.equal((await messages.next()).type, "pairing_secret");
    assert.deepEqual(await messages.next(), { type: "auth_ok" });

    socket.send({
      type: "hello",
      version: "0.1.0",
      capabilities: ["navigate", "snapshot", "network detail"],
    });
    socket.send({ type: "heartbeat" });

    const health = await fetch("http://127.0.0.1:17997/health").then((response) => response.json()) as {
      data: {
        extensionConnected: boolean;
        extensionVersion: string;
        extensionCapabilities: string[];
        extensionConnectedAt: string;
        lastExtensionHeartbeat: string;
      };
    };

    assert.equal(health.data.extensionConnected, true);
    assert.equal(health.data.extensionVersion, "0.1.0");
    assert.deepEqual(health.data.extensionCapabilities, ["navigate", "snapshot", "network detail"]);
    assert.match(health.data.extensionConnectedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(health.data.lastExtensionHeartbeat, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    socket.close();
    await closeServer(httpServer);
  }
});

async function extensionConnected(port: number): Promise<boolean> {
  const health = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.json()) as {
    data: { extensionConnected: boolean };
  };
  return health.data.extensionConnected;
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

async function closeServer(httpServer: Awaited<ReturnType<ReturnType<typeof createDaemonServer>["listen"]>>): Promise<void> {
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 50);
    httpServer.close(() => {
      clearTimeout(timeout);
      resolve();
    });
    httpServer.closeAllConnections?.();
  });
}

async function trustLocalAgent(config: ReturnType<typeof createDefaultConfig>): Promise<{
  read(agent: string): Promise<string | null>;
  write(agent: string, token: string): Promise<void>;
}> {
  const token = "lb_agent_trusted";
  config.agents["agent-a"] = {
    tokenHash: await hashToken(token),
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  return {
    read: async (agent) => agent === "agent-a" ? token : null,
    write: async (_agent: string, _token: string) => undefined,
  };
}

function createSocketMessageQueue(socket: WebSocket | OriginSocket): { next(): Promise<Record<string, unknown>> } {
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(message: Record<string, unknown>) => void> = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String((event as MessageEvent | { data: string }).data)) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(message);
    } else {
      queue.push(message);
    }
  });
  return {
    next() {
      const queued = queue.shift();
      if (queued) {
        return Promise.resolve(queued);
      }
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for websocket message")), 3000);
        waiters.push((message) => {
          clearTimeout(timeout);
          resolve(message);
        });
      });
    },
  };
}

type OriginSocket = {
  send(message: Record<string, unknown>): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: string }) => void): void;
};

async function createOriginWebSocket(port: number, origin: string): Promise<OriginSocket> {
  const socket = net.connect(port, "127.0.0.1");
  const key = randomBytes(16).toString("base64");
  const listeners: Array<(event: { data: string }) => void> = [];
  const pendingMessages: string[] = [];
  let handshake: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let handshakeComplete = false;

  const flush = () => {
    const parsed = readServerWebSocketFrames(buffer);
    buffer = parsed.remaining;
    for (const frame of parsed.frames) {
      if (listeners.length === 0) {
        pendingMessages.push(frame.payload);
      } else {
        for (const listener of listeners) {
          listener({ data: frame.payload });
        }
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("close", () => {
      if (!handshakeComplete) {
        reject(new Error("WebSocket handshake closed before upgrade"));
      }
    });
    socket.on("data", (chunk) => {
      if (handshakeComplete) {
        buffer = Buffer.concat([buffer, chunk]);
        flush();
        return;
      }

      handshake = Buffer.concat([handshake, chunk]);
      const headerEnd = handshake.indexOf(Buffer.from("\r\n\r\n"));
      if (headerEnd < 0) {
        return;
      }
      assert.match(handshake.toString("utf8", 0, headerEnd), /^HTTP\/1\.1 101 /);
      handshakeComplete = true;
      buffer = handshake.subarray(headerEnd + 4);
      if (buffer.length) {
        flush();
      }
      resolve();
    });
    socket.once("connect", () => {
      socket.write([
        "GET /ws HTTP/1.1",
        "Host: 127.0.0.1",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        `Origin: ${origin}`,
        "",
        "",
      ].join("\r\n"));
    });
  });

  return {
    send(message) {
      socket.write(encodeClientWebSocketText(JSON.stringify(message)));
    },
    close() {
      try {
        socket.write(encodeClientWebSocketClose());
      } catch {
        // ignore close races in the test helper
      }
      socket.destroy();
    },
    addEventListener(type, listener) {
      if (type === "message") {
        listeners.push(listener);
        while (pendingMessages.length > 0) {
          listener({ data: pendingMessages.shift() ?? "" });
        }
      }
    },
  };
}

function readServerWebSocketFrames(buffer: Buffer<ArrayBufferLike>): {
  frames: Array<{ payload: string }>;
  remaining: Buffer<ArrayBufferLike>;
} {
  const frames: Array<{ payload: string }> = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = Boolean(second & 0x80);
    let length = second & 0x7f;
    let headerLength = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      headerLength = 10;
    }
    const maskLength = masked ? 4 : 0;
    const frameLength = headerLength + maskLength + length;
    if (offset + frameLength > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(offset + headerLength + maskLength, offset + frameLength));
    if (masked) {
      const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4);
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= mask[i % 4];
      }
    }
    if (opcode === 0x1) {
      frames.push({ payload: payload.toString("utf8") });
    }
    offset += frameLength;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

function encodeClientWebSocketClose(): Buffer {
  const mask = randomBytes(4);
  return Buffer.from([0x88, 0x80, ...mask]);
}

function encodeClientWebSocketText(message: string): Buffer {
  const payload = Buffer.from(message, "utf8");
  const header = payload.length < 126
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) {
    masked[i] ^= mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}
