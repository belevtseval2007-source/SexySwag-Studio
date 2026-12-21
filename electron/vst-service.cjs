// Менеджер дочернего Node-процесса с VST3-хостом.
const { fork, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

let child = null;
let nextId = 1;
const pending = new Map();

// В упакованном приложении worker лежит в app.asar.unpacked: обычный node.exe
// не умеет читать asar. В режиме разработки используем файл рядом с сервисом.
function resolveWorkerPath() {
  const unpacked = process.resourcesPath
    ? path.join(process.resourcesPath, "app.asar.unpacked", "electron", "vst-worker.cjs")
    : "";
  if (unpacked && fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, "vst-worker.cjs");
}

const WORKER_PATH = resolveWorkerPath();
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Electron не может загрузить nvst3-host: нативный модуль собран под обычный
 * Node. Ищем настоящий node.exe, а не process.execPath (это electron.exe).
 */
function resolveNodeExecutable() {
  const bundledNode =
    process.platform === "win32" && process.resourcesPath
      ? path.join(process.resourcesPath, "node", "node.exe")
      : "";
  const candidates = [
    process.env.MULTITOOL_NODE_EXE,
    bundledNode,
    process.env.npm_node_execpath,
    process.env.NODE_EXE,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "nodejs", "node-v22.14.0-win-x64", "node.exe")
      : "",
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "nodejs", "node.exe") : "",
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Пробуем следующий путь.
    }
  }

  try {
    const command = process.platform === "win32" ? "where.exe" : "which";
    const output = execFileSync(command, ["node"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch {
    // Node не найден в PATH.
  }

  return null;
}

function rejectPending(error, worker = null) {
  for (const [id, entry] of pending) {
    if (worker && entry.worker !== worker) continue;
    clearTimeout(entry.timer);
    entry.reject(error);
    pending.delete(id);
  }
}

function killChild(reason) {
  const current = child;
  child = null;
  rejectPending(new Error(reason), current);
  if (!current) return;
  try {
    current.kill();
  } catch {
    // Процесс уже завершён.
  }
}

function ensureChild() {
  if (child && child.connected) return child;

  const nodeExecutable = resolveNodeExecutable();
  if (!nodeExecutable) {
    throw new Error(
      "Не найден Node.js для VST3-хоста. Установите Node.js 22 и добавьте его в PATH."
    );
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const current = fork(WORKER_PATH, [], {
    execPath: nodeExecutable,
    env,
    serialization: "advanced",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child = current;

  current.stdout?.on("data", (data) => {
    const text = String(data).trim();
    if (text) console.log(`[vst] ${text}`);
  });
  current.stderr?.on("data", (data) => {
    const text = String(data).trim();
    if (text) console.error(`[vst] ${text}`);
  });

  current.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.result);
    else entry.reject(new Error(message.error || "Ошибка VST3-хоста"));
  });

  current.on("error", (error) => {
    if (child === current) child = null;
    rejectPending(new Error(`VST3-хост не запустился: ${error.message || error}`), current);
  });

  current.on("exit", (code, signal) => {
    const reason = signal ? `signal ${signal}` : `code ${code}`;
    if (child === current) child = null;
    rejectPending(new Error(`VST3-хост завершился (${reason}). Проверьте плагин.`), current);
  });

  return current;
}

function request(action, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = ensureChild();
    } catch (error) {
      reject(error);
      return;
    }

    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`VST3-хост не ответил за ${Math.round(timeoutMs / 1000)} с`));
      // Зависший плагин может держать нативный вызов — перезапускаем worker.
      killChild("VST3-хост остановлен по таймауту");
    }, timeoutMs);

    pending.set(id, { resolve, reject, timer, worker });

    try {
      worker.send({ id, action, payload }, (error) => {
        if (!error) return;
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error(`Не удалось отправить запрос VST3-хосту: ${error.message || error}`));
      });
    } catch (error) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      reject(new Error(`Не удалось отправить запрос VST3-хосту: ${error.message || error}`));
    }
  });
}

function defaultVst3Roots() {
  const roots = [];

  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const common = process.env.CommonProgramFiles || path.join(programFiles, "Common Files");
    roots.push(
      path.join(common, "VST3"),
      path.join(programFiles, "VST3"),
      path.join(programFilesX86, "Common Files", "VST3")
    );
    if (process.env.LOCALAPPDATA) {
      roots.push(path.join(process.env.LOCALAPPDATA, "Programs", "Common", "VST3"));
    }
  } else if (process.platform === "darwin") {
    roots.push("/Library/Audio/Plug-Ins/VST3");
    if (process.env.HOME)
      roots.push(path.join(process.env.HOME, "Library", "Audio", "Plug-Ins", "VST3"));
  } else {
    roots.push("/usr/lib/vst3", "/usr/local/lib/vst3");
    if (process.env.HOME) roots.push(path.join(process.env.HOME, ".vst3"));
  }

  return roots;
}

function collectModules(roots) {
  const modules = [];
  const errors = [];
  const seenDirs = new Set();
  const seenModules = new Set();

  const walk = (dir, depth) => {
    if (depth > 6) return;
    let key;
    try {
      key = fs.realpathSync(dir).toLowerCase();
    } catch {
      key = path.resolve(dir).toLowerCase();
    }
    if (seenDirs.has(key)) return;
    seenDirs.add(key);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      errors.push({ path: dir, message: error.message || String(error) });
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.name.toLowerCase().endsWith(".vst3")) {
        const moduleKey = full.toLowerCase();
        if (!seenModules.has(moduleKey)) {
          seenModules.add(moduleKey);
          modules.push(full);
        }
        continue;
      }
      if (entry.isDirectory()) walk(full, depth + 1);
    }
  };

  for (const root of roots) {
    if (!root) continue;
    if (!fs.existsSync(root)) continue;
    if (root.toLowerCase().endsWith(".vst3")) {
      const moduleKey = root.toLowerCase();
      if (!seenModules.has(moduleKey)) {
        seenModules.add(moduleKey);
        modules.push(root);
      }
      continue;
    }
    walk(root, 0);
  }

  return { modules, errors };
}

async function scan(extraDirs = []) {
  const userDirs = (Array.isArray(extraDirs) ? extraDirs : []).filter(
    (dir) => typeof dir === "string" && dir.trim()
  );
  const roots = [...defaultVst3Roots(), ...userDirs];
  const { modules, errors } = collectModules(roots);
  const plugins = [];
  const seen = new Set();

  for (const modulePath of modules) {
    try {
      // Каждый модуль инспектируется отдельно: битый плагин убьёт worker,
      // но не сорвёт скан остальных.
      const infos = await request("inspect", { path: modulePath }, 60 * 1000);
      for (const info of Array.isArray(infos) ? infos : []) {
        const key = `${String(info.path).toLowerCase()}|${String(info.classId).toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        plugins.push(info);
      }
    } catch (error) {
      errors.push({ path: modulePath, message: error.message || String(error) });
    }
  }

  plugins.sort((a, b) => {
    const byName = a.name.localeCompare(b.name, "ru");
    return byName !== 0 ? byName : a.vendor.localeCompare(b.vendor, "ru");
  });

  return { ok: true, plugins, errors };
}

function readParameters(payload) {
  return request("parameters", payload, 2 * 60 * 1000);
}

function readState(payload) {
  return request("state", payload, 2 * 60 * 1000);
}

function describe(payload) {
  return request("describe", payload, 2 * 60 * 1000);
}

function readPrograms(payload) {
  return request("programs", payload, 2 * 60 * 1000);
}

function processAudio(payload) {
  return request("process", payload, 15 * 60 * 1000);
}

function processInstrument(payload) {
  return request("instrument", payload, 15 * 60 * 1000);
}

// --- Realtime-стриминг: постоянные сессии плагинов ---

function openStream(payload) {
  return request("stream-open", payload, 2 * 60 * 1000);
}

function processStream(payload) {
  // Блок должен обработаться за миллисекунды; длинный таймаут — только
  // страховка от навсегда зависшего нативного вызова плагина.
  return request("stream-process", payload, 30 * 1000);
}

function configureStream(payload) {
  return request("stream-configure", payload, 30 * 1000);
}

function closeStream(payload) {
  return request("stream-close", payload, 10 * 1000);
}

function dispose() {
  if (!child) return;
  const current = child;
  child = null;
  rejectPending(new Error("VST3-хост остановлен"));
  try {
    current.kill();
  } catch {
    // Процесс уже завершён.
  }
}

module.exports = {
  scan,
  describe,
  readPrograms,
  readParameters,
  readState,
  processAudio,
  processInstrument,
  openStream,
  processStream,
  configureStream,
  closeStream,
  dispose,
  resolveNodeExecutable,
};
