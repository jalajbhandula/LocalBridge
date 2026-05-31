import test from "node:test";
import assert from "node:assert/strict";
import { validateCommandEnvelope } from "../../packages/shared/src/schema.ts";

test("validateCommandEnvelope passes through unknown actions for routing fall-through", () => {
  const result = validateCommandEnvelope("totally_made_up" as never, { foo: 1 });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.args, { foo: 1 });
  }
});

test("navigate requires url and rejects oversize payloads", () => {
  assert.equal(validateCommandEnvelope("navigate", {}).ok, false);
  assert.equal(
    validateCommandEnvelope("navigate", { url: "x".repeat(10_000) }).ok,
    false,
  );
  assert.equal(validateCommandEnvelope("navigate", { url: "http://127.0.0.1:8000" }).ok, true);
});

test("evaluate caps expression length at 64 KB", () => {
  assert.equal(validateCommandEnvelope("evaluate", { expression: "ok" }).ok, true);
  assert.equal(
    validateCommandEnvelope("evaluate", { expression: "x".repeat(64 * 1024 + 1) }).ok,
    false,
  );
});

test("evaluate accepts code alias when validating", () => {
  assert.equal(validateCommandEnvelope("evaluate", { code: "ok" }).ok, true);
});

test("upload enforces a maximum file count and per-path length", () => {
  assert.equal(
    validateCommandEnvelope("upload", {
      selector: "#file",
      files: Array.from({ length: 17 }, () => "/tmp/x"),
    }).ok,
    false,
  );
  assert.equal(
    validateCommandEnvelope("upload", {
      selector: "#file",
      files: ["/" + "a".repeat(8_000)],
    }).ok,
    false,
  );
  assert.equal(
    validateCommandEnvelope("upload", { selector: "#file", files: ["/tmp/a"] }).ok,
    true,
  );
});

test("schema rejects wrong field types with a descriptive error", () => {
  const result = validateCommandEnvelope("click", { selector: 5 as unknown as string });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /selector must be a string/);
  }
});
