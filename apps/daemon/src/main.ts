import { createDaemonServer } from "./server.ts";
import { getLocalBridgePaths, loadConfig, saveConfig } from "./config.ts";
import { appendMetadataLog } from "./logger.ts";

const paths = getLocalBridgePaths();
const config = await loadConfig(paths);
const server = createDaemonServer({ config, onConfigChanged: () => saveConfig(paths, config) });
await server.listen();

await appendMetadataLog(paths, {
  event: "daemon_started",
  status: "listening",
  port: server.port,
});

process.stdout.write(`LocalBridge daemon listening on ${server.host}:${server.port}\n`);
