import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "tests";
const files = [];
walk(root, files);
process.stdout.write(files.join("\n"));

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
