import test from "node:test";
import assert from "node:assert/strict";
import { scanSourceText } from "../../scripts/check-source.mjs";

test("source scanner rejects forbidden references and remote endpoints", () => {
  const remote = `https:${"//"}telemetry.example`;
  assert.deepEqual(scanSourceText(`const a = '${remote}';`), [
    `remote URL: ${remote}`,
  ]);
  assert.deepEqual(scanSourceText(String.fromCharCode(75, 105, 109, 105)), ["forbidden reference"]);
  assert.deepEqual(scanSourceText("ws://127.0.0.1:17321/ws"), []);
  assert.deepEqual(scanSourceText("http://localhost:17321/health"), []);
});

test("source scanner allows project metadata URLs only when opted in", () => {
  const projectUrl = "https:" + "//github.com/jalajbhandula/LocalBridge/issues";
  assert.deepEqual(scanSourceText(projectUrl), [`remote URL: ${projectUrl}`]);
  assert.deepEqual(scanSourceText(projectUrl, { allowProjectUrls: true }), []);
});
