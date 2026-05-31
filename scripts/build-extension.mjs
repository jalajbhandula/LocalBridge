import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, relative, sep } from "node:path";
import { scanSourceFile } from "./check-source.mjs";

const root = process.cwd();
const sourceRoot = join(root, "apps", "extension");
const distRoot = join(root, "dist", "localbridge-extension");
const manifestPath = join(sourceRoot, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const archivePath = join(root, "dist", `localbridge-extension-${manifest.version}.zip`);

validateManifest(manifest);
await scanExtensionSource();
await rm(distRoot, { recursive: true, force: true });
await mkdir(join(root, "dist"), { recursive: true });
await cp(sourceRoot, distRoot, {
  recursive: true,
  filter: (path) => !path.endsWith(".DS_Store"),
});
await writeZip(archivePath, await listFiles(distRoot));
console.log(`Built ${relative(root, archivePath)}`);

function validateManifest(value) {
  const requiredPermissions = ["debugger", "tabs", "activeTab", "storage", "alarms", "tabGroups", "windows"];
  if (value.manifest_version !== 3) throw new Error("Extension manifest must be MV3");
  if (value.name !== "LocalBridge") throw new Error("Extension name must be LocalBridge");
  if (!value.version) throw new Error("Extension version is required");
  if (value.default_locale !== "en") throw new Error("Extension default_locale must be en");
  if (value.background?.service_worker !== "src/background.js") {
    throw new Error("Extension background service worker must be src/background.js");
  }
  for (const permission of requiredPermissions) {
    if (!value.permissions?.includes(permission)) {
      throw new Error(`Missing permission: ${permission}`);
    }
  }
  for (const size of ["16", "32", "48", "128"]) {
    if (!value.icons?.[size]) throw new Error(`Missing icon: ${size}`);
  }
}

async function scanExtensionSource() {
  const files = await listFiles(sourceRoot);
  const findings = [];
  for (const file of files) {
    if (/\.(css|html|js|json|mjs|ts)$/.test(file)) {
      findings.push(...scanSourceFile(file));
    }
  }
  if (findings.length) {
    throw new Error(findings.join("\n"));
  }
}

async function listFiles(dir) {
  const entries = await import("node:fs/promises").then((fs) => fs.readdir(dir, { withFileTypes: true }));
  const files = [];
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files.sort();
}

async function writeZip(path, files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const rel = relative(distRoot, file).split(sep).join("/");
    const name = Buffer.from(rel);
    const data = await readAll(file);
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, name, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, name);
    offset += localHeader.length + name.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  await writeFile(path, Buffer.concat([...localParts, ...centralParts, end]));
  if ((await stat(path)).size <= 0) {
    throw new Error("Extension archive was not written");
  }
}

function readAll(file) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    createReadStream(file)
      .on("data", (chunk) => chunks.push(chunk))
      .on("error", reject)
      .on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let index = 0; index < 8; index++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
