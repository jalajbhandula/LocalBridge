import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { verifyAgentToken } from "../../../packages/shared/src/token.ts";
import type { CommandEnvelope, CommandResult, LocalBridgeConfig, LocalBridgeAction } from "../../../packages/shared/src/types.ts";
import { isSupportedAction } from "../../../packages/shared/src/policy.ts";
import { createSystemCredentialStore, type AgentCredentialStore } from "./credentials.ts";
import { handleExtensionManagementRequest } from "./extension-api.ts";
import {
  canExtensionAutoPair,
  createExtensionPairingSecret,
  isLocalBridgeExtensionOrigin,
  verifyExtensionPairingSecret,
} from "./extension-auth.ts";
import { routeCommand, type ExtensionTransport } from "./router.ts";

export type DaemonServerOptions = {
  config: LocalBridgeConfig;
  extension?: ExtensionTransport | null;
  artifactRoot?: string;
  credentialStore?: AgentCredentialStore;
  onConfigChanged?: () => Promise<void> | void;
};

type ExtensionMetadata = {
  version: string;
  capabilities: string[];
  connectedAt: string;
  lastHeartbeat: string;
};

export type LocalBridgeServer = {
  host: "127.0.0.1";
  port: number;
  isLocalAddress(address: string | undefined): boolean;
  handleCommandRequest(request: {
    headers: Record<string, string | undefined>;
    body: CommandEnvelope;
    remoteAddress?: string;
  }): Promise<CommandResult>;
  listen(): Promise<http.Server>;
};

const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 1 * 1024 * 1024;
const MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 5;
const COMMAND_TIMEOUT_MS = 60_000;
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};

type FailureBucket = { count: number; resetAt: number };
type IdempotencyEntry = { result: CommandResult; expiresAt: number };
type OriginResolution = { ok: true; value: string } | Extract<CommandResult, { ok: false }>;

export function createDaemonServer(options: DaemonServerOptions): LocalBridgeServer {
  const host = "127.0.0.1" as const;
  const port = options.config.port || 17321;
  const credentialStore = options.credentialStore ?? createSystemCredentialStore();
  const extensionMetadata: ExtensionMetadata = {
    version: "",
    capabilities: [],
    connectedAt: options.extension ? new Date().toISOString() : "",
    lastHeartbeat: "",
  };
  const failureBuckets = new Map<string, FailureBucket>();
  const idempotencyCache = new Map<string, IdempotencyEntry>();

  const recordFailure = (key: string, now = Date.now()) => {
    const bucket = failureBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      failureBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return;
    }
    bucket.count += 1;
  };

  const isRateLimited = (key: string, now = Date.now()) => {
    const bucket = failureBuckets.get(key);
    if (!bucket) return false;
    if (bucket.resetAt <= now) {
      failureBuckets.delete(key);
      return false;
    }
    return bucket.count >= RATE_LIMIT_MAX_FAILURES;
  };

  const clearFailures = (key: string) => failureBuckets.delete(key);

  const cacheGet = (key: string): CommandResult | null => {
    const entry = idempotencyCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      idempotencyCache.delete(key);
      return null;
    }
    return entry.result;
  };

  const cacheSet = (key: string, result: CommandResult) => {
    if (idempotencyCache.size > 256) {
      const oldest = idempotencyCache.keys().next().value;
      if (oldest) idempotencyCache.delete(oldest);
    }
    idempotencyCache.set(key, { result, expiresAt: Date.now() + 30_000 });
  };

  const api = {
    host,
    port,
    isLocalAddress,
    handleCommandRequest: async (request) => {
      if (!isLocalAddress(request.remoteAddress ?? "127.0.0.1")) {
        return { ok: false, code: "POLICY_DENIED", error: "Non-local clients are denied" };
      }

      const sourceKey = `auth:${request.remoteAddress ?? "127.0.0.1"}`;
      if (isRateLimited(sourceKey)) {
        return { ok: false, code: "POLICY_DENIED", error: "Too many failed authentications" };
      }

      const token = parseBearerToken(request.headers.authorization);
      if (!token) {
        return { ok: false, code: "MISSING_TOKEN", error: "Missing bearer token" };
      }

      const agentName = await findMatchingAgent(options.config, token);
      if (!agentName) {
        recordFailure(sourceKey);
        return { ok: false, code: "INVALID_TOKEN", error: "Invalid bearer token" };
      }
      clearFailures(sourceKey);

      const requestId = typeof request.body.requestId === "string" ? request.body.requestId : null;
      const cacheKey = requestId ? `${agentName}:${requestId}` : null;
      if (cacheKey) {
        const cached = cacheGet(cacheKey);
        if (cached) return cached;
      }

      const origin = resolveCommandOrigin(request.body);
      if (!origin.ok) {
        return origin;
      }
      const result = await routeCommand({
        action: request.body.action,
        args: request.body.args ?? {},
        session: request.body.session,
        agentName,
        origin: origin.value,
        config: options.config,
        extension: options.extension ?? null,
        artifactRoot: options.artifactRoot,
        commandTimeoutMs: COMMAND_TIMEOUT_MS,
      });

      if (cacheKey) cacheSet(cacheKey, result);
      return result;
    },
    listen: async () => {
      const httpServer = http.createServer((req, res) => {
        void handleHttp(api, options, extensionMetadata, credentialStore, req, res, {
          recordFailure,
          isRateLimited,
          clearFailures,
        }).catch((error) => {
          writeJson(res, 400, {
            ok: false,
            code: "INVALID_ARGS",
            error:
              error instanceof InvalidJsonError
                ? "Invalid JSON"
                : error instanceof BodyTooLargeError
                  ? "Request body too large"
                  : "Invalid request",
          });
        });
      });
      httpServer.on("upgrade", (req, socket) => {
        handleWebSocketUpgrade(req, socket as net.Socket, options, extensionMetadata, credentialStore);
      });
      await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
      return httpServer;
    },
  } satisfies LocalBridgeServer;

  return api;
}

function isLocalAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function parseBearerToken(authorization: string | undefined): string | null {
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

async function findMatchingAgent(config: LocalBridgeConfig, token: string): Promise<string | null> {
  for (const [name, agent] of Object.entries(config.agents)) {
    if (agent.enabled && (await verifyAgentToken(token, agent.tokenHash))) {
      return name;
    }
  }
  return null;
}

function resolveCommandOrigin(envelope: CommandEnvelope): OriginResolution {
  const action = String(envelope.action ?? "");
  if (action === "health") {
    return { ok: true, value: "http://127.0.0.1" };
  }
  if (!isSupportedAction(action) && action !== "network") {
    return { ok: true, value: "http://127.0.0.1" };
  }

  const args = envelope.args && typeof envelope.args === "object" ? envelope.args : {};
  const origin = args.origin ?? args.url;
  if (typeof origin !== "string" || origin.trim() === "") {
    return {
      ok: false,
      code: "INVALID_ARGS",
      error: "Command requires args.origin or args.url for site-scoped permission",
    };
  }
  return { ok: true, value: origin };
}

function isAcceptableOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === "null") return true;
  return /^chrome-extension:\/\/[a-z0-9]+\/?$/i.test(origin)
    || /^moz-extension:\/\/[a-z0-9-]+\/?$/i.test(origin)
    || /^safari-web-extension:\/\/[a-z0-9-]+\/?$/i.test(origin);
}

async function handleHttp(
  api: LocalBridgeServer,
  options: DaemonServerOptions,
  extensionMetadata: ExtensionMetadata,
  credentialStore: AgentCredentialStore,
  req: IncomingMessage,
  res: ServerResponse,
  rateLimit: {
    recordFailure: (key: string) => void;
    isRateLimited: (key: string) => boolean;
    clearFailures: (key: string) => void;
  },
): Promise<void> {
  if (!api.isLocalAddress(req.socket.remoteAddress)) {
    writeJson(res, 403, { ok: false, code: "POLICY_DENIED", error: "Non-local clients are denied" });
    return;
  }

  const headers = normalizeHeaders(req.headers);
  if (!isAcceptableOrigin(headers.origin)) {
    writeJson(res, 403, { ok: false, code: "POLICY_DENIED", error: "Origin not allowed" });
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    writeJson(res, 200, {
      ok: true,
      data: {
        version: "0.1.0",
        host: api.host,
        port: api.port,
        extensionConnected: Boolean(options.extension),
        extensionVersion: extensionMetadata.version,
        extensionCapabilities: extensionMetadata.capabilities,
        extensionConnectedAt: extensionMetadata.connectedAt,
        lastExtensionHeartbeat: extensionMetadata.lastHeartbeat,
        extensionAutoPairingOpen: await canExtensionAutoPair(options.config, credentialStore, headers.origin),
        trustedMode: options.config.trustedMode,
        activeSessions: 0,
        browserAvailable: Boolean(options.extension),
      },
    });
    return;
  }

  const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${api.port}`);
  if (requestUrl.pathname.startsWith("/extension/")) {
    const sourceKey = `ext:${req.socket.remoteAddress ?? "127.0.0.1"}`;
    if (rateLimit.isRateLimited(sourceKey)) {
      writeJson(res, 429, {
        ok: false,
        code: "POLICY_DENIED",
        error: "Too many failed authentications",
      });
      return;
    }
    const body = req.method === "GET" ? Object.fromEntries(requestUrl.searchParams.entries()) : await readJson(req);
    const result = await handleExtensionManagementRequest({
      config: options.config,
      headers,
      body: body as Record<string, unknown>,
      path: requestUrl.pathname,
    });
    if (!result.ok && result.code === "INVALID_TOKEN") {
      rateLimit.recordFailure(sourceKey);
    } else if (result.ok) {
      rateLimit.clearFailures(sourceKey);
      await options.onConfigChanged?.();
    }
    writeJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (req.method === "POST" && req.url === "/command") {
    const body = await readJson(req);
    const result = await api.handleCommandRequest({
      headers,
      body: body as CommandEnvelope,
      remoteAddress: req.socket.remoteAddress,
    });
    writeJson(res, result.ok ? 200 : 400, result);
    return;
  }

  writeJson(res, 404, { ok: false, code: "UNSUPPORTED_ACTION", error: "Not found" });
}

function normalizeHeaders(headers: IncomingMessage["headers"]): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return normalized;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_HTTP_BODY_BYTES) {
    throw new BodyTooLargeError();
  }

  let received = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > MAX_HTTP_BODY_BYTES) {
      throw new BodyTooLargeError();
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidJsonError();
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("Invalid JSON");
  }
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

function handleWebSocketUpgrade(
  req: IncomingMessage,
  socket: net.Socket,
  options: DaemonServerOptions,
  extensionMetadata: ExtensionMetadata,
  credentialStore: AgentCredentialStore,
): void {
  if (req.url !== "/ws" || req.socket.remoteAddress !== "127.0.0.1") {
    socket.destroy();
    return;
  }

  const version = req.headers["sec-websocket-version"];
  if (version !== "13") {
    socket.destroy();
    return;
  }

  const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  if (!isAcceptableOrigin(origin)) {
    socket.destroy();
    return;
  }

  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.destroy();
    return;
  }

  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );

  const transport = createSocketTransport(socket, options, extensionMetadata, credentialStore, origin);
  transport.sendServerMessage({ type: "auth_required" });
}

function createSocketTransport(
  socket: net.Socket,
  options: DaemonServerOptions,
  extensionMetadata: ExtensionMetadata,
  credentialStore: AgentCredentialStore,
  origin: string | undefined,
): ExtensionTransport & {
  sendServerMessage(message: Record<string, unknown>): void;
} {
  let nextId = 1;
  const pending = new Map<number, { resolve: (result: CommandResult) => void; timeout: NodeJS.Timeout }>();
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let authenticated = false;
  let fragmentedMessage = "";
  let authFailureCount = 0;

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let parsedFrames: ReturnType<typeof readWebSocketFrames>;
    try {
      parsedFrames = readWebSocketFrames(buffer);
    } catch {
      socket.destroy();
      return;
    }
    buffer = parsedFrames.remaining;
    for (const frame of parsedFrames.frames) {
      if (frame.opcode === 0x8) {
        socket.destroy();
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(encodeWebSocketFrame(frame.payload, { opcode: 0xa }));
        continue;
      }
      if (frame.opcode !== 0x1 && frame.opcode !== 0x0) {
        continue;
      }

      if (frame.opcode === 0x1 && !frame.fin) {
        fragmentedMessage = frame.payload;
        continue;
      }

      if (frame.opcode === 0x0) {
        fragmentedMessage += frame.payload;
        if (fragmentedMessage.length > MAX_WS_MESSAGE_BYTES) {
          socket.destroy();
          return;
        }
        if (!frame.fin) {
          continue;
        }
      }

      const message = frame.opcode === 0x1 ? frame.payload : fragmentedMessage;
      fragmentedMessage = "";
      if (message.length > MAX_WS_MESSAGE_BYTES) {
        socket.destroy();
        return;
      }
      const parsed = safeJsonParse(message) as {
        id?: number;
        result?: CommandResult;
        type?: string;
        secret?: string;
        version?: string;
        capabilities?: string[];
      };
      if (!parsed) {
        continue;
      }
      if (parsed.type === "auth" && typeof parsed.secret === "string") {
        void authenticateExtension(options, credentialStore, parsed.secret, origin).then((result) => {
          authenticated = result.ok;
          if (result.ok) {
            options.extension = transport;
            extensionMetadata.connectedAt = new Date().toISOString();
            extensionMetadata.lastHeartbeat = extensionMetadata.connectedAt;
            if (result.secret) {
              transport.sendServerMessage({ type: "pairing_secret", secret: result.secret });
            }
            transport.sendServerMessage({ type: "auth_ok" });
          } else {
            authFailureCount += 1;
            transport.sendServerMessage({ type: "auth_failed" });
            if (authFailureCount >= RATE_LIMIT_MAX_FAILURES) {
              socket.destroy();
              return;
            }
            socket.destroy();
          }
        });
        continue;
      }

      if (!authenticated) {
        continue;
      }

      if (parsed.type === "hello") {
        extensionMetadata.version = typeof parsed.version === "string" ? parsed.version : "";
        extensionMetadata.capabilities = Array.isArray(parsed.capabilities)
          ? parsed.capabilities.map(String)
          : [];
        extensionMetadata.lastHeartbeat = new Date().toISOString();
        continue;
      }

      if (parsed.type === "heartbeat") {
        extensionMetadata.lastHeartbeat = new Date().toISOString();
        continue;
      }

      if (parsed.id && parsed.result) {
        const entry = pending.get(parsed.id);
        if (entry) {
          clearTimeout(entry.timeout);
          pending.delete(parsed.id);
          entry.resolve(parsed.result);
        }
      }
    }
  });

  const transport = {
    send(command: { action: LocalBridgeAction; args: Record<string, unknown>; session?: string }) {
      const id = nextId++;
      const payload = JSON.stringify({ id, ...command });
      socket.write(encodeWebSocketText(payload));
      return new Promise<CommandResult>((resolve) => {
        const timeout = setTimeout(() => {
          if (pending.delete(id)) {
            resolve({ ok: false, code: "TIMEOUT", error: "Extension command timed out" });
          }
        }, 15_000);
        timeout.unref();
        pending.set(id, { resolve, timeout });
      });
    },
    sendServerMessage(message: Record<string, unknown>) {
      socket.write(encodeWebSocketText(JSON.stringify(message)));
    },
  };
  const cleanup = () => {
    if (options.extension === transport) {
      options.extension = null;
    }
    extensionMetadata.version = "";
    extensionMetadata.capabilities = [];
    extensionMetadata.connectedAt = "";
    extensionMetadata.lastHeartbeat = "";
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timeout);
      pending.delete(id);
      entry.resolve({ ok: false, code: "EXTENSION_DISCONNECTED", error: "Extension is disconnected" });
    }
  };
  socket.on("close", cleanup);
  socket.on("error", cleanup);
  return transport;
}

function safeJsonParse(message: string): unknown | null {
  try {
    return JSON.parse(message);
  } catch {
    return null;
  }
}

async function authenticateExtension(
  options: DaemonServerOptions,
  credentialStore: AgentCredentialStore,
  secret: string,
  origin: string | undefined,
): Promise<{ ok: true; secret?: string } | { ok: false }> {
  if (secret) {
    if (await verifyExtensionPairingSecret(options.config, secret)) {
      return { ok: true };
    }
    return { ok: false };
  }

  if (!isLocalBridgeExtensionOrigin(origin) || !(await canExtensionAutoPair(options.config, credentialStore, origin))) {
    return { ok: false };
  }

  const nextSecret = await createExtensionPairingSecret(options.config, { mode: "append" });
  options.config.extensionAutoPairUntil = undefined;
  await options.onConfigChanged?.();
  return { ok: true, secret: nextSecret };
}

export type ParsedWebSocketFrame = {
  fin: boolean;
  opcode: number;
  payload: string;
};

export function readWebSocketFrames(buffer: Buffer<ArrayBufferLike>): {
  messages: string[];
  frames: ParsedWebSocketFrame[];
  remaining: Buffer<ArrayBufferLike>;
} {
  const messages: string[] = [];
  const frames: ParsedWebSocketFrame[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = Boolean(first & 0x80);
    const opcode = first & 0x0f;
    const masked = Boolean(second & 0x80);
    let length = second & 0x7f;
    let headerLength = 2;
    const isControlFrame = opcode === 0x8 || opcode === 0x9 || opcode === 0xa;
    if (isControlFrame && length >= 126) {
      throw new Error("WebSocket control frame too large");
    }
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      const largeLength = buffer.readBigUInt64BE(offset + 2);
      if (largeLength > BigInt(MAX_WS_FRAME_BYTES)) {
        throw new Error("WebSocket frame is too large");
      }
      length = Number(largeLength);
      headerLength = 10;
    }

    if (length > MAX_WS_FRAME_BYTES) {
      throw new Error("WebSocket frame is too large");
    }

    const isData = opcode === 0x0 || opcode === 0x1 || opcode === 0x2;
    if (isData && !masked) {
      throw new Error("WebSocket data frame must be masked");
    }

    const maskLength = masked ? 4 : 0;
    const frameLength = headerLength + maskLength + length;
    if (offset + frameLength > buffer.length) break;

    const mask = masked ? buffer.subarray(offset + headerLength, offset + headerLength + 4) : null;
    const payload = Buffer.from(buffer.subarray(offset + headerLength + maskLength, offset + frameLength));
    if (mask) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i % 4];
      }
    }
    const text = payload.toString("utf8");
    frames.push({ fin, opcode, payload: text });
    if (fin && opcode === 0x1) {
      messages.push(text);
    }
    offset += frameLength;
  }

  return { messages, frames, remaining: buffer.subarray(offset) };
}

function encodeWebSocketText(message: string): Buffer {
  return encodeWebSocketFrame(Buffer.from(message, "utf8"), { opcode: 0x1 });
}

function encodeWebSocketFrame(payload: Buffer | string, options: { opcode: number }): Buffer {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  if (bytes.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | options.opcode, bytes.length]), bytes]);
  }
  if (bytes.length <= 0xffff) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | options.opcode;
    header[1] = 126;
    header.writeUInt16BE(bytes.length, 2);
    return Buffer.concat([header, bytes]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | options.opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(bytes.length), 2);
  return Buffer.concat([header, bytes]);
}
