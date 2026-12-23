// Готовит встроенные Node.js 22 (x64 и x86) для VST-хостов в упакованном
// приложении, а также 32-битный нативный модуль koffi для x86 VST2-плагинов.
// Node скачивается с nodejs.org, koffi — из реестра npm; оба архива проверяются
// по SHA256/SHA512 и распаковываются только необходимые файлы.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, unzipSync } from "fflate";

const NODE_VERSION = "22.14.0";
const BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_TARGETS = [
  {
    label: "x64",
    archiveName: `node-v${NODE_VERSION}-win-x64.zip`,
    prefix: `node-v${NODE_VERSION}-win-x64/`,
    targetDir: path.join(projectRoot, "build", "node"),
    expectedArch: "x64",
  },
  {
    label: "x86",
    archiveName: `node-v${NODE_VERSION}-win-x86.zip`,
    prefix: `node-v${NODE_VERSION}-win-x86/`,
    targetDir: path.join(projectRoot, "build", "node32"),
    expectedArch: "ia32",
  },
];
const KOFFI_IA32 = {
  version: "3.5.1",
  url: "https://registry.npmjs.org/@koromix/koffi-win32-ia32/-/koffi-win32-ia32-3.5.1.tgz",
  integrity:
    "sha512-/MrHkUUE5bhQeW1tSfBeOnF7BGYZ8v77nfLNDXEEhbjm92ZKBdBdKmA0t94IY/ULPh2c9SJzNCSSIm1C4jK5BA==",
  targetDir: path.join(projectRoot, "node_modules", "@koromix", "koffi-win32-ia32"),
};

function log(message) {
  console.log(`[prepare-node] ${message}`);
}

function nodeFiles(target) {
  return {
    nodeExe: path.join(target.targetDir, "node.exe"),
    licenseFile: path.join(target.targetDir, "LICENSE"),
  };
}

function isNodePrepared(target) {
  const { nodeExe, licenseFile } = nodeFiles(target);
  if (!existsSync(nodeExe) || !existsSync(licenseFile)) return false;
  try {
    const version = execFileSync(nodeExe, ["-v"], { encoding: "utf8" }).trim();
    const arch = execFileSync(nodeExe, ["-p", "process.arch"], { encoding: "utf8" }).trim();
    return version === `v${NODE_VERSION}` && arch === target.expectedArch;
  } catch {
    return false;
  }
}

function isKoffiPrepared() {
  try {
    const packageJson = JSON.parse(
      readFileSync(path.join(KOFFI_IA32.targetDir, "package.json"), "utf8")
    );
    return (
      packageJson.version === KOFFI_IA32.version &&
      existsSync(path.join(KOFFI_IA32.targetDir, "win32_ia32", "koffi.node"))
    );
  } catch {
    return false;
  }
}

async function fetchChecked(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Не удалось скачать ${url}: HTTP ${response.status}`);
  }
  return response;
}

function readTarString(tar, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && tar[end] !== 0) end++;
  return Buffer.from(tar.subarray(offset, end)).toString("utf8");
}

function extractTarGz(archive) {
  const tar = gunzipSync(archive);
  const entries = {};
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) {
      if (block[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;
    const name = readTarString(tar, offset, 100);
    const prefix = readTarString(tar, offset + 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeText = readTarString(tar, offset + 124, 12).trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const type = tar[offset + 156];
    if (!Number.isFinite(size) || size < 0) throw new Error("Некорректный заголовок tar");
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("Обрезанный архив tar");
    if (fullName && type !== "5") {
      entries[fullName] = tar.slice(dataStart, dataEnd);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function verifySha256(archive, archiveName, sumsText) {
  const sumsLine = sumsText.split(/\r?\n/).find((line) => line.trim().endsWith(` ${archiveName}`));
  if (!sumsLine) throw new Error(`В SHASUMS256.txt не найден хэш архива ${archiveName}`);
  const expectedHash = sumsLine.trim().split(/\s+/)[0].toLowerCase();
  const actualHash = createHash("sha256").update(archive).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`SHA256 не совпал для ${archiveName}: ${actualHash} != ${expectedHash}`);
  }
}

async function prepareNodeTargets() {
  const missing = NODE_TARGETS.filter((target) => !isNodePrepared(target));
  if (missing.length === 0) {
    for (const target of NODE_TARGETS) {
      log(`Node.js v${NODE_VERSION} ${target.label} уже подготовлен: ${nodeFiles(target).nodeExe}`);
    }
    return;
  }

  const sumsResponse = await fetchChecked(`${BASE_URL}/SHASUMS256.txt`);
  const sumsText = await sumsResponse.text();

  for (const target of NODE_TARGETS) {
    if (isNodePrepared(target)) {
      log(`Node.js v${NODE_VERSION} ${target.label} уже подготовлен: ${nodeFiles(target).nodeExe}`);
      continue;
    }
    log(`Скачиваю ${target.archiveName}…`);
    const archiveResponse = await fetchChecked(`${BASE_URL}/${target.archiveName}`);
    const archive = new Uint8Array(await archiveResponse.arrayBuffer());
    verifySha256(archive, target.archiveName, sumsText);
    log(`SHA256 проверен: ${target.archiveName}`);

    const archiveEntries = unzipSync(archive);
    const nodeEntry = archiveEntries[`${target.prefix}node.exe`];
    const licenseEntry = archiveEntries[`${target.prefix}LICENSE`];
    if (!nodeEntry || !licenseEntry) {
      throw new Error(`В архиве ${target.archiveName} нет node.exe или LICENSE`);
    }

    mkdirSync(target.targetDir, { recursive: true });
    const { nodeExe, licenseFile } = nodeFiles(target);
    writeFileSync(nodeExe, nodeEntry);
    writeFileSync(licenseFile, licenseEntry);
    if (!isNodePrepared(target)) {
      throw new Error(
        `Скачанный node.exe (${target.label}) не запускается или имеет неверную версию`
      );
    }
    log(`Готово: ${nodeExe} (v${NODE_VERSION}, ${target.expectedArch})`);
  }
}

async function prepareKoffiIa32() {
  if (isKoffiPrepared()) {
    log(`koffi win32-ia32 ${KOFFI_IA32.version} уже подготовлен: ${KOFFI_IA32.targetDir}`);
    return;
  }

  log(`Скачиваю @koromix/koffi-win32-ia32@${KOFFI_IA32.version}…`);
  const response = await fetchChecked(KOFFI_IA32.url);
  const archive = new Uint8Array(await response.arrayBuffer());
  const actualIntegrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  if (actualIntegrity !== KOFFI_IA32.integrity) {
    throw new Error(
      `SHA512 не совпал для @koromix/koffi-win32-ia32: ${actualIntegrity} != ${KOFFI_IA32.integrity}`
    );
  }
  log("SHA512 проверен");

  const archiveEntries = extractTarGz(archive);
  const prefix = "package/";
  mkdirSync(KOFFI_IA32.targetDir, { recursive: true });
  for (const [name, data] of Object.entries(archiveEntries)) {
    if (!name.startsWith(prefix) || name.endsWith("/")) continue;
    const relative = name.slice(prefix.length);
    if (!relative || relative.split(/[\\/]/).includes("..") || path.isAbsolute(relative)) continue;
    const target = path.join(KOFFI_IA32.targetDir, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  if (!isKoffiPrepared()) {
    throw new Error("В архиве koffi-win32-ia32 нет package.json или win32_ia32/koffi.node");
  }
  log(`Готово: ${KOFFI_IA32.targetDir}`);
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("Встроенный Node.js 22 предназначен только для Windows");
  }
  await prepareNodeTargets();
  await prepareKoffiIa32();
}

main().catch((error) => {
  console.error(`[prepare-node] Ошибка: ${error.message || error}`);
  process.exit(1);
});
