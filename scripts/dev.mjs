// Запуск режима разработки: поднимает Vite dev-сервер и открывает приложение в Electron.
// Electron получает URL dev-сервера через --renderer-url, чтобы работал HMR.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");

const DEV_HOST = "127.0.0.1";
const DEV_PORT = 5173;

let electronBinary = "";
try {
  electronBinary = require("electron");
} catch {
  console.error("Не найден пакет electron. Выполни npm install.");
  process.exit(1);
}
if (typeof electronBinary !== "string") {
  console.error("Пакет electron не вернул путь к бинарнику.");
  process.exit(1);
}

// 1. Поднимаем Vite dev-сервер
const viteBin = path.join(projectRoot, "node_modules", "vite", "bin", "vite.js");
const vite = spawn(process.execPath, [viteBin], {
  cwd: projectRoot,
  stdio: "inherit",
  windowsHide: true,
});

vite.on("error", (error) => {
  console.error("Не удалось запустить Vite:", error);
  process.exit(1);
});

function waitForServer() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const probe = () => {
      const req = http.get({ host: DEV_HOST, port: DEV_PORT, path: "/" }, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => {
        if (Date.now() > deadline) {
          reject(new Error(`Dev-сервер Vite не поднялся на ${DEV_HOST}:${DEV_PORT}`));
        } else {
          setTimeout(probe, 300);
        }
      });
      req.setTimeout(1000, () => req.destroy());
    };
    probe();
  });
}

waitForServer()
  .then(() => {
    // 2. Запускаем Electron с URL dev-сервера
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [
      path.join(projectRoot, "electron", "main.cjs"),
      `--renderer-url=http://${DEV_HOST}:${DEV_PORT}`,
    ];
    const electron = spawn(electronBinary, args, { cwd: projectRoot, stdio: "inherit", env });
    electron.on("error", (error) => {
      console.error("Не удалось запустить Electron:", error);
      vite.kill();
      process.exit(1);
    });
    electron.on("exit", (code, signal) => {
      vite.kill();
      process.exit(signal ? 1 : (code ?? 0));
    });
  })
  .catch((error) => {
    console.error(error.message);
    vite.kill();
    process.exit(1);
  });
