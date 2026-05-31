import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verifyAgentToken } from "../../../packages/shared/src/token.ts";
import type { LocalBridgeConfig } from "../../../packages/shared/src/types.ts";

const execFileAsync = promisify(execFile);
const KEYCHAIN_SERVICE_PREFIX = "LocalBridge agent token";

export type AgentCredentialStore = {
  read(agent: string): Promise<string | null>;
  write(agent: string, token: string): Promise<void>;
};

export function createSystemCredentialStore(): AgentCredentialStore {
  return {
    async read(agent) {
      if (process.platform === "darwin") {
        try {
          const { stdout } = await execFileAsync("/usr/bin/security", [
            "find-generic-password",
            "-a",
            agent,
            "-s",
            keychainService(agent),
            "-w",
          ]);
          const token = stdout.trim();
          if (token) {
            return token;
          }
        } catch {
          // Fall through to the environment fallback below.
        }
      }
      return process.env.LOCALBRIDGE_AGENT_TOKEN || null;
    },
    async write(agent, token) {
      if (process.platform !== "darwin") {
        throw new Error("Keychain storage is unavailable. Set LOCALBRIDGE_AGENT_TOKEN before using localbridge command.");
      }
      await execFileAsync("/usr/bin/security", [
        "add-generic-password",
        "-U",
        "-a",
        agent,
        "-s",
        keychainService(agent),
        "-w",
        token,
      ]);
    },
  };
}

export async function hasTrustedLocalAgentCredential(
  config: LocalBridgeConfig,
  credentialStore: AgentCredentialStore,
): Promise<boolean> {
  for (const [agentName, agent] of Object.entries(config.agents)) {
    if (!agent.enabled) {
      continue;
    }
    const token = await credentialStore.read(agentName).catch(() => null);
    if (token && await verifyAgentToken(token, agent.tokenHash).catch(() => false)) {
      return true;
    }
  }
  return false;
}

function keychainService(agent: string): string {
  return `${KEYCHAIN_SERVICE_PREFIX}: ${agent}`;
}
