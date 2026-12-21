// Готовит встроенный Node.js 22 для VST3-хоста в упакованном приложении.
// Скачивает официальный win-x64 дистрибутив с nodejs.org, проверяет SHA256
// и распаковывает только node.exe и LICENSE в build/node.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

const NODE_VERSION = "22.14.0";
const ARCHIVE_NAME = `node-v${NODE_VERSION}-win-x64.zip`;
const BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = path.join(projectRoot, "build", "node");
const nodeExe = path.join(targetDir, "node.exe");
const licenseFile = path.join(targetDir, "LICENSE");

function log(message) {
  console.log(`[prepare-node] ${message}`);
}

function isPrepared() {
  if (!existsSync(nodeExe) || !existsSync(licenseFile)) return false;
  try {
    const version = execFileSync(nodeExe, ["-v"], { encoding: "utf8" }).trim();
    return version === `v${NODE_VERSION}`;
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

async function main() {
  if (process.platform !== "win32") {
    throw new Error("Встроенный Node.js 22 предназначен только для Windows x64");
  }
  if (isPrepared()) {
    log(`Node.js v${NODE_VERSION} уже подготовлен: ${nodeExe}`);
    return;
  }

  log(`Скачиваю ${ARCHIVE_NAME}…`);
  const [archiveResponse, sumsResponse] = await Promise.all([
    fetchChecked(`${BASE_URL}/${ARCHIVE_NAME}`),
    fetchChecked(`${BASE_URL}/SHASUMS256.txt`),
  ]);
  const archive = new Uint8Array(await archiveResponse.arrayBuffer());
  const sumsText = await sumsResponse.text();
  const sumsLine = sumsText.split(/\r?\n/).find((line) => line.trim().endsWith(` ${ARCHIVE_NAME}`));
  if (!sumsLine) throw new Error("В SHASUMS256.txt не найден хэш архива Node.js");
  const expectedHash = sumsLine.trim().split(/\s+/)[0].toLowerCase();
  const actualHash = createHash("sha256").update(archive).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`SHA256 не совпал для ${ARCHIVE_NAME}: ${actualHash} != ${expectedHash}`);
  }
  log("SHA256 проверен");

  const archiveEntries = unzipSync(archive);
  const prefix = `node-v${NODE_VERSION}-win-x64/`;
  const nodeEntry = archiveEntries[`${prefix}node.exe`];
  const licenseEntry = archiveEntries[`${prefix}LICENSE`];
  if (!nodeEntry || !licenseEntry) {
    throw new Error(`В архиве ${ARCHIVE_NAME} нет node.exe или LICENSE`);
  }

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(nodeExe, nodeEntry);
  writeFileSync(licenseFile, licenseEntry);
  if (!isPrepared()) {
    throw new Error("Скачанный node.exe не запускается или имеет неверную версию");
  }
  log(`Готово: ${nodeExe} (v${NODE_VERSION})`);
}

main().catch((error) => {
  console.error(`[prepare-node] Ошибка: ${error.message || error}`);
  process.exit(1);
});
