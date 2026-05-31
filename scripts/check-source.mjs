import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const URL_PATTERN = /\b(?:https?|wss):\/\/[^\s"'`<>)]*/gi;
const FORBIDDEN_REFERENCE = new RegExp(`\\b${String.fromCharCode(107, 105, 109, 105)}\\b`, "i");
const IGNORE_NAMES = new Set([
  ".git",
  ".qa-localbridge",
  "localbridge-captures",
  ".worktrees",
  "node_modules",
  "package-lock.json",
]);
const SCANNED_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".sh",
  ".ts",
]);

export function scanSourceText(text, options = {}) {
  const findings = [];
  if (FORBIDDEN_REFERENCE.test(text)) {
    findings.push("forbidden reference");
  }
  for (const match of text.matchAll(URL_PATTERN)) {
    if (!isAllowedLocalUrl(match[0]) && !(options.allowProjectUrls && isAllowedProjectUrl(match[0]))) {
      findings.push(`remote URL: ${match[0]}`);
    }
  }
  return findings;
}

export function scanSourceFile(path) {
  return scanSourceText(readFileSync(path, "utf8"), {
    allowProjectUrls: isPublicMetadataFile(path),
  }).map((finding) => `${path}: ${finding}`);
}

export function listSourceFiles(root = process.cwd()) {
  const files = [];
  walk(root, files);
  return files;
}

function walk(dir, files) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_NAMES.has(entry)) {
      continue;
    }
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path, files);
      continue;
    }
    if (SCANNED_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) {
      files.push(path);
    }
  }
}

function isAllowedLocalUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost";
  } catch {
    return rawUrl.startsWith("http://127.0.0.1:") || rawUrl.startsWith("ws://127.0.0.1:");
  }
}

function isAllowedProjectUrl(rawUrl) {
  try {
    const url = new URL(rawUrl.replace(/^git\+/, ""));
    return url.hostname === "github.com" && url.pathname.toLowerCase().startsWith("/jalajbhandula/localbridge");
  } catch {
    return false;
  }
}

function isPublicMetadataFile(path) {
  const normalized = path.replaceAll("\\", "/");
  return (
    normalized.endsWith("/package.json") ||
    normalized.endsWith("/README.md") ||
    normalized.endsWith("/CONTRIBUTING.md") ||
    normalized.endsWith("/CODE_OF_CONDUCT.md") ||
    normalized.includes("/docs/") ||
    normalized.includes("/.github/")
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = process.argv.slice(2);
  const scanPaths = paths.length > 0 ? paths : listSourceFiles();
  const findings = scanPaths.flatMap(scanSourceFile);
  if (findings.length > 0) {
    console.error(findings.join("\n"));
    process.exit(1);
  }
}
