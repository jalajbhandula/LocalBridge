// LocalBridge CLI entry point.
//
// Internal structure (kept as a single module so existing imports such as
// runCli, pairAgent, and listPermissions stay stable):
//   1. Imports and shared types (HealthResult, RuntimeOverrides, ...).
//   2. runCli: the top-level command router.
//   3. Command handlers: bootstrap, doctor, status, command, review,
//      approve, review-task, approve-task, review-capture, approve-capture,
//      capture-site, permissions, agents, logs, artifacts, extension-pair,
//      install-agent, start, stop, restart.
//   4. Services: credential store (macOS keychain + env fallback),
//      daemon runner (start, stop, restart), fetchHealth, prompt rendering.
//   5. renderAgentInstructions: reads docs/LOCALBRIDGE_AGENT.md when
//      available, falls back to an embedded copy for installed packages.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentToken, hashToken, verifyAgentToken } from "../../../packages/shared/src/token.ts";
import {
  createTemporaryApproval,
  denyPermission,
  getActionCapability,
  grantTemporaryCapturePermission,
  grantTemporaryPermission,
  hasActiveTemporaryApproval,
  LOW_RISK_TASK_CAPABILITIES,
  grantPermission,
  hasTemporaryPermission,
  isSupportedAction,
  requireConfirmation,
} from "../../../packages/shared/src/policy.ts";
import { parseOrigin } from "../../../packages/shared/src/origin.ts";
import type { Capability, CommandEnvelope, LocalBridgeAction, LocalBridgeConfig } from "../../../packages/shared/src/types.ts";
import { getLocalBridgePaths, loadConfig, saveConfig, type LocalBridgePaths } from "./config.ts";
import { createSystemCredentialStore, type AgentCredentialStore } from "./credentials.ts";
import {
  canAutoPairExtension,
  createExtensionPairingSecret,
  hasExtensionPairingSecret,
  openExtensionAutoPairing,
} from "./extension-auth.ts";

export type PairAgentResult = {
  agent: string;
  token: string;
};

export type PermissionListing = {
  origin: string;
  capabilities: Capability[];
};

export type HealthResult = {
  data?: Record<string, unknown>;
};

export type DoctorReport = {
  status: "ready" | "action_needed";
  trustedMode: boolean;
  checks: string[];
  actions: string[];
  agent?: AgentReadiness;
};

export type BootstrapReport = {
  status: "ready" | "action_needed";
  steps: string[];
  actions: string[];
};

export type ApprovalReview = {
  status: "ready" | "approval_required";
  site: string;
  permissionNeeded: Capability;
  action: string;
  risk: "low" | "high";
  checks: string[];
  recommendedWorkflow?: "review-task";
  taskApprovalHint?: string;
  reason?: string;
  prompt?: string;
};

export type ApprovalResult = {
  status: "approved";
  site: string;
  permissionNeeded: Capability;
  action: string;
  risk: "low" | "high";
  permissionGranted: boolean;
  temporaryApprovalCreated: boolean;
  daemonReloaded: boolean;
};

export type TaskApprovalReview = {
  status: "ready" | "approval_required";
  site: string;
  session: string;
  groupTitle: string;
  risk: "low";
  permissionsNeeded: Capability[];
  scopeOptions: Array<"session" | "remember-low-risk">;
  checks: string[];
  stillRequiresSeparateApproval: string[];
  prompt?: string;
};

export type TaskApprovalResult = {
  status: "approved";
  scope: "session" | "remember-low-risk";
  site: string;
  session: string;
  permissionsGranted: Capability[];
  expiresAt?: string;
  daemonReloaded: boolean;
};

type TaskApprovalEnvelope = {
  site?: string;
  session?: string;
  groupTitle?: string;
  actions?: CommandEnvelope[];
};

export type CliRuntime = {
  credentialStore?: AgentCredentialStore;
  fetchHealth?: (port: number) => Promise<HealthResult | null>;
  commandFetch?: typeof fetch;
  startDaemon?: (paths: LocalBridgePaths) => Promise<string>;
  restartDaemon?: (paths: LocalBridgePaths) => Promise<string>;
  agentSkillRoot?: string;
  captureWorkspaceRoot?: string;
};

type CaptureEnvelope = {
  startUrl?: string;
  session?: string;
  maxPages?: number;
  ttlMs?: number;
};

type CaptureContext = {
  startUrl: string;
  origin: string;
  session: string;
  maxPages: number;
  ttlMs: number;
  outputDir: string;
  pagesDir: string;
};

type AgentReadiness = {
  agent: string;
  agentConfigured: boolean;
  credentialAvailable: boolean;
  credentialMatchesConfig: boolean;
};

type DaemonProcessStatus = {
  pid: number | null;
  processRunning: boolean;
};

const HELP = `LocalBridge

Usage:
  localbridge start
  localbridge stop
  localbridge restart
  localbridge status
  localbridge doctor
  localbridge bootstrap --agent <name>
  localbridge pair --agent <name>
  localbridge agents list
  localbridge agents enable <name>
  localbridge agents disable <name>
  localbridge agents remove <name>
  localbridge review --agent <name> --json <command-envelope>
  localbridge approve --agent <name> --json <command-envelope> --user-approved
  localbridge review-task --agent <name> --json <task-envelope>
  localbridge approve-task --agent <name> --json <task-envelope> --scope session|remember-low-risk --user-approved
  localbridge review-capture --agent <name> --json <capture-envelope>
  localbridge approve-capture --agent <name> --json <capture-envelope> --user-approved
  localbridge capture-site --agent <name> --json <capture-envelope>
  localbridge command --agent <name> --json <command-envelope>
  localbridge extension-pair [--open]
  localbridge logs [--tail <N>] [--json]
  localbridge artifacts list [--json]
  localbridge install-agent
  localbridge trust status
  localbridge trust enable
  localbridge trust disable
  localbridge permissions list
  localbridge permissions allow <origin> <capability>
  localbridge permissions deny <origin> <capability>
`;

export async function pairAgent(config: LocalBridgeConfig, agent: string): Promise<PairAgentResult> {
  if (!agent || agent.startsWith("-")) {
    throw new Error("Agent name is required");
  }

  const token = createAgentToken();
  config.agents[agent] = {
    tokenHash: await hashToken(token.plaintext),
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  return { agent, token: token.plaintext };
}

export function listPermissions(config: LocalBridgeConfig): PermissionListing[] {
  return Object.entries(config.permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([origin, capabilities]) => ({ origin, capabilities: [...capabilities].sort() }));
}

export async function runCli(
  argv = process.argv.slice(2),
  paths: LocalBridgePaths = getLocalBridgePaths(),
  runtime: CliRuntime = {},
): Promise<string> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "help") {
    return HELP;
  }

  const config = await loadConfig(paths);
  const credentialStore = runtime.credentialStore ?? createSystemCredentialStore();

  if (command === "pair") {
    const agent = readFlag(args, "--agent");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    const result = await pairAgent(config, agent);
    await saveConfig(paths, config);
    return [
      `Agent: ${result.agent}`,
      `Token: ${result.token}`,
      "Store this token now. LocalBridge will not show it again.",
    ].join("\n");
  }

  if (command === "bootstrap") {
    const agent = readFlag(args, "--agent");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    const report = await bootstrapAgent({
      agent,
      config,
      paths,
      credentialStore,
      startDaemonFn: runtime.startDaemon ?? startDaemon,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
    });
    return JSON.stringify(report, null, 2);
  }

  if (command === "command") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <command-envelope>");
    }
    const envelope = JSON.parse(rawJson) as CommandEnvelope;
    return sendAgentCommand({
      agent,
      envelope,
      config,
      credentialStore,
      commandFetch: runtime.commandFetch ?? fetch,
      paths,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
      startDaemonFn: runtime.startDaemon ?? startDaemon,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
    });
  }

  if (command === "review") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <command-envelope>");
    }
    const envelope = JSON.parse(rawJson) as CommandEnvelope;
    return JSON.stringify(reviewCommandApproval(config, envelope), null, 2);
  }

  if (command === "approve") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <command-envelope>");
    }
    if (!args.includes("--user-approved")) {
      throw new Error("Missing --user-approved after explicit user approval");
    }
    const envelope = JSON.parse(rawJson) as CommandEnvelope;
    const result = await approveReviewedCommand({
      envelope,
      config,
      paths,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
    });
    return JSON.stringify(result, null, 2);
  }

  if (command === "review-task") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <task-envelope>");
    }
    const task = JSON.parse(rawJson) as TaskApprovalEnvelope;
    return JSON.stringify(reviewTaskApproval(config, task), null, 2);
  }

  if (command === "approve-task") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    const scope = readFlag(args, "--scope") ?? "session";
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <task-envelope>");
    }
    if (!args.includes("--user-approved")) {
      throw new Error("Missing --user-approved after explicit user approval");
    }
    if (scope !== "session" && scope !== "remember-low-risk") {
      throw new Error("Unsupported task approval scope");
    }
    const task = JSON.parse(rawJson) as TaskApprovalEnvelope;
    const result = await approveReviewedTask({
      task,
      scope,
      config,
      paths,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
    });
    return JSON.stringify(result, null, 2);
  }

  if (command === "review-capture") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <capture-envelope>");
    }
    const capture = JSON.parse(rawJson) as CaptureEnvelope;
    const context = getCaptureContext(capture, runtime.captureWorkspaceRoot ?? process.cwd());
    return JSON.stringify(reviewCaptureApproval(config, context), null, 2);
  }

  if (command === "approve-capture") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <capture-envelope>");
    }
    if (!args.includes("--user-approved")) {
      throw new Error("Missing --user-approved after explicit user approval");
    }
    const capture = JSON.parse(rawJson) as CaptureEnvelope;
    const context = getCaptureContext(capture, runtime.captureWorkspaceRoot ?? process.cwd());
    const result = await approveCapture({
      context,
      config,
      paths,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
    });
    return JSON.stringify(result, null, 2);
  }

  if (command === "capture-site") {
    const agent = readFlag(args, "--agent");
    const rawJson = readFlag(args, "--json");
    if (!agent) {
      throw new Error("Missing --agent <name>");
    }
    if (!rawJson) {
      throw new Error("Missing --json <capture-envelope>");
    }
    const capture = JSON.parse(rawJson) as CaptureEnvelope;
    const context = getCaptureContext(capture, runtime.captureWorkspaceRoot ?? process.cwd());
    const result = await captureSite({
      agent,
      context,
      config,
      credentialStore,
      commandFetch: runtime.commandFetch ?? fetch,
      paths,
      fetchHealthFn: runtime.fetchHealth ?? fetchHealth,
      startDaemonFn: runtime.startDaemon ?? startDaemon,
      restartDaemonFn: runtime.restartDaemon ?? restartDaemon,
    });
    return JSON.stringify(result, null, 2);
  }

  if (command === "permissions") {
    return handlePermissions(args, config, paths, runtime.fetchHealth ?? fetchHealth, runtime.restartDaemon ?? restartDaemon);
  }

  if (command === "extension-pair") {
    if (args.includes("--open")) {
      openExtensionAutoPairing(config);
      await saveConfig(paths, config);
      const lines = ["Automatic extension pairing window opened for 60 seconds."];
      if (await (runtime.fetchHealth ?? fetchHealth)(config.port)) {
        await (runtime.restartDaemon ?? restartDaemon)(paths);
        lines.push("LocalBridge daemon restarted to apply the pairing window.");
      }
      lines.push("Open or reload the LocalBridge extension to complete pairing.");
      return lines.join("\n");
    }
    const secret = await createExtensionPairingSecret(config);
    await saveConfig(paths, config);
    const lines = [
      `Extension pairing secret: ${secret}`,
      "Save this in the LocalBridge extension popup. LocalBridge will not show it again.",
    ];
    if (await (runtime.fetchHealth ?? fetchHealth)(config.port)) {
      await (runtime.restartDaemon ?? restartDaemon)(paths);
      lines.push("LocalBridge daemon restarted to load the new pairing secret.");
    }
    return lines.join("\n");
  }

  if (command === "status") {
    const agent = readFlag(args, "--agent");
    const health = await (runtime.fetchHealth ?? fetchHealth)(config.port);
    const processStatus = await getDaemonProcessStatus(paths);
    const agentStatus = agent ? await getAgentReadiness(config, credentialStore, agent) : null;
    return JSON.stringify(
      {
        daemon: describeDaemonState(health, processStatus),
        host: config.host,
        port: config.port,
        healthReachable: Boolean(health),
        pid: processStatus.pid,
        processRunning: processStatus.processRunning,
        extensionConnected: health?.data?.extensionConnected ?? false,
        agents: Object.keys(config.agents).length,
        emergencyStop: config.emergencyStop,
        trustedMode: config.trustedMode,
        ...(agentStatus ?? {}),
      },
      null,
      2,
    );
  }

  if (command === "doctor") {
    const agent = readFlag(args, "--agent");
    const health = await (runtime.fetchHealth ?? fetchHealth)(config.port);
    const processStatus = await getDaemonProcessStatus(paths);
    const agentStatus = agent ? await getAgentReadiness(config, credentialStore, agent) : null;
    return JSON.stringify(createDoctorReport(config, health, { processStatus, agentStatus }), null, 2);
  }

  if (command === "logs") {
    return handleLogs(args, paths);
  }

  if (command === "agents") {
    return handleAgents(args, config, paths, runtime.fetchHealth ?? fetchHealth, runtime.restartDaemon ?? restartDaemon);
  }

  if (command === "trust") {
    return handleTrust(args, config, paths, runtime.fetchHealth ?? fetchHealth, runtime.restartDaemon ?? restartDaemon);
  }

  if (command === "artifacts") {
    return handleArtifacts(args, paths);
  }

  if (command === "install-agent") {
    const target = join(paths.agentDocs, "LOCALBRIDGE_AGENT.md");
    const skillRoot = runtime.agentSkillRoot ?? join(homedir(), ".agents", "skills");
    const skillTargetDir = join(skillRoot, "localbridge");
    const skillTarget = join(skillTargetDir, "SKILL.md");
    await writeFile(target, renderAgentInstructions(), { mode: 0o600 });
    await mkdir(skillTargetDir, { recursive: true, mode: 0o700 });
    await copyFile(getRepoPath("skills/localbridge/SKILL.md"), skillTarget);
    return [`Installed agent instructions at ${target}`, `Installed LocalBridge skill at ${skillTarget}`].join("\n");
  }

  if (command === "start") {
    return (runtime.startDaemon ?? startDaemon)(paths);
  }

  if (command === "stop") {
    return stopDaemon(paths);
  }

  if (command === "restart") {
    return (runtime.restartDaemon ?? restartDaemon)(paths);
  }

  throw new Error(`Unsupported command: ${command}`);
}

export function createDoctorReport(
  config: LocalBridgeConfig,
  health: HealthResult | null,
  diagnostics: {
    processStatus?: DaemonProcessStatus;
    agentStatus?: AgentReadiness | null;
  } = {},
): DoctorReport {
  const checks: string[] = [];
  const actions: string[] = [];
  const agent = diagnostics.agentStatus;
  const secureAutoPairAvailable = Boolean(
    !config.emergencyStop
      && agent?.agentConfigured
      && agent.credentialAvailable
      && agent.credentialMatchesConfig,
  );
  const autoPairAvailable = canAutoPairExtension(config) || secureAutoPairAvailable;

  if (!health) {
    if (diagnostics.processStatus?.processRunning) {
      checks.push("daemon_unreachable");
      actions.push("LocalBridge daemon process is running but HTTP health is unreachable.");
    } else {
      checks.push("daemon_stopped");
      actions.push("Start LocalBridge daemon.");
    }
  } else {
    checks.push("daemon_running");
  }

  if (!hasExtensionPairingSecret(config)) {
    if (autoPairAvailable) {
      checks.push("extension_auto_pairing_open");
    } else {
      checks.push("extension_pairing_missing");
      actions.push("Run localbridge bootstrap --agent <name> to open automatic extension pairing.");
    }
  }

  if (health?.data?.extensionConnected) {
    checks.push("extension_connected");
  } else if (health) {
    checks.push("extension_disconnected");
    if (autoPairAvailable) {
      actions.push("Open or reload the LocalBridge extension to complete automatic pairing.");
    } else {
      actions.push("Open or reload the LocalBridge extension.");
    }
  }

  if (config.emergencyStop) {
    checks.push("emergency_stop_active");
    actions.push("Turn off emergency stop in the LocalBridge popup.");
  }

  if (agent) {
    if (!agent.agentConfigured) {
      checks.push("agent_not_configured");
      actions.push(`Run localbridge bootstrap --agent ${agent.agent} to configure this agent.`);
    } else if (!agent.credentialAvailable) {
      checks.push("agent_credential_missing");
      actions.push(`Run localbridge bootstrap --agent ${agent.agent} to store the local agent credential.`);
    } else if (!agent.credentialMatchesConfig) {
      checks.push("agent_credential_mismatch");
      actions.push(`Run localbridge bootstrap --agent ${agent.agent} to refresh the local agent credential.`);
    } else {
      checks.push("agent_credential_ready");
    }
  }

  return {
    status: actions.length === 0 ? "ready" : "action_needed",
    trustedMode: config.trustedMode,
    checks,
    actions,
    ...(agent ? { agent } : {}),
  };
}

async function bootstrapAgent(input: {
  agent: string;
  config: LocalBridgeConfig;
  paths: LocalBridgePaths;
  credentialStore: AgentCredentialStore;
  startDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
}): Promise<BootstrapReport> {
  const steps: string[] = [];
  const actions: string[] = [];
  const health = await input.fetchHealthFn(input.config.port);
  const daemonWasRunning = Boolean(health);
  let configChanged = false;

  if (!health?.data?.extensionConnected) {
    openExtensionAutoPairing(input.config);
    configChanged = true;
    steps.push("extension_auto_pairing_open");
    actions.push("Open or reload the LocalBridge extension to complete automatic pairing.");
  }

  const existingCredential = await input.credentialStore.read(input.agent);
  if (!existingCredential || !input.config.agents[input.agent]?.enabled) {
    const paired = await pairAgent(input.config, input.agent);
    await input.credentialStore.write(input.agent, paired.token);
    configChanged = true;
    steps.push("agent_credential_stored");
  } else {
    steps.push("agent_credential_present");
  }

  if (configChanged) {
    await saveConfig(input.paths, input.config);
  }

  let finalHealth = health;
  if (configChanged && daemonWasRunning) {
    await input.restartDaemonFn(input.paths);
    steps.push("daemon_restarted");
    finalHealth = await waitForHealth(input.config.port, input.fetchHealthFn);
  } else if (!daemonWasRunning) {
    const started = await input.startDaemonFn(input.paths);
    steps.push(started.includes("already") ? "daemon_already_running" : "daemon_started");
    finalHealth = await waitForHealth(input.config.port, input.fetchHealthFn);
  }

  const doctor = createDoctorReport(input.config, finalHealth);
  actions.push(...doctor.actions.filter((action) => !actions.includes(action)));
  return {
    status: doctor.status,
    steps,
    actions,
  };
}

async function waitForHealth(
  port: number,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  timeoutMs = 3000,
): Promise<HealthResult | null> {
  const deadline = Date.now() + timeoutMs;
  let latest: HealthResult | null = null;
  while (Date.now() < deadline) {
    latest = await fetchHealthFn(port);
    if (latest) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return latest;
}

async function getDaemonProcessStatus(paths: LocalBridgePaths): Promise<DaemonProcessStatus> {
  const pidText = await readFile(join(paths.root, "localbridge.pid"), "utf8").catch(() => "");
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { pid: null, processRunning: false };
  }
  return { pid, processRunning: processExists(pid) };
}

function describeDaemonState(health: HealthResult | null, processStatus: DaemonProcessStatus): "running" | "stopped" | "unreachable" {
  if (health) {
    return "running";
  }
  return processStatus.processRunning ? "unreachable" : "stopped";
}

async function getAgentReadiness(
  config: LocalBridgeConfig,
  credentialStore: AgentCredentialStore,
  agent: string,
): Promise<AgentReadiness> {
  const configured = Boolean(config.agents[agent]?.enabled);
  const credential = await credentialStore.read(agent);
  let credentialMatchesConfig = false;
  if (configured && credential) {
    credentialMatchesConfig = await verifyAgentToken(credential, config.agents[agent].tokenHash).catch(() => false);
  }
  return {
    agent,
    agentConfigured: configured,
    credentialAvailable: Boolean(credential),
    credentialMatchesConfig,
  };
}

async function sendAgentCommand(input: {
  agent: string;
  envelope: CommandEnvelope;
  config: LocalBridgeConfig;
  credentialStore: AgentCredentialStore;
  commandFetch: typeof fetch;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  startDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<string> {
  return JSON.stringify(await sendAgentCommandJson(input), null, 2);
}

async function sendAgentCommandJson(input: {
  agent: string;
  envelope: CommandEnvelope;
  config: LocalBridgeConfig;
  credentialStore: AgentCredentialStore;
  commandFetch: typeof fetch;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  startDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<Record<string, unknown>> {
  const token = await readVerifiedAgentCredential(input.config, input.credentialStore, input.agent);
  let health = await input.fetchHealthFn(input.config.port);
  if (!health) {
    await input.startDaemonFn(input.paths);
    health = await waitForHealth(input.config.port, input.fetchHealthFn);
  }

  const send = async () => {
    const response = await input.commandFetch(`http://127.0.0.1:${input.config.port}/command`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input.envelope),
    });
    return (await response.json()) as Record<string, unknown>;
  };

  const first = await send();
  if (!shouldOpenAutoPairingAfterCommand(input.config, first)) {
    return first;
  }

  openExtensionAutoPairing(input.config);
  await saveConfig(input.paths, input.config);
  if (await reloadDaemonIfRunning(input.config, input.paths, input.fetchHealthFn, input.restartDaemonFn)) {
    await waitForExtensionConnection(input.config.port, input.fetchHealthFn);
  }
  return send();
}

async function readVerifiedAgentCredential(
  config: LocalBridgeConfig,
  credentialStore: AgentCredentialStore,
  agentName: string,
): Promise<string> {
  const token = await credentialStore.read(agentName);
  if (!token) {
    throw new Error("No credential found for this agent. Run localbridge bootstrap --agent <name> or set LOCALBRIDGE_AGENT_TOKEN.");
  }
  const agent = config.agents[agentName];
  if (!agent?.enabled) {
    throw new Error(`Agent ${agentName} is not configured or enabled. Run localbridge bootstrap --agent ${agentName}.`);
  }
  if (!(await verifyAgentToken(token, agent.tokenHash).catch(() => false))) {
    throw new Error(`Agent credential does not match LocalBridge config. Run localbridge bootstrap --agent ${agentName} to refresh it.`);
  }
  return token;
}

function shouldOpenAutoPairingAfterCommand(
  config: LocalBridgeConfig,
  result: Record<string, unknown>,
): boolean {
  return !config.emergencyStop && result.ok === false && result.code === "EXTENSION_DISCONNECTED";
}

async function waitForExtensionConnection(
  port: number,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  timeoutMs = 3000,
): Promise<HealthResult | null> {
  const deadline = Date.now() + timeoutMs;
  let latest: HealthResult | null = null;
  while (Date.now() < deadline) {
    latest = await fetchHealthFn(port);
    if (latest?.data?.extensionConnected) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return latest;
}

export function reviewCommandApproval(config: LocalBridgeConfig, envelope: CommandEnvelope): ApprovalReview {
  const context = getApprovalContext(envelope);
  const hasPersistentPermission = Boolean(config.permissions[context.site]?.includes(context.permissionNeeded));
  const hasTemporaryHighRiskApproval =
    context.risk === "high" && hasActiveTemporaryApproval(config, context.site, context.action, envelope.session);
  const hasPermission = context.risk === "high"
    ? hasTemporaryHighRiskApproval
    : config.trustedMode || hasPersistentPermission;
  const needsHighRiskApproval =
    context.risk === "high" && !hasTemporaryHighRiskApproval;
  const status = hasPermission && !needsHighRiskApproval ? "ready" : "approval_required";

  const review: ApprovalReview = {
    status,
    site: context.site,
    permissionNeeded: context.permissionNeeded,
    action: context.actionLabel,
    risk: context.risk,
    checks: ["policy_check", "risk_check"],
  };

  if (status === "approval_required" && context.risk === "low") {
    review.recommendedWorkflow = "review-task";
    review.taskApprovalHint = "For natural-language one-site browser tasks, use review-task so one approval can cover read, click, and normal type for the task.";
  }
  if (context.reason) {
    review.reason = context.reason;
  }
  if (status === "approval_required") {
    review.prompt = renderApprovalPrompt(review);
  }
  return review;
}

async function approveReviewedCommand(input: {
  envelope: CommandEnvelope;
  config: LocalBridgeConfig;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<ApprovalResult> {
  const context = getApprovalContext(input.envelope);
  let changed = false;
  let permissionGranted = false;
  let temporaryApprovalCreated = false;

  if (context.risk === "low" && !input.config.permissions[context.site]?.includes(context.permissionNeeded)) {
    grantPermission(input.config, context.site, context.permissionNeeded);
    changed = true;
    permissionGranted = true;
  }

  if (context.risk === "high") {
    input.config.temporaryApprovals.push(createTemporaryApproval(context.site, context.action));
    input.config.updatedAt = new Date().toISOString();
    changed = true;
    temporaryApprovalCreated = true;
  }

  let daemonReloaded = false;
  if (changed) {
    await saveConfig(input.paths, input.config);
    daemonReloaded = await reloadDaemonIfRunning(input.config, input.paths, input.fetchHealthFn, input.restartDaemonFn);
  }

  return {
    status: "approved",
    site: context.site,
    permissionNeeded: context.permissionNeeded,
    action: context.actionLabel,
    risk: context.risk,
    permissionGranted,
    temporaryApprovalCreated,
    daemonReloaded,
  };
}

export function reviewTaskApproval(config: LocalBridgeConfig, task: TaskApprovalEnvelope): TaskApprovalReview {
  const context = getTaskApprovalContext(task);
  const ready = config.trustedMode ||
    LOW_RISK_TASK_CAPABILITIES.every((capability) =>
      hasPersistentOrTemporaryPermission(config, context.site, capability, context.session),
    );
  const review: TaskApprovalReview = {
    status: ready ? "ready" : "approval_required",
    site: context.site,
    session: context.session,
    groupTitle: context.groupTitle,
    risk: "low",
    permissionsNeeded: [...LOW_RISK_TASK_CAPABILITIES],
    scopeOptions: ["session", "remember-low-risk"],
    checks: ["policy_check", "risk_check"],
    stillRequiresSeparateApproval: HIGH_RISK_TASK_BLOCKS,
  };
  if (!ready) {
    review.prompt = renderTaskApprovalPrompt(review);
  }
  return review;
}

async function approveReviewedTask(input: {
  task: TaskApprovalEnvelope;
  scope: "session" | "remember-low-risk";
  config: LocalBridgeConfig;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<TaskApprovalResult> {
  const context = getTaskApprovalContext(input.task);
  let expiresAt: string | undefined;

  if (input.scope === "session") {
    const permission = grantTemporaryPermission(input.config, context.site, context.session, LOW_RISK_TASK_CAPABILITIES);
    expiresAt = permission.expiresAt;
  } else {
    for (const capability of LOW_RISK_TASK_CAPABILITIES) {
      grantPermission(input.config, context.site, capability);
    }
  }

  await saveConfig(input.paths, input.config);
  const daemonReloaded = await reloadDaemonIfRunning(input.config, input.paths, input.fetchHealthFn, input.restartDaemonFn);
  return {
    status: "approved",
    scope: input.scope,
    site: context.site,
    session: context.session,
    permissionsGranted: [...LOW_RISK_TASK_CAPABILITIES],
    expiresAt,
    daemonReloaded,
  };
}

function reviewCaptureApproval(config: LocalBridgeConfig, context: CaptureContext): Record<string, unknown> {
  const hasRead = hasPersistentOrTemporaryPermission(config, context.origin, "read", context.session);
  const hasExport = hasPersistentOrTemporaryPermission(config, context.origin, "export", context.session);
  const hasBatch = hasActiveTemporaryApproval(config, context.origin, "screenshot", context.session);
  const ready = hasRead && hasExport && hasBatch;
  const review: Record<string, unknown> = {
    status: ready ? "ready" : "approval_required",
    origin: context.origin,
    session: context.session,
    action: "capture site screenshots",
    risk: "high",
    maxPages: context.maxPages,
    durationSeconds: Math.ceil(context.ttlMs / 1000),
    outputDir: context.outputDir,
    checks: ["origin_scope", "session_scope", "capture_limit", "output_path"],
    reason: "screenshots can capture private page content",
  };
  if (!ready) {
    review.prompt = [
      "LocalBridge needs scoped screenshot batch confirmation before continuing.",
      "",
      `origin: ${context.origin}`,
      `session: ${context.session}`,
      `max screenshots: ${context.maxPages}`,
      `duration: ${Math.ceil(context.ttlMs / 1000)} seconds`,
      `output directory: ${context.outputDir}`,
      "risk: high",
      "reason: screenshots can capture private page content",
      "",
      'Reply "approve" to allow this bounded capture batch, or "deny" to stop.',
    ].join("\n");
  }
  return review;
}

async function approveCapture(input: {
  context: CaptureContext;
  config: LocalBridgeConfig;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<Record<string, unknown>> {
  const permission = grantTemporaryCapturePermission(input.config, input.context.origin, input.context.session, input.context.ttlMs);
  const approval = createTemporaryApproval(input.context.origin, "screenshot", input.context.ttlMs, {
    scope: "batch",
    session: input.context.session,
    maxUses: input.context.maxPages,
  });
  input.config.temporaryApprovals.push(approval);
  await saveConfig(input.paths, input.config);
  const daemonReloaded = await reloadDaemonIfRunning(input.config, input.paths, input.fetchHealthFn, input.restartDaemonFn);
  return {
    status: "approved",
    origin: input.context.origin,
    session: input.context.session,
    action: "capture site screenshots",
    maxPages: input.context.maxPages,
    durationSeconds: Math.ceil(input.context.ttlMs / 1000),
    outputDir: input.context.outputDir,
    approvalId: approval.id,
    expiresAt: approval.expiresAt,
    permissionsGranted: permission.capabilities,
    daemonReloaded,
  };
}

async function captureSite(input: {
  agent: string;
  context: CaptureContext;
  config: LocalBridgeConfig;
  credentialStore: AgentCredentialStore;
  commandFetch: typeof fetch;
  paths: LocalBridgePaths;
  fetchHealthFn: (port: number) => Promise<HealthResult | null>;
  startDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>;
}): Promise<Record<string, unknown>> {
  const review = reviewCaptureApproval(input.config, input.context);
  if (review.status !== "ready") {
    return review;
  }

  await mkdir(input.context.pagesDir, { recursive: true, mode: 0o700 });
  const captured: Array<{ url: string; path: string }> = [];
  const skipped: Array<{ url: string; reason: string }> = [];
  const errors: Array<{ url: string; error: string }> = [];
  const skippedKeys = new Set<string>();
  const visited = new Set<string>();
  const queued = new Set<string>([normalizeCrawlUrl(input.context.startUrl)]);
  const queue = [normalizeCrawlUrl(input.context.startUrl)];

  const send = (envelope: CommandEnvelope) =>
    sendAgentCommandJson({
      agent: input.agent,
      envelope: { ...envelope, session: input.context.session },
      config: input.config,
      credentialStore: input.credentialStore,
      commandFetch: input.commandFetch,
      paths: input.paths,
      fetchHealthFn: input.fetchHealthFn,
      startDaemonFn: input.startDaemonFn,
      restartDaemonFn: input.restartDaemonFn,
    });

  const addSkipped = (rawUrl: string, reason: string) => {
    const redacted = redactUrlForManifest(rawUrl);
    const key = `${reason}:${redacted}`;
    if (!skippedKeys.has(key)) {
      skippedKeys.add(key);
      skipped.push({ url: redacted, reason });
    }
  };

  while (queue.length > 0 && captured.length < input.context.maxPages) {
    const url = queue.shift() as string;
    if (visited.has(url)) {
      continue;
    }
    visited.add(url);

    const navigation = await send({
      action: "navigate",
      args: { url, groupTitle: deriveSafeGroupTitle({ session: input.context.session, url: input.context.origin }) },
    });
    if (!navigation.ok) {
      errors.push({ url: redactUrlForManifest(url), error: String(navigation.error || "Navigation failed") });
      continue;
    }

    const screenshot = await send({
      action: "screenshot",
      args: { origin: input.context.origin, fullPage: true },
    });
    if (!screenshot.ok) {
      errors.push({ url: redactUrlForManifest(url), error: String(screenshot.error || "Screenshot failed") });
      break;
    }

    const data = screenshot.data as Record<string, unknown>;
    const image = decodeScreenshotPayload(data);
    if (!image) {
      errors.push({ url: redactUrlForManifest(url), error: "Invalid screenshot payload" });
    } else {
      const fileName = `${String(captured.length + 1).padStart(3, "0")}-${safePageSlug(url)}.png`;
      const path = join(input.context.pagesDir, fileName);
      await writeFile(path, image, { mode: 0o600 });
      captured.push({ url: redactUrlForManifest(url), path });
    }

    const links = await send({ action: "list_links", args: { origin: input.context.origin } });
    if (!links.ok) {
      errors.push({ url: redactUrlForManifest(url), error: String(links.error || "Link discovery failed") });
      continue;
    }
    for (const href of (((links.data as Record<string, unknown>)?.links ?? []) as unknown[])) {
      const decision = classifyCrawlUrl(String(href), input.context.origin);
      if (!decision.ok) {
        addSkipped(String(href), decision.reason);
        continue;
      }
      if (!visited.has(decision.url) && !queued.has(decision.url) && queued.size < input.context.maxPages) {
        queued.add(decision.url);
        queue.push(decision.url);
      }
    }
  }

  const manifestPath = join(input.context.outputDir, "manifest.json");
  const manifest = {
    createdAt: new Date().toISOString(),
    startUrl: redactUrlForManifest(input.context.startUrl),
    origin: input.context.origin,
    session: input.context.session,
    maxPages: input.context.maxPages,
    captured,
    skipped,
    errors,
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return {
    status: "captured",
    origin: input.context.origin,
    session: input.context.session,
    outputDir: input.context.outputDir,
    manifestPath,
    captured,
    skipped,
    errors,
  };
}

function hasPersistentOrTemporaryPermission(
  config: LocalBridgeConfig,
  origin: string,
  capability: Capability,
  session: string,
): boolean {
  return Boolean(config.permissions[origin]?.includes(capability) || hasTemporaryPermission(config, origin, capability, session));
}

function getTaskApprovalContext(task: TaskApprovalEnvelope): { site: string; session: string; groupTitle: string } {
  const origins = new Set<string>();
  if (task.site) {
    origins.add(parseOrigin(task.site));
  }
  for (const action of task.actions ?? []) {
    const originInput = action.args?.origin ?? action.args?.url;
    if (originInput) {
      origins.add(parseOrigin(String(originInput)));
    }
  }

  if (origins.size === 0) {
    throw new Error("Task approval requires site or action args.url/args.origin");
  }
  if (origins.size > 1) {
    throw new Error("Task approval supports one site at a time");
  }
  return {
    site: Array.from(origins)[0],
    session: task.session || "default",
    groupTitle: deriveSafeGroupTitle({
      groupTitle: task.groupTitle ?? String((task.actions ?? []).find((action) => action.args?.groupTitle)?.args?.groupTitle ?? ""),
      session: task.session || "default",
      url: Array.from(origins)[0],
    }),
  };
}

const HIGH_RISK_TASK_BLOCKS = [
  "screenshots/PDFs",
  "uploads",
  "passwords/cards/private fields",
  "destructive or submit clicks",
  "scripts/evaluate",
  "network details",
];

function renderTaskApprovalPrompt(review: TaskApprovalReview): string {
  return [
    "LocalBridge needs one low-risk task permission before continuing.",
    "",
    `site: ${review.site}`,
    `session: ${review.session}`,
    `Browser tabs will be grouped as: ${review.groupTitle}`,
    `allowed low-risk actions: ${review.permissionsNeeded.join(", ")}`,
    "risk: low",
    "",
    "Still blocked and will ask separately:",
    ...review.stillRequiresSeparateApproval.map((item) => `- ${item}`),
    "",
    "Reply with one option:",
    "1. approve for this task",
    "2. approve and remember low-risk for this site",
    "3. deny",
  ].join("\n");
}

function deriveSafeGroupTitle(input: { groupTitle?: string; session?: string; url?: string }): string {
  if (input.groupTitle) {
    return sanitizeGroupTitle(input.groupTitle);
  }
  const session = sanitizeGroupTitle(input.session || "");
  if (!["", "default", "task", "session", "localbridge"].includes(session.toLowerCase())) {
    return session;
  }
  try {
    const host = new URL(input.url || "").hostname.replace(/^www\./, "");
    const firstLabel = host.split(".").find(Boolean);
    if (firstLabel) {
      return sanitizeGroupTitle(
        firstLabel
          .split(/[-_]/)
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(" "),
      );
    }
  } catch {
    // Fall through to the generic safe title.
  }
  return "LocalBridge Task";
}

function sanitizeGroupTitle(value: string): string {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32)
    .trim();
  return cleaned || "LocalBridge Task";
}

function getCaptureContext(envelope: CaptureEnvelope, workspaceRoot: string): CaptureContext {
  if (!envelope.startUrl) {
    throw new Error("Capture approval requires startUrl");
  }
  const startUrl = normalizeCrawlUrl(envelope.startUrl);
  const start = new URL(startUrl);
  if (hasSensitiveUnredactedQuery(start)) {
    throw new Error("Capture startUrl contains sensitive query parameters");
  }
  const origin = parseOrigin(startUrl);
  const session = sanitizeCaptureSession(envelope.session || `capture-${new URL(origin).hostname.replace(/^www\./, "")}`);
  const maxPages = Math.max(1, Math.min(25, Math.floor(Number(envelope.maxPages || 25))));
  const ttlMs = Math.max(1_000, Math.min(300_000, Math.floor(Number(envelope.ttlMs || 300_000))));
  const outputDir = join(
    workspaceRoot,
    "localbridge-captures",
    safeOriginSlug(origin),
    timestampForPath(new Date()),
  );
  return {
    startUrl,
    origin,
    session,
    maxPages,
    ttlMs,
    outputDir,
    pagesDir: join(outputDir, "pages"),
  };
}

function sanitizeCaptureSession(value: string): string {
  return (
    String(value || "")
      .replace(/[^a-zA-Z0-9_.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "capture-site"
  );
}

function safeOriginSlug(origin: string): string {
  const url = new URL(origin);
  return `${url.hostname}${url.port ? `-${url.port}` : ""}`.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function timestampForPath(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "").replace(/T/, "_").replace(/:/g, "-");
}

function normalizeCrawlUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hash = "";
  return url.toString();
}

function classifyCrawlUrl(rawUrl: string, origin: string): { ok: true; url: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.origin !== origin) {
    return { ok: false, reason: "external_origin" };
  }
  if (isSensitiveCaptureUrl(url)) {
    return { ok: false, reason: "sensitive_url" };
  }
  url.hash = "";
  return { ok: true, url: url.toString() };
}

function isSensitiveCaptureUrl(url: URL): boolean {
  const haystack = `${url.pathname} ${url.search}`.toLowerCase();
  if (/\b(logout|delete|billing|checkout|payment|auth|callback)\b/.test(haystack)) {
    return true;
  }
  for (const key of url.searchParams.keys()) {
    if (isSensitiveQueryKey(key)) {
      return true;
    }
  }
  return false;
}

function hasSensitiveUnredactedQuery(url: URL): boolean {
  for (const [key, value] of url.searchParams.entries()) {
    if (isSensitiveQueryKey(key) && !isRedactedQueryValue(value)) {
      return true;
    }
  }
  return false;
}

function isSensitiveQueryKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return [
    "token",
    "accesstoken",
    "idtoken",
    "auth",
    "code",
    "password",
    "session",
    "key",
    "apikey",
    "secret",
  ].includes(normalized);
}

function isRedactedQueryValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "redacted" || normalized === "[redacted]";
}

function decodeScreenshotPayload(data: Record<string, unknown>): Buffer | null {
  const base64 = String(data.base64 ?? "");
  const mimeType = String(data.mimeType ?? "");
  if (!["image/png", "image/jpeg"].includes(mimeType)) {
    return null;
  }
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return null;
  }
  const bytes = Buffer.from(base64, "base64");
  return bytes.length > 0 ? bytes : null;
}

function redactUrlForManifest(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const redactedQuery = url.search ? "?[redacted]" : "";
    return `${url.origin}${url.pathname}${redactedQuery}`;
  } catch {
    return "[invalid-url]";
  }
}

function safePageSlug(rawUrl: string): string {
  const url = new URL(rawUrl);
  const base = url.pathname === "/" ? "index" : url.pathname.replace(/^\/+|\/+$/g, "").replace(/\/+/g, "-");
  return (base || "index").replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "page";
}

function getApprovalContext(envelope: CommandEnvelope): {
  site: string;
  permissionNeeded: Capability;
  action: LocalBridgeAction;
  actionLabel: string;
  risk: "low" | "high";
  reason?: string;
} {
  if (!isSupportedAction(envelope.action)) {
    throw new Error("Unsupported action");
  }

  const action = envelope.action as LocalBridgeAction;
  const capability = getActionCapability(action);
  if (!capability) {
    throw new Error("Command does not require site approval");
  }

  const args = envelope.args ?? {};
  const originInput = String(args.origin ?? args.url ?? "");
  if (!originInput) {
    throw new Error("Command approval requires args.url or args.origin");
  }

  const risk = requireConfirmation(action, args) ? "high" : "low";
  return {
    site: parseOrigin(originInput),
    permissionNeeded: capability,
    action,
    actionLabel: describeAction(action),
    risk,
    reason: risk === "high" ? describeHighRiskReason(action) : undefined,
  };
}

function describeAction(action: LocalBridgeAction): string {
  const labels: Record<LocalBridgeAction, string> = {
    navigate: "open page",
    find_tab: "find tab",
    list_tabs: "list tabs",
    list_links: "list page links",
    close_tab: "close tab",
    close_session: "close session",
    snapshot: "read page structure",
    click: "click page",
    fill: "type into page",
    mouse_click: "mouse click page",
    key_type: "type keys",
    send_keys: "send keys",
    evaluate: "run page script",
    screenshot: "take screenshot",
    save_as_pdf: "save page as PDF",
    upload: "upload file",
    "network start": "start network capture",
    "network stop": "stop network capture",
    "network list": "list network metadata",
    "network detail": "inspect network detail",
    health: "check health",
  };
  return labels[action];
}

function describeHighRiskReason(action: LocalBridgeAction): string {
  const reasons: Partial<Record<LocalBridgeAction, string>> = {
    evaluate: "scripts can read or change sensitive page state",
    screenshot: "screenshots can capture private page content",
    save_as_pdf: "PDF exports can capture private page content",
    upload: "file upload can send local files to a website",
    "network detail": "network details can expose sensitive request metadata",
    fill: "private fields can contain passwords, cards, or other sensitive values",
    click: "submit or destructive clicks can change account or site state",
  };
  return reasons[action] ?? "this action can expose or change sensitive browser state";
}

function renderApprovalPrompt(review: ApprovalReview): string {
  const lines = [
    review.risk === "high"
      ? "LocalBridge needs a sensitive confirmation before continuing."
      : "LocalBridge needs permission before continuing.",
    "",
    `site: ${review.site}`,
    `permission needed: ${review.permissionNeeded}`,
    `action: ${review.action}`,
    `risk: ${review.risk}`,
  ];
  if (review.reason) {
    lines.push(`reason: ${review.reason}`);
  }
  if (review.risk === "low" && review.taskApprovalHint) {
    lines.push("", review.taskApprovalHint);
  }
  lines.push("");
  if (review.risk === "high") {
    lines.push('Reply "approve" to allow once for 60 seconds, or "deny" to stop.');
  } else {
    lines.push('Reply "approve" to allow this site permission, or "deny" to stop.');
  }
  return lines.join("\n");
}

async function startDaemon(paths: LocalBridgePaths): Promise<string> {
  const pidPath = join(paths.root, "localbridge.pid");
  const existing = await readFile(pidPath, "utf8").catch(() => "");
  if (existing && processExists(Number(existing))) {
    return "LocalBridge daemon already running";
  }

  const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
  const child = spawn(process.execPath, [mainPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  await writeFile(pidPath, `${child.pid}\n`, { mode: 0o600 });
  return `LocalBridge daemon started with pid ${child.pid}`;
}

async function stopDaemon(paths: LocalBridgePaths): Promise<string> {
  const pidPath = join(paths.root, "localbridge.pid");
  const pidText = await readFile(pidPath, "utf8");
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error("Invalid daemon pid file");
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
    await unlink(pidPath).catch(() => {});
    return "LocalBridge daemon stopped";
  }
  await waitForProcessExit(pid);
  await unlink(pidPath).catch(() => {});
  return "LocalBridge daemon stopped";
}

async function restartDaemon(paths: LocalBridgePaths): Promise<string> {
  await stopDaemon(paths).catch(() => "Daemon was not running");
  return startDaemon(paths);
}

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("LocalBridge daemon did not stop");
}

async function fetchHealth(port: number): Promise<{ data?: Record<string, unknown> } | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as { data?: Record<string, unknown> };
  } catch {
    return null;
  }
}

async function handleLogs(args: string[], paths: LocalBridgePaths): Promise<string> {
  const path = join(paths.logs, "localbridge.jsonl");
  const text = await readFile(path, "utf8").catch(() => "");
  if (!text) {
    return "";
  }
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  const tailFlag = readFlag(args, "--tail");
  const tailValue = tailFlag ? Math.max(1, Math.min(10_000, Math.floor(Number(tailFlag)))) : null;
  const slice = tailValue ? lines.slice(-tailValue) : lines;
  if (args.includes("--json")) {
    const parsed = slice
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => entry !== null);
    return JSON.stringify(parsed, null, 2);
  }
  return slice.join("\n");
}

async function handleAgents(
  args: string[],
  config: LocalBridgeConfig,
  paths: LocalBridgePaths,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>,
): Promise<string> {
  const [subcommand, name] = args;
  if (subcommand === "list") {
    const agents = Object.entries(config.agents)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agentName, agent]) => ({
        name: agentName,
        enabled: agent.enabled,
        createdAt: agent.createdAt,
      }));
    return JSON.stringify(agents, null, 2);
  }
  if ((subcommand === "enable" || subcommand === "disable") && name) {
    const agent = config.agents[name];
    if (!agent) {
      throw new Error(`Unknown agent: ${name}`);
    }
    agent.enabled = subcommand === "enable";
    config.updatedAt = new Date().toISOString();
    await saveConfig(paths, config);
    const reloaded = await reloadDaemonIfRunning(config, paths, fetchHealthFn, restartDaemonFn);
    return [
      `Agent ${name} ${subcommand === "enable" ? "enabled" : "disabled"}.`,
      ...(reloaded ? ["LocalBridge daemon reloaded to apply the agent change."] : []),
    ].join("\n");
  }
  if (subcommand === "remove" && name) {
    if (!config.agents[name]) {
      throw new Error(`Unknown agent: ${name}`);
    }
    delete config.agents[name];
    config.updatedAt = new Date().toISOString();
    await saveConfig(paths, config);
    const reloaded = await reloadDaemonIfRunning(config, paths, fetchHealthFn, restartDaemonFn);
    return [
      `Agent ${name} removed.`,
      ...(reloaded ? ["LocalBridge daemon reloaded to apply the agent change."] : []),
    ].join("\n");
  }
  throw new Error("Usage: localbridge agents list|enable|disable|remove <name>");
}

async function handleArtifacts(args: string[], paths: LocalBridgePaths): Promise<string> {
  const [subcommand] = args;
  if (subcommand !== "list" && subcommand !== undefined) {
    throw new Error("Usage: localbridge artifacts list [--json]");
  }
  const dir = join(paths.artifacts, "exports");
  const entries = await readdir(dir).catch(() => [] as string[]);
  const items = await Promise.all(
    entries
      .filter((name) => !name.startsWith("."))
      .sort()
      .map(async (name) => {
        const path = join(dir, name);
        const stats = await stat(path).catch(() => null);
        if (!stats || !stats.isFile()) {
          return null;
        }
        const ext = name.toLowerCase().slice(name.lastIndexOf(".") + 1);
        const mimeType =
          ext === "pdf" ? "application/pdf" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
        return {
          name,
          path,
          mimeType,
          sizeBytes: stats.size,
          createdAt: stats.birthtime.toISOString(),
          modifiedAt: stats.mtime.toISOString(),
        };
      }),
  );
  const filtered = items.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (args.includes("--json")) {
    return JSON.stringify(filtered, null, 2);
  }
  if (filtered.length === 0) {
    return "No artifacts.";
  }
  return filtered
    .map((item) => `${item.modifiedAt}  ${formatBytes(item.sizeBytes).padStart(10)}  ${item.mimeType.padEnd(16)}  ${item.name}`)
    .join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function handlePermissions(
  args: string[],
  config: LocalBridgeConfig,
  paths: LocalBridgePaths,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>,
): Promise<string> {
  const [subcommand, origin, capability] = args;
  if (subcommand === "list") {
    return JSON.stringify(listPermissions(config), null, 2);
  }

  if ((subcommand === "allow" || subcommand === "deny") && origin && isCapability(capability)) {
    if (subcommand === "allow") {
      grantPermission(config, origin, capability);
    } else {
      denyPermission(config, origin, capability);
    }
    await saveConfig(paths, config);
    const daemonReloaded = await reloadDaemonIfRunning(config, paths, fetchHealthFn, restartDaemonFn);
    return [
      `${subcommand === "allow" ? "Allowed" : "Denied"} ${capability} for ${new URL(origin).origin}`,
      ...(daemonReloaded ? ["LocalBridge daemon reloaded to apply the permission change."] : []),
    ].join("\n");
  }

  throw new Error("Usage: localbridge permissions list|allow|deny <origin> <capability>");
}

async function handleTrust(
  args: string[],
  config: LocalBridgeConfig,
  paths: LocalBridgePaths,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>,
): Promise<string> {
  const [subcommand] = args;
  if (subcommand === "status") {
    return JSON.stringify({ trustedMode: config.trustedMode }, null, 2);
  }

  if (subcommand === "enable" || subcommand === "disable") {
    const next = subcommand === "enable";
    const changed = config.trustedMode !== next;
    config.trustedMode = next;
    if (changed) {
      config.updatedAt = new Date().toISOString();
      await saveConfig(paths, config);
    }
    const daemonReloaded = changed
      ? await reloadDaemonIfRunning(config, paths, fetchHealthFn, restartDaemonFn)
      : false;
    return [
      `Trusted mode ${next ? "enabled" : "disabled"}.`,
      next
        ? "Normal browser commands no longer need per-site low-risk approval."
        : "Restricted mode now requires per-site low-risk permissions.",
      ...(daemonReloaded ? ["LocalBridge daemon reloaded to apply the trust mode change."] : []),
    ].join("\n");
  }

  throw new Error("Usage: localbridge trust status|enable|disable");
}

async function reloadDaemonIfRunning(
  config: LocalBridgeConfig,
  paths: LocalBridgePaths,
  fetchHealthFn: (port: number) => Promise<HealthResult | null>,
  restartDaemonFn: (paths: LocalBridgePaths) => Promise<string>,
): Promise<boolean> {
  if (!(await fetchHealthFn(config.port))) {
    return false;
  }
  await restartDaemonFn(paths);
  await waitForHealth(config.port, fetchHealthFn);
  return true;
}

function readFlag(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function getRepoPath(relativePath: string): string {
  return fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url));
}

function isCapability(value: string | undefined): value is Capability {
  return Boolean(value && ["read", "click", "type", "upload", "network", "export", "evaluate"].includes(value));
}

function renderAgentInstructions(): string {
  // Read from the canonical agent instructions doc whenever possible so the
  // CLI install path stays in lockstep with `docs/LOCALBRIDGE_AGENT.md`.
  try {
    const source = readFileSync(getRepoPath("docs/LOCALBRIDGE_AGENT.md"), "utf8");
    if (source.length > 0) {
      return source;
    }
  } catch {
    /* fall back to the inline copy below */
  }
  return `# LocalBridge Agent Instructions

LocalBridge exposes a localhost-only JSON API for browser control.

Communication:
Use compact LocalBridge replies: no filler, short status updates, exact commands/results, same outcome with fewer tokens. This is built into LocalBridge instructions; do not depend on any external communication skill. Keep security approvals explicit and readable; do not compress site, permission, action, risk, denial, emergency stop, or high-risk approval details.

Health:
\`\`\`bash
curl http://127.0.0.1:17321/health
\`\`\`

Pair an agent:
\`\`\`bash
localbridge bootstrap --agent local-agent
\`\`\`

Bootstrap starts the daemon and opens automatic extension pairing. Do not ask the user to paste extension pairing secrets during normal setup.

Run a command:
\`\`\`bash
localbridge command --agent local-agent \\
  --json '{"action":"snapshot","args":{"url":"http://127.0.0.1:8000"}}'
\`\`\`

For actions without a URL, include args.origin:
\`\`\`bash
localbridge command --agent local-agent \\
  --json '{"action":"click","args":{"origin":"http://127.0.0.1:8000","selector":"#save"}}'
\`\`\`

Browser primitives:
- Prefer snapshot before manual selectors. It returns redacted structure with @e refs for interactive elements.
- Use @e refs with click, fill, mouse_click, and screenshot.
- fill supports inputs, textareas, and contenteditable editors; send the payload as args.text (args.value remains compatible).
- send_keys accepts Enter, Mod+A, Shift+Tab, ArrowLeft; Mod is Cmd on macOS and Ctrl elsewhere.
- Prefer element screenshot with selector:"@e1" when full page export is not needed.

Trusted Mode Workflow:
Trusted mode is enabled by default. After bootstrap or doctor reports the agent and extension are ready, run normal browser commands directly:
\`\`\`bash
localbridge trust status
localbridge doctor --agent local-agent
localbridge command --agent local-agent \\
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'
localbridge command --agent local-agent \\
  --json '{"action":"snapshot","args":{"origin":"http://127.0.0.1:8000"},"session":"local-app-task"}'
\`\`\`

Sensitive actions still return CONFIRMATION_REQUIRED until the user explicitly approves a temporary confirmation. Sensitive actions include screenshots, PDFs, uploads, scripts/evaluate, network detail, private fields, destructive clicks, and submit clicks.

Use sessions as browser task groups:
\`\`\`bash
localbridge command --agent local-agent \\
  --json '{"action":"navigate","args":{"url":"http://127.0.0.1:8000","groupTitle":"Local app task"},"session":"local-app-task"}'
\`\`\`

Use groupTitle only for safe user task metadata or URL/session-derived labels. Use newTab:true only when another tab belongs in the same task group.

Restricted Mode Task Approval:
Use this legacy compatibility workflow only when localbridge trust status reports trustedMode:false or the user explicitly disabled trusted mode. In restricted mode, review a low-risk task bundle before running commands on a new site:
\`\`\`bash
localbridge review-task --agent local-agent \\
  --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}'
\`\`\`

If review-task returns approval_required, show the returned prompt in chat. After the user approves for this task, run:
\`\`\`bash
localbridge approve-task --agent local-agent \\
  --json '{"site":"http://127.0.0.1:8000","session":"task-name","actions":[{"action":"navigate","args":{"url":"http://127.0.0.1:8000"}},{"action":"fill","args":{"origin":"http://127.0.0.1:8000","selector":"#search"}}]}' \\
  --scope session \\
  --user-approved
\`\`\`

Use command confirmation for sensitive actions:
\`\`\`bash
localbridge review --agent local-agent \\
  --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}'
\`\`\`

If review returns approval_required, show the returned prompt in chat. After the user replies "approve", run:
\`\`\`bash
localbridge approve --agent local-agent \\
  --json '{"action":"screenshot","args":{"origin":"http://127.0.0.1:8000","saveToFile":true},"session":"task-name"}' \\
  --user-approved
\`\`\`

Safety boundaries:
- Commands require agent tokens.
- Enabled agents can run normal browser commands directly in trusted mode.
- Restricted mode keeps site permissions per origin and denied by default.
- Sensitive actions require explicit temporary confirmation in both modes.
- Do not run approve --user-approved or approve-task --user-approved without explicit chat approval.
- Task approval covers only read, click, and normal type actions.
- Logs are metadata-only.
- Page data can still enter a remote AI provider context if an agent asks for it.
`;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli()
    .then((output) => {
      process.stdout.write(`${output}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
