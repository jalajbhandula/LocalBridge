import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "tests";
const files = [];
walk(root, files);

if (files.length === 0) {
  console.error(`No test files found in ${root}`);
  process.exit(1);
}

const child = spawn(process.execPath, ["--test", ...files], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));

function walk(dir, out) {
  const entries = readdirSync(dir);
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const path = join(dir, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      walk(path, out);
    } else if (entry.endsWith(".test.ts")) {
      out.push(path);
    }
  }
}
