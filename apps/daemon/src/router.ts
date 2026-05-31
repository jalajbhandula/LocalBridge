import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkPermission, consumeTemporaryApproval, getActionCapability, hasActiveTemporaryApproval, isSupportedAction, requireConfirmation } from "../../../packages/shared/src/policy.ts";
import { redactSnapshot } from "../../../packages/shared/src/redaction.ts";
import { validateCommandEnvelope } from "../../../packages/shared/src/schema.ts";
import type { CommandResult, LocalBridgeAction, LocalBridgeConfig } from "../../../packages/shared/src/types.ts";
import { getLocalBridgePaths } from "./config.ts";

export type ExtensionTransport = {
  send(command: { action: LocalBridgeAction; args: Record<string, unknown>; session?: string }): Promise<CommandResult>;
};

export type RouteCommandInput = {
  action: string;
  args?: Record<string, unknown>;
  session?: string;
  agentName: string;
  origin: string;
  config: LocalBridgeConfig;
  extension: ExtensionTransport | null;
  artifactRoot?: string;
  commandTimeoutMs?: number;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

export async function routeCommand(input: RouteCommandInput): Promise<CommandResult> {
  const normalized = normalizeCommand(input.action, input.args ?? {});
  if (!normalized) {
    return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported action" };
  }

  const { action, args } = normalized;

  const validated = validateCommandEnvelope(action, args);
  if (!validated.ok) {
    return { ok: false, code: "INVALID_ARGS", error: validated.error };
  }

  if (input.config.emergencyStop) {
    return { ok: false, code: "EMERGENCY_STOP", error: "Emergency stop is active" };
  }

  if (action === "health") {
    return {
      ok: true,
      data: {
        extensionConnected: Boolean(input.extension),
        emergencyStop: input.config.emergencyStop,
        activeSessions: 0,
      },
    };
  }

  const capability = getActionCapability(action);
  if (!capability) {
    return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported action" };
  }

  const needsConfirmation = requireConfirmation(action, args);
  let activeTemporaryApproval = false;
  let permission: { ok: true } | { ok: false; reason: string };
  try {
    activeTemporaryApproval = needsConfirmation &&
      hasActiveTemporaryApproval(input.config, input.origin, action, input.session);
    permission = checkPermission(input.config, input.agentName, input.origin, capability, input.session);
  } catch {
    return { ok: false, code: "INVALID_ARGS", error: "Invalid origin" };
  }
  if (!permission.ok && !activeTemporaryApproval) {
    return { ok: false, code: "POLICY_DENIED", error: permission.reason };
  }

  if (isDryRun(action, args)) {
    return createDryRunResult(action, args, capability);
  }

  if (needsConfirmation && !activeTemporaryApproval) {
    return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Explicit approval is required" };
  }

  if (!input.extension) {
    return { ok: false, code: "EXTENSION_DISCONNECTED", error: "Extension is disconnected" };
  }

  if (needsConfirmation && !consumeTemporaryApproval(input.config, input.origin, action, input.session)) {
    return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Explicit approval is required" };
  }

  const timeoutMs = Math.max(1_000, Number(input.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS));
  const result = await withTimeout(
    input.extension.send({ action, args, session: input.session }),
    timeoutMs,
  );
  if (result.ok && action === "snapshot") {
    return { ok: true, data: redactSnapshot(result.data) };
  }
  if (result.ok && shouldSaveArtifact(action, args)) {
    return saveArtifactResult(action, args, result, input.artifactRoot);
  }
  return result;
}

async function withTimeout(
  promise: Promise<CommandResult>,
  timeoutMs: number,
): Promise<CommandResult> {
  let handle: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<CommandResult>((resolve) => {
    handle = setTimeout(() => {
      resolve({ ok: false, code: "TIMEOUT", error: "Command timed out" });
    }, timeoutMs);
    handle.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (handle) {
      clearTimeout(handle);
    }
  }
}

function normalizeCommand(
  rawAction: string,
  rawArgs: Record<string, unknown>,
): { action: LocalBridgeAction; args: Record<string, unknown> } | null {
  let action = rawAction;
  const args = { ...rawArgs };

  if (action === "network") {
    const cmd = String(args.cmd || "");
    if (!["start", "stop", "list", "detail"].includes(cmd)) {
      return null;
    }
    action = `network ${cmd}`;
    delete args.cmd;
  }

  if (action === "evaluate" && args.expression === undefined && args.code !== undefined) {
    args.expression = args.code;
    delete args.code;
  }

  if (action === "navigate" && args.groupTitle === undefined && args.group_title !== undefined) {
    args.groupTitle = args.group_title;
    delete args.group_title;
  }

  if (!isSupportedAction(action)) {
    return null;
  }

  return { action: action as LocalBridgeAction, args };
}

function shouldSaveArtifact(action: LocalBridgeAction, args: Record<string, unknown>): boolean {
  return Boolean(args.saveToFile) && (action === "screenshot" || action === "save_as_pdf");
}

async function saveArtifactResult(
  action: LocalBridgeAction,
  args: Record<string, unknown>,
  result: Extract<CommandResult, { ok: true }>,
  artifactRoot = getLocalBridgePaths().artifacts,
): Promise<CommandResult> {
  const base64 = typeof result.data.base64 === "string" ? result.data.base64 : "";
  if (!base64) {
    return { ok: false, code: "BROWSER_ERROR", error: "Export did not return base64 data" };
  }

  const mimeType = String(result.data.mimeType || (action === "save_as_pdf" ? "application/pdf" : "image/png"));
  const extension = extensionForMimeType(mimeType, action);
  const safeName = safeArtifactName(
    String(result.data.requestedFileName || args.file_name || args.fileName || action),
    extension,
  );
  const dir = join(artifactRoot, "exports");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${timestampForFile(new Date())}-${safeName}`);
  const bytes = Buffer.from(base64, "base64");
  await writeFile(path, bytes, { mode: 0o600 });

  return {
    ok: true,
    data: {
      path,
      mimeType,
      sizeBytes: bytes.length,
      dataLength: base64.length,
      pageTitle: result.data.pageTitle || "",
      url: result.data.url || "",
    },
  };
}

function extensionForMimeType(mimeType: string, action: LocalBridgeAction): string {
  if (mimeType === "application/pdf" || action === "save_as_pdf") return "pdf";
  if (mimeType === "image/jpeg") return "jpg";
  return "png";
}

function safeArtifactName(value: string, extension: string): string {
  const base = value
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "export";
  return `${base}.${extension}`;
}

function timestampForFile(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function isDryRun(action: LocalBridgeAction, args: Record<string, unknown>): boolean {
  return Boolean(args.dryRun) && (action === "click" || action === "fill" || action === "upload");
}

function createDryRunResult(
  action: LocalBridgeAction,
  args: Record<string, unknown>,
  capability: string,
): CommandResult {
  const data: Record<string, unknown> = {
    dryRun: true,
    action,
    capability,
  };

  for (const key of ["selector", "files"]) {
    if (args[key] !== undefined) {
      data[key] = args[key];
    }
  }

  return { ok: true, data };
}
