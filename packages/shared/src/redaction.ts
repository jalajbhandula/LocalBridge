const REDACTED = "[redacted]";

const SENSITIVE_KEYS = [
  "authorization",
  "auth",
  "body",
  "cookie",
  "cookies",
  "description",
  "form",
  "headers",
  "html",
  "networkbody",
  "name",
  "password",
  "pdf",
  "requestheaders",
  "responsebody",
  "screenshot",
  "secret",
  "text",
  "token",
  "typedvalue",
  "value",
];

const SAFE_METADATA_KEYS = new Set([
  "action",
  "agent",
  "capability",
  "code",
  "dryRun",
  "durationMs",
  "error",
  "event",
  "method",
  "ok",
  "origin",
  "port",
  "session",
  "status",
  "timestamp",
  "url",
]);

const SENSITIVE_QUERY_KEYS = [
  "token",
  "accesstoken",
  "idtoken",
  "auth",
  "code",
  "password",
  "session",
  "key",
  "apikey",
  "secret",
];

const URL_LIKE_KEYS = new Set(["url", "origin"]);

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEYS.some((sensitive) => normalized.includes(sensitive));
}

function isSensitiveQueryKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_QUERY_KEYS.includes(normalized);
}

export function redactUrlQuery(value: string): string {
  if (typeof value !== "string" || !value) {
    return value;
  }
  try {
    const url = new URL(value);
    let mutated = false;
    for (const key of [...url.searchParams.keys()]) {
      if (isSensitiveQueryKey(key)) {
        url.searchParams.set(key, REDACTED);
        mutated = true;
      }
    }
    return mutated ? url.toString() : value;
  } catch {
    return value;
  }
}

export function redactSnapshot<T>(snapshot: T): T {
  return redactRecursive(snapshot, true) as T;
}

export function sanitizeArgsForLog<T>(args: T): T {
  return redactRecursive(args, false) as T;
}

export function sanitizeMetadataLog(entry: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (SAFE_METADATA_KEYS.has(key)) {
      sanitized[key] = URL_LIKE_KEYS.has(key) && typeof value === "string" ? redactUrlQuery(value) : value;
      continue;
    }

    if (isSensitiveKey(key)) {
      sanitized[key] = REDACTED;
    }
  }
  return sanitized;
}

function redactRecursive(value: unknown, redactText: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, redactText));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveKey(key) || (redactText && key.toLowerCase() === "title")) {
      output[key] = REDACTED;
    } else if (URL_LIKE_KEYS.has(key) && typeof child === "string") {
      output[key] = redactUrlQuery(child);
    } else {
      output[key] = redactRecursive(child, redactText);
    }
  }
  return output;
}
