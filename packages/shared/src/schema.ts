import type { LocalBridgeAction } from "./types.ts";

export type SchemaResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; code: "INVALID_ARGS"; error: string };

const MAX_STRING = 16_384;
const MAX_EVALUATE_EXPRESSION = 64 * 1024;
const MAX_FILES = 16;
const MAX_FILE_PATH = 4_096;

type Field =
  | { type: "string"; required?: boolean; max?: number; pattern?: RegExp }
  | { type: "number"; required?: boolean; min?: number; max?: number }
  | { type: "boolean"; required?: boolean }
  | { type: "stringArray"; required?: boolean; maxItems?: number; maxItemLength?: number }
  | { type: "object"; required?: boolean }
  | { type: "any"; required?: boolean };

type Shape = Record<string, Field>;

const SHAPES: Partial<Record<LocalBridgeAction, Shape>> = {
  navigate: {
    url: { type: "string", required: true, max: 4_096 },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    newTab: { type: "boolean" },
    groupTitle: { type: "string", max: 64 },
  },
  find_tab: {
    url: { type: "string", max: 4_096 },
    origin: { type: "string", max: 4_096 },
    title: { type: "string", max: 256 },
    active: { type: "boolean" },
  },
  list_tabs: {
    origin: { type: "string", max: 4_096 },
  },
  list_links: {
    tabId: { type: "number" },
    origin: { type: "string", max: 4_096 },
  },
  close_tab: {
    tabId: { type: "number" },
  },
  close_session: {},
  snapshot: {
    tabId: { type: "number" },
    origin: { type: "string", max: 4_096 },
  },
  click: {
    selector: { type: "string", required: true, max: 4_096 },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    dryRun: { type: "boolean" },
    submit: { type: "boolean" },
    destructive: { type: "boolean" },
  },
  fill: {
    selector: { type: "string", required: true, max: 4_096 },
    text: { type: "string", max: MAX_STRING },
    value: { type: "string", max: MAX_STRING },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    dryRun: { type: "boolean" },
    privateField: { type: "boolean" },
    type: { type: "string", max: 64 },
    name: { type: "string", max: 256 },
  },
  mouse_click: {
    selector: { type: "string", max: 4_096 },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    x: { type: "number" },
    y: { type: "number" },
  },
  key_type: {
    text: { type: "string", required: true, max: MAX_STRING },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
  },
  send_keys: {
    keys: { type: "any", required: true },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    repeat: { type: "number", min: 1, max: 100 },
  },
  evaluate: {
    expression: { type: "string", max: MAX_EVALUATE_EXPRESSION },
    code: { type: "string", max: MAX_EVALUATE_EXPRESSION },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
  },
  screenshot: {
    selector: { type: "string", max: 4_096 },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    fullPage: { type: "boolean" },
    format: { type: "string", max: 8 },
    quality: { type: "number", min: 0, max: 100 },
    saveToFile: { type: "boolean" },
    file_name: { type: "string", max: 128 },
    fileName: { type: "string", max: 128 },
  },
  save_as_pdf: {
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    paper_format: { type: "string", max: 16 },
    paperFormat: { type: "string", max: 16 },
    landscape: { type: "boolean" },
    scale: { type: "number", min: 0.1, max: 2.0 },
    print_background: { type: "boolean" },
    printBackground: { type: "boolean" },
    file_name: { type: "string", max: 128 },
    fileName: { type: "string", max: 128 },
    saveToFile: { type: "boolean" },
  },
  upload: {
    selector: { type: "string", required: true, max: 4_096 },
    files: { type: "stringArray", required: true, maxItems: MAX_FILES, maxItemLength: MAX_FILE_PATH },
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    dryRun: { type: "boolean" },
  },
  "network start": {
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
  },
  "network stop": {
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
  },
  "network list": {
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    filter: { type: "string", max: 256 },
  },
  "network detail": {
    origin: { type: "string", max: 4_096 },
    tabId: { type: "number" },
    requestId: { type: "string", required: true, max: 128 },
    includeBody: { type: "boolean" },
  },
  health: {},
};

export function validateCommandEnvelope(
  action: LocalBridgeAction,
  rawArgs: Record<string, unknown> = {},
): SchemaResult {
  const shape = SHAPES[action];
  if (!shape) {
    return { ok: true, args: { ...rawArgs } };
  }
  const args: Record<string, unknown> = { ...rawArgs };
  for (const [field, rules] of Object.entries(shape)) {
    if (args[field] === undefined) {
      if (rules.required && !hasAlias(action, field, args)) {
        return { ok: false, code: "INVALID_ARGS", error: `${action}: ${field} is required` };
      }
      continue;
    }
    const validation = validateField(field, args[field], rules);
    if (!validation.ok) {
      return { ok: false, code: "INVALID_ARGS", error: `${action}: ${validation.error}` };
    }
  }
  return { ok: true, args };
}

function hasAlias(action: LocalBridgeAction, field: string, args: Record<string, unknown>): boolean {
  if (action === "evaluate" && field === "expression") {
    return args.code !== undefined;
  }
  if (action === "fill" && field === "text") {
    return args.value !== undefined;
  }
  return false;
}

function validateField(
  name: string,
  value: unknown,
  rules: Field,
): { ok: true } | { ok: false; error: string } {
  if (rules.type === "any") {
    return { ok: true };
  }
  if (rules.type === "string") {
    if (typeof value !== "string") {
      return { ok: false, error: `${name} must be a string` };
    }
    if (rules.max !== undefined && value.length > rules.max) {
      return { ok: false, error: `${name} exceeds maximum length ${rules.max}` };
    }
    return { ok: true };
  }
  if (rules.type === "number") {
    const numeric = typeof value === "string" ? Number(value) : value;
    if (typeof numeric !== "number" || !Number.isFinite(numeric)) {
      return { ok: false, error: `${name} must be a finite number` };
    }
    if (rules.min !== undefined && numeric < rules.min) {
      return { ok: false, error: `${name} must be >= ${rules.min}` };
    }
    if (rules.max !== undefined && numeric > rules.max) {
      return { ok: false, error: `${name} must be <= ${rules.max}` };
    }
    return { ok: true };
  }
  if (rules.type === "boolean") {
    if (typeof value !== "boolean") {
      return { ok: false, error: `${name} must be a boolean` };
    }
    return { ok: true };
  }
  if (rules.type === "stringArray") {
    if (!Array.isArray(value)) {
      return { ok: false, error: `${name} must be an array of strings` };
    }
    if (rules.maxItems !== undefined && value.length > rules.maxItems) {
      return { ok: false, error: `${name} exceeds maximum ${rules.maxItems} items` };
    }
    for (const item of value) {
      if (typeof item !== "string") {
        return { ok: false, error: `${name} entries must be strings` };
      }
      if (rules.maxItemLength !== undefined && item.length > rules.maxItemLength) {
        return { ok: false, error: `${name} entry exceeds maximum length ${rules.maxItemLength}` };
      }
    }
    return { ok: true };
  }
  if (rules.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, error: `${name} must be an object` };
    }
    return { ok: true };
  }
  return { ok: false, error: `${name} has unsupported type` };
}
