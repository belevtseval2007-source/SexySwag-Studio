// Собирает NSIS-установщик во временный каталог и копирует готовый setup.exe
// в SexyGr/, чтобы повторные сборки не зависели от файлов прошлой сборки.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stagingDir = path.join(os.tmpdir(), `sexyswag-setup-${process.pid}-${Date.now()}`);
const targetDir = path.join(projectRoot, "SexyGr");
const targetFile = path.join(targetDir, "setup.exe");
const cli = path.join(projectRoot, "node_modules", "electron-builder", "out", "cli", "cli.js");

const result = spawnSync(
  process.execPath,
  [cli, "--win", "nsis", "--x64", `-c.directories.output=${stagingDir}`],
  {
    cwd: projectRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY || "false",
    },
  }
);
if (result.error) throw result.error;
if (result.status !== 0) {
  console.error(`[build-installer] electron-builder завершился с кодом ${result.status}`);
  process.exit(result.status ?? 1);
}

const builtFile = path.join(stagingDir, "setup.exe");
if (!existsSync(builtFile)) {
  console.error(`[build-installer] Не найден собранный установщик: ${builtFile}`);
  process.exit(1);
}

mkdirSync(targetDir, { recursive: true });
copyFileSync(builtFile, targetFile);
console.log(`[build-installer] Установщик готов: ${targetFile}`);

try {
  rmSync(stagingDir, { recursive: true, force: true });
} catch {
  // Временный каталог может быть занят другим процессом — не критично.
}
