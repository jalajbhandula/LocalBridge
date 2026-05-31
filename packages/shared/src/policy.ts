import { randomUUID } from "node:crypto";
import { parseOrigin } from "./origin.ts";
import type {
  Capability,
  LocalBridgeAction,
  LocalBridgeConfig,
  TemporaryApproval,
  TemporaryPermission,
} from "./types.ts";

const DEFAULT_SESSION_TIMEOUT_MS = 15 * 60 * 1000;
export const LOW_RISK_TASK_CAPABILITIES: Capability[] = ["read", "click", "type"];

const HIGH_RISK_ACTIONS = new Set<LocalBridgeAction>([
  "evaluate",
  "screenshot",
  "save_as_pdf",
  "upload",
  "network detail",
]);

const ACTION_CAPABILITIES: Record<LocalBridgeAction, Capability | null> = {
  navigate: "read",
  find_tab: "read",
  list_tabs: "read",
  list_links: "read",
  close_tab: "click",
  close_session: "click",
  snapshot: "read",
  click: "click",
  fill: "type",
  mouse_click: "click",
  key_type: "type",
  send_keys: "type",
  evaluate: "evaluate",
  screenshot: "export",
  save_as_pdf: "export",
  upload: "upload",
  "network start": "network",
  "network stop": "network",
  "network list": "network",
  "network detail": "network",
  health: null,
};

export function createDefaultConfig(now = new Date()): LocalBridgeConfig {
  const timestamp = now.toISOString();
  return {
    version: 1,
    host: "127.0.0.1",
    port: 17321,
    emergencyStop: false,
    trustedMode: true,
    sessionTimeoutMs: DEFAULT_SESSION_TIMEOUT_MS,
    agents: {},
    permissions: {},
    temporaryApprovals: [],
    temporaryPermissions: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function getActionCapability(action: string): Capability | null | undefined {
  return ACTION_CAPABILITIES[action as LocalBridgeAction];
}

export function isSupportedAction(action: string): action is LocalBridgeAction {
  return Object.hasOwn(ACTION_CAPABILITIES, action);
}

export function grantPermission(config: LocalBridgeConfig, inputOrigin: string, capability: Capability): void {
  const origin = parseOrigin(inputOrigin);
  const current = new Set(config.permissions[origin] ?? []);
  current.add(capability);
  config.permissions[origin] = [...current].sort();
  config.updatedAt = new Date().toISOString();
}

export function denyPermission(config: LocalBridgeConfig, inputOrigin: string, capability: Capability): void {
  const origin = parseOrigin(inputOrigin);
  const current = new Set(config.permissions[origin] ?? []);
  current.delete(capability);
  config.permissions[origin] = [...current].sort();
  config.updatedAt = new Date().toISOString();
}

export function grantTemporaryPermission(
  config: LocalBridgeConfig,
  inputOrigin: string,
  session: string,
  capabilities: Capability[],
  ttlMs = config.sessionTimeoutMs,
): TemporaryPermission {
  if (!session) {
    throw new Error("Session is required for temporary permission");
  }
  const origin = parseOrigin(inputOrigin);
  const allowed = capabilities.filter((capability) => LOW_RISK_TASK_CAPABILITIES.includes(capability));
  const permission = {
    id: randomUUID(),
    origin,
    session,
    capabilities: Array.from(new Set(allowed)),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
  config.temporaryPermissions = [
    ...(config.temporaryPermissions ?? []).filter(
      (entry) => !(entry.origin === origin && entry.session === session),
    ),
    permission,
  ];
  config.updatedAt = new Date().toISOString();
  return permission;
}

export function grantTemporaryCapturePermission(
  config: LocalBridgeConfig,
  inputOrigin: string,
  session: string,
  ttlMs = config.sessionTimeoutMs,
): TemporaryPermission {
  if (!session) {
    throw new Error("Session is required for temporary capture permission");
  }
  const origin = parseOrigin(inputOrigin);
  const permission = {
    id: randomUUID(),
    origin,
    session,
    capabilities: ["export", "read"] as Capability[],
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
  config.temporaryPermissions = [
    ...(config.temporaryPermissions ?? []).filter(
      (entry) => !(entry.origin === origin && entry.session === session),
    ),
    permission,
  ];
  config.updatedAt = new Date().toISOString();
  return permission;
}

export function checkPermission(
  config: LocalBridgeConfig,
  agentName: string,
  inputOrigin: string,
  capability: Capability,
  session?: string,
): { ok: true } | { ok: false; reason: string } {
  if (config.emergencyStop) {
    return { ok: false, reason: "Emergency stop is active" };
  }

  const agent = config.agents[agentName];
  if (!agent?.enabled) {
    return { ok: false, reason: "Agent is not approved" };
  }

  if (config.trustedMode) {
    return { ok: true };
  }

  const origin = parseOrigin(inputOrigin);
  const capabilities = config.permissions[origin] ?? [];
  if (!capabilities.includes(capability) && !hasTemporaryPermission(config, origin, capability, session)) {
    return { ok: false, reason: "Site capability is not approved" };
  }

  return { ok: true };
}

export function hasTemporaryPermission(
  config: LocalBridgeConfig,
  origin: string,
  capability: Capability,
  session?: string,
): boolean {
  if (!session) {
    return false;
  }
  const now = Date.now();
  return (config.temporaryPermissions ?? []).some(
    (entry) =>
      entry.origin === origin &&
      entry.session === session &&
      entry.capabilities.includes(capability) &&
      Date.parse(entry.expiresAt) > now,
  );
}

export function pruneTemporaryAccess(config: LocalBridgeConfig, now = Date.now()): LocalBridgeConfig {
  const approvals = config.temporaryApprovals ?? [];
  const permissions = config.temporaryPermissions ?? [];
  const activeApprovals = approvals.filter(
    (entry) => !entry.consumed && Date.parse(entry.expiresAt) > now,
  );
  const activePermissions = permissions.filter(
    (entry) => Date.parse(entry.expiresAt) > now,
  );
  if (activeApprovals.length !== approvals.length || activePermissions.length !== permissions.length) {
    config.temporaryApprovals = activeApprovals;
    config.temporaryPermissions = activePermissions;
    config.updatedAt = new Date().toISOString();
  }
  return config;
}

export function requireConfirmation(action: string, args: Record<string, unknown> = {}): boolean {
  if (HIGH_RISK_ACTIONS.has(action as LocalBridgeAction)) {
    return true;
  }

  if (action === "fill") {
    const privateField = Boolean(args.privateField);
    const type = String(args.type ?? "").toLowerCase();
    const selector = String(args.selector ?? "").toLowerCase();
    const name = String(args.name ?? "").toLowerCase();
    if (
      privateField ||
      type === "password" ||
      type === "card" ||
      type === "payment" ||
      selector.includes("password") ||
      selector.includes("card") ||
      name.includes("password") ||
      name.includes("card")
    ) {
      return true;
    }
  }

  if (action === "click") {
    return Boolean(args.destructive || args.submit);
  }

  return false;
}

export function createTemporaryApproval(
  inputOrigin: string,
  action: LocalBridgeAction,
  ttlMs = 60_000,
  options: {
    scope?: "single" | "batch";
    session?: string;
    maxUses?: number;
  } = {},
): TemporaryApproval {
  const scope = options.scope ?? "single";
  const approval: TemporaryApproval = {
    id: randomUUID(),
    origin: parseOrigin(inputOrigin),
    action,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
  if (scope === "batch") {
    approval.scope = "batch";
    approval.session = String(options.session || "");
    approval.maxUses = Math.max(1, Math.floor(Number(options.maxUses || 1)));
    approval.usedCount = 0;
  }
  return approval;
}

export function createOrRenewTemporaryApproval(
  config: LocalBridgeConfig,
  inputOrigin: string,
  action: LocalBridgeAction,
  ttlMs = 60_000,
  options: {
    scope?: "single" | "batch";
    session?: string;
    maxUses?: number;
  } = {},
): { approval: TemporaryApproval; created: boolean } {
  const origin = parseOrigin(inputOrigin);
  const scope = options.scope ?? "single";
  const session = scope === "batch" ? String(options.session || "") : "";
  const now = Date.now();
  const existing = config.temporaryApprovals.find((entry) => {
    const entryScope = entry.scope ?? "single";
    return (
      !entry.consumed &&
      entry.origin === origin &&
      entry.action === action &&
      entryScope === scope &&
      (scope !== "batch" || entry.session === session) &&
      (scope !== "batch" || (entry.usedCount ?? 0) < (entry.maxUses ?? 1)) &&
      Date.parse(entry.expiresAt) > now
    );
  });

  if (existing) {
    existing.expiresAt = new Date(now + ttlMs).toISOString();
    if (scope === "batch") {
      existing.scope = "batch";
      existing.session = session;
      existing.maxUses = Math.max(
        existing.maxUses ?? 1,
        Math.max(1, Math.floor(Number(options.maxUses || 1))),
      );
      existing.usedCount = existing.usedCount ?? 0;
    }
    config.updatedAt = new Date().toISOString();
    return { approval: existing, created: false };
  }

  const approval = createTemporaryApproval(origin, action, ttlMs, options);
  config.temporaryApprovals.push(approval);
  config.updatedAt = new Date().toISOString();
  return { approval, created: true };
}

export function consumeTemporaryApproval(
  config: LocalBridgeConfig,
  inputOrigin: string,
  action: LocalBridgeAction,
  session?: string,
): boolean {
  const approval = findActiveTemporaryApproval(config, inputOrigin, action, session);

  if (!approval) {
    return false;
  }

  if (approval.scope === "batch") {
    approval.usedCount = (approval.usedCount ?? 0) + 1;
    if (approval.usedCount >= (approval.maxUses ?? 1)) {
      approval.consumed = true;
    }
  } else {
    approval.consumed = true;
  }
  config.updatedAt = new Date().toISOString();
  return true;
}

export function hasActiveTemporaryApproval(
  config: LocalBridgeConfig,
  inputOrigin: string,
  action: LocalBridgeAction,
  session?: string,
): boolean {
  return Boolean(findActiveTemporaryApproval(config, inputOrigin, action, session));
}

export function revokeTemporaryApproval(config: LocalBridgeConfig, approvalId: string): boolean {
  const approval = config.temporaryApprovals.find((entry) => entry.id === approvalId);
  if (!approval || approval.consumed) {
    return false;
  }
  approval.consumed = true;
  config.updatedAt = new Date().toISOString();
  return true;
}

function findActiveTemporaryApproval(
  config: LocalBridgeConfig,
  inputOrigin: string,
  action: LocalBridgeAction,
  session?: string,
): TemporaryApproval | undefined {
  const origin = parseOrigin(inputOrigin);
  const now = Date.now();
  return config.temporaryApprovals.find(
    (entry) =>
      !entry.consumed &&
      entry.origin === origin &&
      entry.action === action &&
      (entry.scope !== "batch" || (entry.session && entry.session === session && (entry.usedCount ?? 0) < (entry.maxUses ?? 1))) &&
      Date.parse(entry.expiresAt) > now,
  );
}
