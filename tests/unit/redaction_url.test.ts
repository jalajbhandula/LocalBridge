import test from "node:test";
import assert from "node:assert/strict";
import {
  redactUrlQuery,
  sanitizeArgsForLog,
  sanitizeMetadataLog,
} from "../../packages/shared/src/redaction.ts";

const GOOGLE_ORIGIN = "https:" + "//www.google.com";

test("redactUrlQuery scrubs sensitive query params", () => {
  const url = `${GOOGLE_ORIGIN}/account?token=abc&id=42&access_token=xyz`;
  const cleaned = redactUrlQuery(url);
  assert.equal(cleaned.includes("abc"), false);
  assert.equal(cleaned.includes("xyz"), false);
  assert.equal(cleaned.includes("id=42"), true);
  assert.equal(cleaned.includes("token=%5Bredacted%5D"), true);
});

test("redactUrlQuery leaves non-URL values unchanged", () => {
  assert.equal(redactUrlQuery("not a url"), "not a url");
  assert.equal(redactUrlQuery(""), "");
});

test("sanitizeArgsForLog redacts sensitive query params on url-shaped fields", () => {
  const args = sanitizeArgsForLog({
    url: `${GOOGLE_ORIGIN}/account?session=abc`,
    origin: `${GOOGLE_ORIGIN}/account?api_key=secret`,
    other: "ok",
  });
  assert.equal(JSON.stringify(args).includes("abc"), false);
  assert.equal(JSON.stringify(args).includes("secret"), false);
  assert.equal(args.other, "ok");
});

test("sanitizeMetadataLog scrubs sensitive params on url-shaped fields", () => {
  const log = sanitizeMetadataLog({
    event: "command",
    url: `${GOOGLE_ORIGIN}/account?password=hunter2`,
    origin: `${GOOGLE_ORIGIN}/account?token=abc`,
  });
  const serialized = JSON.stringify(log);
  assert.equal(serialized.includes("hunter2"), false);
  assert.equal(serialized.includes("abc"), false);
});
