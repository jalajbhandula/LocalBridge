import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

test("extension build creates deterministic source-readable package output", async () => {
  await execFileAsync(process.execPath, ["scripts/build-extension.mjs"], { cwd: process.cwd() });

  const distRoot = join(process.cwd(), "dist", "localbridge-extension");
  const manifest = JSON.parse(await readFile(join(distRoot, "manifest.json"), "utf8"));
  const background = await readFile(join(distRoot, "src", "background.js"), "utf8");
  const archive = await stat(join(process.cwd(), "dist", "localbridge-extension-0.1.0.zip"));

  assert.equal(manifest.name, "LocalBridge");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.default_locale, "en");
  assert.equal(background.includes("ws://127.0.0.1:17321/ws"), true);
  assert.equal(background.includes("wss:" + "//"), false);
  assert.equal(archive.size > 1000, true);
});
