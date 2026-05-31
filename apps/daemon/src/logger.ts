import { mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeMetadataLog } from "../../../packages/shared/src/redaction.ts";
import type { LocalBridgePaths } from "./config.ts";

export async function appendMetadataLog(
  paths: LocalBridgePaths,
  event: Record<string, unknown>,
): Promise<void> {
  await mkdir(paths.logs, { recursive: true, mode: 0o700 });
  const entry = sanitizeMetadataLog({
    timestamp: new Date().toISOString(),
    ...event,
  });
  await appendFile(join(paths.logs, "localbridge.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}
