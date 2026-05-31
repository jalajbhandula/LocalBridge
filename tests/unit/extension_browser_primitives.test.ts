import test from "node:test";
import assert from "node:assert/strict";
import * as browserPrimitives from "../../apps/extension/src/browser-primitives.js";
import {
  buildAccessibilitySnapshot,
  createElementRefStore,
  createFillFunctionDeclaration,
  createKeyEvents,
  clipFromBoxModel,
  isHighRiskClickTarget,
  isSensitiveFillTarget,
  normalizePdfOptions,
} from "../../apps/extension/src/browser-primitives.js";
import { redactSnapshot } from "../../packages/shared/src/redaction.ts";

test("accessibility snapshot creates stable refs without requiring CSS selectors", () => {
  const refs = createElementRefStore();
  const snapshot = buildAccessibilitySnapshot(
    [
      { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
      { nodeId: "2", role: { value: "button" }, name: { value: "Submit order" }, backendDOMNodeId: 42 },
    ],
    refs,
    { url: "http://127.0.0.1:8000/form", title: "Checkout" },
  );

  assert.equal(snapshot.nodes[0].ref, "@e1");
  assert.equal(snapshot.nodes[0].role, "button");
  assert.deepEqual(refs.get("@e1"), { backendDOMNodeId: 42, role: "button", name: "Submit order" });
  assert.equal(JSON.stringify(snapshot).includes("Submit order"), true);

  const redacted = redactSnapshot(snapshot);
  assert.equal(JSON.stringify(redacted).includes("Submit order"), false);
});

test("fill declaration supports contenteditable and native value setters", () => {
  const declaration = createFillFunctionDeclaration("hello");

  assert.equal(declaration.includes("isContentEditable"), true);
  assert.equal(declaration.includes("execCommand"), true);
  assert.equal(declaration.includes("HTMLInputElement.prototype"), true);
  assert.equal(declaration.includes("InputEvent"), true);
  assert.equal(declaration.includes("hello"), true);
});

test("fill value accepts text from command args and keeps value compatibility", () => {
  assert.equal(typeof browserPrimitives.resolveFillValue, "function");
  assert.equal(browserPrimitives.resolveFillValue({ text: "hello" }), "hello");
  assert.equal(browserPrimitives.resolveFillValue({ value: "legacy" }), "legacy");
  assert.equal(browserPrimitives.resolveFillValue({ text: "", value: "fallback" }), "");
});

test("fill target classification catches private fields from trusted DOM metadata", () => {
  assert.equal(isSensitiveFillTarget({ type: "password", name: "account-password" }), true);
  assert.equal(isSensitiveFillTarget({ autocomplete: "cc-number", id: "card-number" }), true);
  assert.equal(isSensitiveFillTarget({ ariaLabel: "Search", placeholder: "Search docs" }), false);
});

test("click target classification catches submit and destructive controls from trusted DOM metadata", () => {
  assert.equal(isHighRiskClickTarget({ type: "submit", tagName: "button", text: "Continue" }), true);
  assert.equal(isHighRiskClickTarget({ role: "button", text: "Delete workspace" }), true);
  assert.equal(isHighRiskClickTarget({ role: "link", text: "Open settings" }), false);
});

test("key parser supports platform Mod shortcuts, Enter, arrows, and repeats", () => {
  const events = createKeyEvents("Mod+A Enter ArrowLeft", "mac", 2);

  assert.equal(events.length, 16);
  assert.deepEqual(
    events.filter((event) => event.key === "Meta").map((event) => event.type),
    ["keyDown", "keyUp", "keyDown", "keyUp"],
  );
  assert.equal(events.some((event) => event.key === "Enter" && "text" in event && event.text === "\r"), true);
  assert.equal(events.some((event) => event.key === "ArrowLeft" && event.code === "ArrowLeft"), true);
});

test("key parser maps Mod+A to the browser selectAll editing command", () => {
  const events = createKeyEvents("Mod+A", "mac");

  assert.equal(
    events.some((event) => "commands" in event && Array.isArray(event.commands) && event.commands.includes("selectAll")),
    true,
  );
});

test("element screenshot clipping derives a positive CDP clip from DOM box model", () => {
  const clip = clipFromBoxModel({ model: { border: [10, 20, 30, 20, 30, 45, 10, 45] } });

  assert.deepEqual(clip, { x: 10, y: 20, width: 20, height: 25, scale: 1 });
});

test("PDF options accept compatible paper, scale, landscape, and background names", () => {
  assert.deepEqual(normalizePdfOptions({
    paper_format: "a4",
    landscape: true,
    scale: 1.5,
    print_background: false,
    file_name: "report.pdf",
  }), {
    printBackground: false,
    landscape: true,
    scale: 1.5,
    paperWidth: 8.27,
    paperHeight: 11.69,
    preferCSSPageSize: true,
    requestedFileName: "report.pdf",
  });
  assert.throws(() => normalizePdfOptions({ scale: 2.5 }), /scale must be in \[0.1, 2.0\]/);
});
