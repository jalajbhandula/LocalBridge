import { randomBytes } from "node:crypto";
import { hashToken, verifyAgentToken } from "../../../packages/shared/src/token.ts";
import type { LocalBridgeConfig } from "../../../packages/shared/src/types.ts";
import { hasTrustedLocalAgentCredential, type AgentCredentialStore } from "./credentials.ts";

export const LOCALBRIDGE_CHROMIUM_EXTENSION_ID = "ccfihcfkndlcbpcbnabdmkkfkaoaioma";
export const LOCALBRIDGE_CHROMIUM_EXTENSION_ORIGIN = `chrome-extension://${LOCALBRIDGE_CHROMIUM_EXTENSION_ID}`;

export type CreateExtensionPairingSecretOptions = {
  mode?: "rotate" | "append";
};

export async function createExtensionPairingSecret(
  config: LocalBridgeConfig,
  options: CreateExtensionPairingSecretOptions = {},
): Promise<string> {
  const secret = `lb_ext_${randomBytes(32).toString("base64url")}`;
  const secretHash = await hashToken(secret);
  if (options.mode === "append") {
    const existing = getExtensionPairingSecretHashes(config);
    config.extensionPairingSecretHash = config.extensionPairingSecretHash || existing[0] || secretHash;
    config.extensionPairingSecretHashes = [...existing, secretHash];
  } else {
    config.extensionPairingSecretHash = secretHash;
    config.extensionPairingSecretHashes = [secretHash];
  }
  config.updatedAt = new Date().toISOString();
  return secret;
}

export function openExtensionAutoPairing(config: LocalBridgeConfig, ttlMs = 60_000): void {
  config.extensionAutoPairUntil = new Date(Date.now() + ttlMs).toISOString();
  config.updatedAt = new Date().toISOString();
}

export function canAutoPairExtension(config: LocalBridgeConfig, now = Date.now()): boolean {
  return Boolean(config.extensionAutoPairUntil && Date.parse(config.extensionAutoPairUntil) > now);
}

export function isLocalBridgeExtensionOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }
  return origin === LOCALBRIDGE_CHROMIUM_EXTENSION_ORIGIN || origin === `${LOCALBRIDGE_CHROMIUM_EXTENSION_ORIGIN}/`;
}

export async function canSecureAutoPairExtension(
  config: LocalBridgeConfig,
  credentialStore: AgentCredentialStore,
  origin?: string,
): Promise<boolean> {
  if (config.emergencyStop) {
    return false;
  }
  if (origin && !isLocalBridgeExtensionOrigin(origin)) {
    return false;
  }
  return hasTrustedLocalAgentCredential(config, credentialStore);
}

export async function canExtensionAutoPair(
  config: LocalBridgeConfig,
  credentialStore: AgentCredentialStore,
  origin?: string,
): Promise<boolean> {
  if (origin && !isLocalBridgeExtensionOrigin(origin)) {
    return false;
  }
  if (canAutoPairExtension(config)) {
    return !config.emergencyStop && await hasTrustedLocalAgentCredential(config, credentialStore);
  }
  return canSecureAutoPairExtension(config, credentialStore, origin);
}

export function hasExtensionPairingSecret(config: LocalBridgeConfig): boolean {
  return getExtensionPairingSecretHashes(config).length > 0;
}

export function getExtensionPairingSecretHashes(config: LocalBridgeConfig): string[] {
  const hashes = [
    config.extensionPairingSecretHash,
    ...(Array.isArray(config.extensionPairingSecretHashes) ? config.extensionPairingSecretHashes : []),
  ].filter((hash): hash is string => Boolean(hash));
  return Array.from(new Set(hashes));
}

export async function verifyExtensionPairingSecret(
  config: LocalBridgeConfig,
  secret: string,
): Promise<boolean> {
  for (const hash of getExtensionPairingSecretHashes(config)) {
    if (await verifyAgentToken(secret, hash).catch(() => false)) {
      return true;
    }
  }
  return false;
}
