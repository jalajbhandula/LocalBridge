import {
  createOrRenewTemporaryApproval,
  denyPermission,
  getActionCapability,
  grantPermission,
  isSupportedAction,
  revokeTemporaryApproval,
} from "../../../packages/shared/src/policy.ts";
import { parseOrigin } from "../../../packages/shared/src/origin.ts";
import type { Capability, CommandResult, LocalBridgeConfig, LocalBridgeAction } from "../../../packages/shared/src/types.ts";
import { verifyExtensionPairingSecret } from "./extension-auth.ts";

export type ExtensionManagementRequest = {
  config: LocalBridgeConfig;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
  path: string;
};

export async function handleExtensionManagementRequest(
  request: ExtensionManagementRequest,
): Promise<CommandResult> {
  const secret = request.headers["x-localbridge-extension-secret"];
  if (!secret || !(await verifyExtensionPairingSecret(request.config, secret))) {
    return { ok: false, code: "INVALID_TOKEN", error: "Invalid extension pairing secret" };
  }

  if (request.path === "/extension/status") {
    const origin = String(request.body.origin ?? "");
    const parsedOrigin = origin ? parseOriginOrNull(origin) : "";
    if (origin && !parsedOrigin) {
      return { ok: false, code: "INVALID_ARGS", error: "Invalid origin" };
    }
    return {
      ok: true,
      data: {
        emergencyStop: request.config.emergencyStop,
        trustedMode: request.config.trustedMode,
        permissions: parsedOrigin ? request.config.permissions[parsedOrigin] ?? [] : [],
        temporaryApprovals: request.config.temporaryApprovals.filter(
          (approval) => !approval.consumed && Date.parse(approval.expiresAt) > Date.now(),
        ),
      },
    };
  }

  if (request.path === "/extension/permission") {
    const origin = String(request.body.origin ?? "");
    const parsedOrigin = parseOriginOrNull(origin);
    if (!parsedOrigin) {
      return { ok: false, code: "INVALID_ARGS", error: "Invalid origin" };
    }
    const capability = request.body.capability;
    if (!isCapability(capability)) {
      return { ok: false, code: "INVALID_ARGS", error: "Invalid capability" };
    }
    if (request.body.allow) {
      grantPermission(request.config, parsedOrigin, capability);
    } else {
      denyPermission(request.config, parsedOrigin, capability);
    }
    return { ok: true, data: { origin: parsedOrigin, capability, allowed: Boolean(request.body.allow) } };
  }

  if (request.path === "/extension/temporary-approval") {
    const origin = String(request.body.origin ?? "");
    const parsedOrigin = parseOriginOrNull(origin);
    if (!parsedOrigin) {
      return { ok: false, code: "INVALID_ARGS", error: "Invalid origin" };
    }
    const action = String(request.body.action ?? "");
    if (!isSupportedAction(action)) {
      return { ok: false, code: "INVALID_ARGS", error: "Invalid action" };
    }
    const capability = getActionCapability(action);
    if (!capability) {
      return { ok: false, code: "INVALID_ARGS", error: "Action does not require approval" };
    }
    const scope = request.body.scope === "batch" ? "batch" : "single";
    const session = String(request.body.session ?? "");
    const maxUses = Number(request.body.maxUses ?? 1);
    const ttlMs = Number(request.body.ttlMs ?? (scope === "batch" ? 300_000 : 60_000));
    const { approval, created } = createOrRenewTemporaryApproval(request.config, parsedOrigin, action as LocalBridgeAction, ttlMs, {
      scope,
      session,
      maxUses,
    });
    return {
      ok: true,
      data: {
        approvalId: approval.id,
        origin: approval.origin,
        action,
        capability,
        scope: approval.scope ?? "single",
        session: approval.session,
        maxUses: approval.maxUses,
        usedCount: approval.usedCount,
        expiresAt: approval.expiresAt,
        created,
      },
    };
  }

  if (request.path === "/extension/revoke-approval") {
    const approvalId = String(request.body.approvalId ?? "");
    if (!approvalId) {
      return { ok: false, code: "INVALID_ARGS", error: "Missing approvalId" };
    }
    const revoked = revokeTemporaryApproval(request.config, approvalId);
    if (!revoked) {
      return { ok: false, code: "INVALID_ARGS", error: "Approval is not active" };
    }
    return { ok: true, data: { approvalId, revoked } };
  }

  if (request.path === "/extension/emergency-stop") {
    request.config.emergencyStop = Boolean(request.body.enabled);
    request.config.updatedAt = new Date().toISOString();
    return { ok: true, data: { emergencyStop: request.config.emergencyStop } };
  }

  if (request.path === "/extension/summary") {
    return {
      ok: true,
      data: {
        agents: Object.entries(request.config.agents)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, agent]) => ({
            name,
            enabled: agent.enabled,
            createdAt: agent.createdAt,
          })),
        permissions: request.config.permissions,
        emergencyStop: request.config.emergencyStop,
        trustedMode: request.config.trustedMode,
        temporaryApprovals: request.config.temporaryApprovals.filter(
          (approval) => !approval.consumed && Date.parse(approval.expiresAt) > Date.now(),
        ),
        logs: [],
      },
    };
  }

  return { ok: false, code: "UNSUPPORTED_ACTION", error: "Unsupported extension management action" };
}

function isCapability(value: unknown): value is Capability {
  return (
    typeof value === "string" &&
    ["read", "click", "type", "upload", "network", "export", "evaluate"].includes(value)
  );
}

function parseOriginOrNull(origin: string): string | null {
  try {
    return parseOrigin(origin);
  } catch {
    return null;
  }
}
