export type Capability = "read" | "click" | "type" | "upload" | "network" | "export" | "evaluate";

export type LocalBridgeAction =
  | "navigate"
  | "find_tab"
  | "list_tabs"
  | "list_links"
  | "close_tab"
  | "close_session"
  | "snapshot"
  | "click"
  | "fill"
  | "mouse_click"
  | "key_type"
  | "send_keys"
  | "evaluate"
  | "screenshot"
  | "save_as_pdf"
  | "upload"
  | "network start"
  | "network stop"
  | "network list"
  | "network detail"
  | "health";

export type ErrorCode =
  | "INVALID_TOKEN"
  | "MISSING_TOKEN"
  | "POLICY_DENIED"
  | "EXTENSION_DISCONNECTED"
  | "UNSUPPORTED_ACTION"
  | "INVALID_ARGS"
  | "TIMEOUT"
  | "BROWSER_ERROR"
  | "CONFIRMATION_REQUIRED"
  | "EMERGENCY_STOP"
  | "REQUEST_TOO_LARGE"
  | "SERVER_ERROR";

export type AgentConfig = {
  tokenHash: string;
  enabled: boolean;
  createdAt: string;
};

export type TemporaryApproval = {
  id: string;
  origin: string;
  action: LocalBridgeAction;
  expiresAt: string;
  scope?: "single" | "batch";
  session?: string;
  maxUses?: number;
  usedCount?: number;
  consumed?: boolean;
};

export type TemporaryPermission = {
  id: string;
  origin: string;
  session: string;
  capabilities: Capability[];
  expiresAt: string;
};

export type LocalBridgeConfig = {
  version: number;
  host: "127.0.0.1";
  port: number;
  emergencyStop: boolean;
  trustedMode: boolean;
  sessionTimeoutMs: number;
  agents: Record<string, AgentConfig>;
  permissions: Record<string, Capability[]>;
  temporaryApprovals: TemporaryApproval[];
  temporaryPermissions: TemporaryPermission[];
  extensionPairingSecretHash?: string;
  extensionPairingSecretHashes?: string[];
  extensionAutoPairUntil?: string;
  createdAt: string;
  updatedAt: string;
};

export type CommandEnvelope = {
  action: string;
  args?: Record<string, unknown>;
  session?: string;
  requestId?: string;
};

export type CommandSuccess = {
  ok: true;
  data: Record<string, unknown>;
};

export type CommandFailure = {
  ok: false;
  error: string;
  code: ErrorCode;
};

export type CommandResult = CommandSuccess | CommandFailure;
