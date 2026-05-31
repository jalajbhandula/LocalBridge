import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createDefaultConfig, pruneTemporaryAccess } from "../../../packages/shared/src/policy.ts";
import type { LocalBridgeConfig } from "../../../packages/shared/src/types.ts";

export type LocalBridgePaths = {
  root: string;
  bin: string;
  config: string;
  logs: string;
  artifacts: string;
  agentDocs: string;
};

export function getLocalBridgePaths(root = process.env.LOCALBRIDGE_ROOT ?? join(homedir(), ".localbridge")): LocalBridgePaths {
  return {
    root,
    bin: join(root, "bin"),
    config: join(root, "config.json"),
    logs: join(root, "logs"),
    artifacts: join(root, "artifacts"),
    agentDocs: join(root, "agent-instructions"),
  };
}

export async function ensureLocalBridgeDirs(paths: LocalBridgePaths): Promise<void> {
  await Promise.all([
    mkdir(paths.root, { recursive: true, mode: 0o700 }),
    mkdir(paths.bin, { recursive: true, mode: 0o700 }),
    mkdir(paths.logs, { recursive: true, mode: 0o700 }),
    mkdir(paths.artifacts, { recursive: true, mode: 0o700 }),
    mkdir(paths.agentDocs, { recursive: true, mode: 0o700 }),
  ]);
}

export async function loadConfig(paths = getLocalBridgePaths()): Promise<LocalBridgeConfig> {
  await ensureLocalBridgeDirs(paths);
  try {
    const parsed = JSON.parse(await readFile(paths.config, "utf8")) as LocalBridgeConfig;
    return normalizeConfig(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const config = createDefaultConfig();
    await saveConfig(paths, config);
    return config;
  }
}

export async function saveConfig(paths: LocalBridgePaths, config: LocalBridgeConfig): Promise<void> {
  await mkdir(dirname(paths.config), { recursive: true, mode: 0o700 });
  const tmp = `${paths.config}.${process.pid}.tmp`;
  const next = { ...normalizeConfig(config), updatedAt: new Date().toISOString() };
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, paths.config);
}

function normalizeConfig(config: LocalBridgeConfig): LocalBridgeConfig {
  return pruneTemporaryAccess({
    ...createDefaultConfig(),
    ...config,
    host: "127.0.0.1",
    port: Number(config.port || 17321),
    trustedMode: config.trustedMode ?? true,
    agents: config.agents ?? {},
    permissions: config.permissions ?? {},
    temporaryApprovals: config.temporaryApprovals ?? [],
    temporaryPermissions: config.temporaryPermissions ?? [],
    extensionPairingSecretHashes: Array.isArray(config.extensionPairingSecretHashes)
      ? Array.from(new Set(config.extensionPairingSecretHashes.map(String).filter(Boolean)))
      : undefined,
  });
}
