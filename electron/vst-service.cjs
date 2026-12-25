// Менеджер дочерних Node-процессов с VST3/VST2-хостами.
// VST3 работает в общем 64-битном worker, а каждый экземпляр VST2 получает
// отдельный процесс (и 32-битный Node для x86-DLL) — так глобальные данные DLL
// не смешиваются между плагинами, а падение одного плагина не роняет остальные.
const { fork, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const workers = new Set();
const streamWorkers = new Map();
let baseWorker = null;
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
 * С bundled-папкой библиотеки плагинов проекта. В режиме разработки она лежит
 * в папке проекта, в упакованном приложении — рядом с node/ и node32/
 * в resourcesPath (копируется через extraResources).
 */
function resolveBundledVstDir() {
  const bundled =
    process.platform === "win32" && process.resourcesPath
      ? path.join(process.resourcesPath, "vst")
      : "";
  if (bundled && fs.existsSync(bundled) && fs.statSync(bundled).isDirectory()) return bundled;
  const dev = path.join(__dirname, "..", "vst");
  if (fs.existsSync(dev) && fs.statSync(dev).isDirectory()) return dev;
  return null;
}

/**
 * Читает манифест библиотеки (vst/manifest.json) и возвращает Map:
 * относительный путь к плагину (в нижнем регистре) → запись манифеста.
 * Манифест необязателен: если его нет или он битый, плагины просто
 * не получают категорию Voice/Instrumental.
 */
function loadBundledManifest(root) {
  const entries = new Map();
  if (!root) return entries;
  try {
    const manifestPath = path.join(root, "manifest.json");
    if (!fs.existsSync(manifestPath)) return entries;
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const plugins = Array.isArray(raw && raw.plugins) ? raw.plugins : [];
    for (const plugin of plugins) {
      if (!plugin || typeof plugin.path !== "string" || !plugin.path.trim()) continue;
      const key = plugin.path.trim().toLowerCase();
      entries.set(key, {
        category:
          plugin.category === "voice" || plugin.category === "instrumental"
            ? plugin.category
            : undefined,
        source: typeof plugin.source === "string" ? plugin.source : "",
        license: typeof plugin.license === "string" ? plugin.license : "",
      });
    }
  } catch {
    // Битой манифест не должен ломать скан.
  }
  return entries;
}

function isFile(filePath) {
  if (!filePath) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Electron не может загрузить nvst3-host/koffi: нативные модули собраны под
 * обычный Node. Ищем настоящий node.exe, а не process.execPath (это electron.exe).
 */
function resolveNodeExecutable() {
  const bundledNode =
    process.platform === "win32" && process.resourcesPath
      ? path.join(process.resourcesPath, "node", "node.exe")
      : "";
  const localPrepared =
    process.platform === "win32" ? path.join(__dirname, "..", "build", "node", "node.exe") : "";
  const candidates = [
    process.env.MULTITOOL_NODE_EXE,
    bundledNode,
    localPrepared,
    process.env.npm_node_execpath,
    process.env.NODE_EXE,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "nodejs", "node-v22.14.0-win-x64", "node.exe")
      : "",
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "nodejs", "node.exe") : "",
  ];

  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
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

/** 32-битный Node.js для x86 VST2-DLL (подготавливается npm run prepare:node). */
function resolveNodeExecutable32() {
  if (process.platform !== "win32") return null;
  const bundledNode = process.resourcesPath
    ? path.join(process.resourcesPath, "node32", "node.exe")
    : "";
  const localPrepared = path.join(__dirname, "..", "build", "node32", "node.exe");
  const candidates = [
    process.env.MULTITOOL_NODE_EXE_32,
    bundledNode,
    localPrepared,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "nodejs", "node-v22.14.0-win-x86", "node.exe")
      : "",
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** Определяет архитектуру PE-файла без его загрузки. */
function detectPeArchitecture(filePath) {
  if (process.platform !== "win32") return "unknown";
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (stat.size < 64) return "unknown";
    const buffer = Buffer.alloc(Math.min(4096, stat.size));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const view = buffer.subarray(0, read);
    if (read < 64 || view.toString("ascii", 0, 2) !== "MZ") return "unknown";
    const peOffset = view.readUInt32LE(0x3c);
    if (!Number.isFinite(peOffset) || peOffset < 0 || peOffset + 6 > read) return "unknown";
    if (view.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") return "unknown";
    const machine = view.readUInt16LE(peOffset + 4);
    if (machine === 0x8664) return "x64";
    if (machine === 0x14c) return "x86";
    if (machine === 0xaa64) return "arm64";
    return `0x${machine.toString(16)}`;
  } catch {
    return "unknown";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Игнорируем.
      }
    }
  }
}

function payloadPluginPath(payload) {
  if (!payload || typeof payload !== "object") return "";
  const pluginPath = typeof payload.pluginPath === "string" ? payload.pluginPath : payload.path;
  return typeof pluginPath === "string" ? pluginPath.trim() : "";
}

function needs32BitVst2(payload) {
  if (process.platform !== "win32" || !payload || payload.format !== "vst2") return false;
  const pluginPath = payloadPluginPath(payload);
  if (!pluginPath) return false;
  return detectPeArchitecture(pluginPath) === "x86";
}

function terminateWorker(handle, reason) {
  if (!handle || handle.dead) return;
  handle.dead = true;
  workers.delete(handle);
  if (baseWorker === handle) baseWorker = null;
  for (const [key, entry] of streamWorkers) {
    if (entry.handle === handle) streamWorkers.delete(key);
  }
  for (const [id, entry] of pending) {
    if (entry.worker !== handle) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(new Error(reason));
  }
  try {
    handle.child.kill();
  } catch {
    // Процесс уже завершён.
  }
}

function spawnWorker(kind) {
  const is32 = kind === "ia32";
  const nodeExecutable = is32 ? resolveNodeExecutable32() : resolveNodeExecutable();
  if (!nodeExecutable) {
    throw new Error(
      is32
        ? "Не найден 32-битный Node.js для VST2-хостов. Выполните npm run prepare:node (или установите 32-битную сборку Node.js 22)."
        : "Не найден Node.js для VST-хоста. Установите Node.js 22 и добавьте его в PATH."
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

  const handle = {
    child: current,
    kind,
    dead: false,
    streamKeys: new Set(),
  };
  workers.add(handle);

  const prefix = is32 ? "[vst2-32]" : "[vst]";
  current.stdout?.on("data", (data) => {
    const text = String(data).trim();
    if (text) console.log(`${prefix} ${text}`);
  });
  current.stderr?.on("data", (data) => {
    const text = String(data).trim();
    if (text) console.error(`${prefix} ${text}`);
  });

  current.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    const entry = pending.get(message.id);
    if (!entry || entry.worker !== handle) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.result);
    else entry.reject(new Error(message.error || "Ошибка VST-хоста"));
  });

  current.on("error", (error) => {
    if (handle.dead) return;
    terminateWorker(handle, `VST-хост не запустился: ${error.message || error}`);
  });

  current.on("exit", (code, signal) => {
    if (handle.dead) return;
    // Крах 32-битного VST2-хоста обычно происходит внутри самого плагина
    // (например, при EFF_OPEN), а не в коде хоста. Такое падение
    // (native access violation, code 3221225477 = 0xC0000005) нельзя
    // обработать try/catch — сообщаем об этом явно, чтобы отличать его от
    // обычной ошибки загрузки/конфигурации.
    const isAccessViolation = !signal && (code === 3221225477 || code === 0xc0000005);
    if (is32 && isAccessViolation) {
      terminateWorker(
        handle,
        `32-битный VST2-плагин аварийно остановился внутри себя (native access violation, code ${code}). Скорее всего, проблема в 32-битной сборке плагина, а не в хосте. Приложение продолжит работу без плагина.`
      );
      return;
    }
    const reason = signal ? `signal ${signal}` : `code ${code}`;
    terminateWorker(handle, `VST-хост завершился (${reason}). Проверьте плагин.`);
  });

  return handle;
}

function ensureBaseWorker() {
  if (baseWorker && !baseWorker.dead && baseWorker.child.connected) return baseWorker;
  if (baseWorker) terminateWorker(baseWorker, "VST-хост перезапущен");
  baseWorker = spawnWorker("x64");
  return baseWorker;
}

function sendToWorker(handle, action, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!handle || handle.dead || !handle.child.connected) {
      reject(new Error("VST-хост не запущен"));
      return;
    }

    const id = nextId++;
    const timer = setTimeout(() => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      reject(new Error(`VST-хост не ответил за ${Math.round(timeoutMs / 1000)} с`));
      // Зависший плагин может держать нативный вызов — перезапускаем только его worker.
      terminateWorker(handle, "VST-хост остановлен по таймауту");
    }, timeoutMs);

    pending.set(id, { resolve, reject, timer, worker: handle });

    const fail = (error) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      reject(error);
    };

    try {
      handle.child.send({ id, action, payload }, (error) => {
        if (error) {
          fail(new Error(`Не удалось отправить запрос VST-хосту: ${error.message || error}`));
        }
      });
    } catch (error) {
      fail(new Error(`Не удалось отправить запрос VST-хосту: ${error.message || error}`));
    }
  });
}

function requestShared(action, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let handle;
    try {
      handle = ensureBaseWorker();
    } catch (error) {
      reject(error);
      return;
    }
    sendToWorker(handle, action, payload, timeoutMs).then(resolve, reject);
  });
}

function requestVst2Isolated(action, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let handle;
    try {
      handle = spawnWorker(needs32BitVst2(payload) ? "ia32" : "x64");
    } catch (error) {
      reject(error);
      return;
    }
    sendToWorker(handle, action, payload, timeoutMs).then(
      (result) => {
        terminateWorker(handle, "VST2-хост остановлен");
        resolve(result);
      },
      (error) => {
        terminateWorker(handle, "VST2-хост остановлен");
        reject(error);
      }
    );
  });
}

function request(action, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (payload && payload.format === "vst2") {
    return requestVst2Isolated(action, payload, timeoutMs);
  }
  return requestShared(action, payload, timeoutMs);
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

function defaultVst2Roots() {
  const roots = [];

  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const common = process.env.CommonProgramFiles || path.join(programFiles, "Common Files");
    roots.push(
      path.join(common, "VST2"),
      path.join(common, "Steinberg", "VST2"),
      path.join(common, "VSTPlugins"),
      path.join(programFiles, "VstPlugins"),
      path.join(programFiles, "Steinberg", "VstPlugins"),
      path.join(programFiles, "Steinberg", "VSTPlugins")
    );
    if (process.env.LOCALAPPDATA) {
      roots.push(path.join(process.env.LOCALAPPDATA, "Programs", "Common", "VST2"));
    }
  } else if (process.platform === "darwin") {
    roots.push("/Library/Audio/Plug-Ins/VST");
    if (process.env.HOME)
      roots.push(path.join(process.env.HOME, "Library", "Audio", "Plug-Ins", "VST"));
  } else {
    roots.push("/usr/lib/vst", "/usr/lib64/vst", "/usr/local/lib/vst");
    if (process.env.HOME) roots.push(path.join(process.env.HOME, ".vst"));
  }

  return roots;
}

function isVst2File(name, isDirectory) {
  const lower = name.toLowerCase();
  if (process.platform === "win32") return lower.endsWith(".dll");
  if (process.platform === "darwin") return lower.endsWith(".vst");
  return lower.endsWith(".so") || (lower.endsWith(".vst") && !isDirectory);
}

function collectModules(rootSpecs) {
  const modules = [];
  const errors = [];
  const seenDirs = new Set();
  const seenModules = new Set();

  const addModule = (modulePath, format) => {
    const key = `${format}|${path.resolve(modulePath).toLowerCase()}`;
    if (seenModules.has(key)) return;
    seenModules.add(key);
    modules.push({ path: modulePath, format });
  };

  const walk = (dir, depth, formats) => {
    if (depth > 8) return;
    let key;
    try {
      key = fs.realpathSync(dir).toLowerCase();
    } catch {
      key = path.resolve(dir).toLowerCase();
    }
    key = `${key}|${[...formats].sort().join(",")}`;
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
      const lower = entry.name.toLowerCase();
      if (formats.has("vst3") && lower.endsWith(".vst3")) {
        addModule(full, "vst3");
        continue;
      }
      if (formats.has("vst2") && isVst2File(entry.name, entry.isDirectory())) {
        addModule(full, "vst2");
        continue;
      }
      if (entry.isDirectory()) walk(full, depth + 1, formats);
    }
  };

  for (const spec of rootSpecs) {
    const root = spec.path;
    if (!root || !fs.existsSync(root)) continue;
    const lower = root.toLowerCase();
    if (spec.formats.has("vst3") && lower.endsWith(".vst3")) {
      addModule(root, "vst3");
      continue;
    }
    if (spec.formats.has("vst2")) {
      const stat = fs.statSync(root);
      if (isVst2File(root, stat.isDirectory())) {
        addModule(root, "vst2");
        continue;
      }
    }
    if (fs.statSync(root).isDirectory()) walk(root, 0, spec.formats);
  }

  return { modules, errors };
}

async function scan(extraDirs = []) {
  const userDirs = (Array.isArray(extraDirs) ? extraDirs : []).filter(
    (dir) => typeof dir === "string" && dir.trim()
  );
  const bundledRoot = resolveBundledVstDir();
  const manifest = loadBundledManifest(bundledRoot);
  const rootSpecs = [
    // Сначала библиотека проекта — плагины из неё идут в списке сверху.
    ...(bundledRoot ? [{ path: bundledRoot, formats: new Set(["vst3", "vst2"]) }] : []),
    ...defaultVst3Roots().map((root) => ({ path: root, formats: new Set(["vst3"]) })),
    ...defaultVst2Roots().map((root) => ({ path: root, formats: new Set(["vst2"]) })),
    ...userDirs.map((root) => ({ path: root, formats: new Set(["vst3", "vst2"]) })),
  ];
  const { modules, errors } = collectModules(rootSpecs);
  const plugins = [];
  const seen = new Set();

  for (const module of modules) {
    try {
      // Каждый модуль инспектируется отдельно: битый плагин не сорвёт скан остальных.
      const infos = await request(
        "inspect",
        { path: module.path, format: module.format },
        60 * 1000
      );
      const relPath = bundledRoot
        ? path.relative(bundledRoot, module.path).replace(/\\/g, "/").toLowerCase()
        : "";
      const manifestEntry = relPath ? manifest.get(relPath) : null;
      for (const info of Array.isArray(infos) ? infos : []) {
        const formatted = { ...info, format: info.format || module.format };
        if (manifestEntry?.category) {
          formatted.pluginCategory = manifestEntry.category;
          formatted.bundled = true;
        }
        if (
          formatted.format === "vst2" &&
          process.platform === "win32" &&
          !resolveNodeExecutable32() &&
          detectPeArchitecture(module.path) === "x86"
        ) {
          errors.push({
            path: module.path,
            message:
              "Для 32-битного VST2-плагина не найден 32-битный Node.js. Выполните npm run prepare:node.",
          });
          continue;
        }
        const key = `${formatted.format}|${String(formatted.path).toLowerCase()}|${String(formatted.classId).toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        plugins.push(formatted);
      }
    } catch (error) {
      errors.push({ path: module.path, message: error.message || String(error) });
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

function streamKey(format, streamId) {
  return `${format || "vst3"}|${Number(streamId)}`;
}

function openStream(payload) {
  if (!payload || payload.format !== "vst2") {
    return requestShared("stream-open", payload, 2 * 60 * 1000);
  }
  return new Promise((resolve, reject) => {
    let handle;
    try {
      handle = spawnWorker(needs32BitVst2(payload) ? "ia32" : "x64");
    } catch (error) {
      reject(error);
      return;
    }
    sendToWorker(handle, "stream-open", payload, 2 * 60 * 1000).then(
      (result) => {
        if (result && result.ok && typeof result.streamId === "number") {
          // Каждый VST2-поток живёт в собственном процессе, где нумерация
          // streamId начинается с 1. Наружу отдаём уникальный сквозной ID.
          const streamId = nextId++;
          const normalized = { ...result, streamId };
          const key = streamKey("vst2", streamId);
          streamWorkers.set(key, { handle, internalStreamId: result.streamId });
          handle.streamKeys.add(key);
          resolve(normalized);
        } else {
          terminateWorker(handle, "VST2-поток не открыт");
          resolve(result);
        }
      },
      (error) => {
        terminateWorker(handle, "Ошибка открытия VST2-потока");
        reject(error);
      }
    );
  });
}

function vst2StreamEntry(payload) {
  const key = streamKey("vst2", payload && payload.streamId);
  const entry = streamWorkers.get(key);
  if (!entry) return null;
  return { key, ...entry };
}

function processStream(payload) {
  if (!payload || payload.format !== "vst2") {
    return requestShared("stream-process", payload, 30 * 1000);
  }
  const entry = vst2StreamEntry(payload);
  if (!entry || entry.handle.dead) {
    return Promise.reject(new Error("VST-поток не открыт (возможно, хост был перезапущен)"));
  }
  const request = { ...payload, streamId: entry.internalStreamId };
  return new Promise((resolve, reject) => {
    sendToWorker(entry.handle, "stream-process", request, 30 * 1000).then(
      (result) => {
        if (!result || result.ok !== true) {
          terminateWorker(entry.handle, "VST2-поток остановлен из-за ошибки");
        }
        resolve(result);
      },
      (error) => {
        terminateWorker(entry.handle, "VST2-поток остановлен из-за ошибки");
        reject(error);
      }
    );
  });
}

function configureStream(payload) {
  if (!payload || payload.format !== "vst2") {
    return requestShared("stream-configure", payload, 30 * 1000);
  }
  const entry = vst2StreamEntry(payload);
  if (!entry || entry.handle.dead) {
    return Promise.reject(new Error("VST-поток не открыт"));
  }
  return sendToWorker(
    entry.handle,
    "stream-configure",
    { ...payload, streamId: entry.internalStreamId },
    30 * 1000
  );
}

function closeStream(payload) {
  if (!payload || payload.format !== "vst2") {
    return requestShared("stream-close", payload, 10 * 1000);
  }
  const entry = vst2StreamEntry(payload);
  if (!entry || entry.handle.dead) return Promise.resolve({ ok: true });
  streamWorkers.delete(entry.key);
  return new Promise((resolve, reject) => {
    sendToWorker(
      entry.handle,
      "stream-close",
      { ...payload, streamId: entry.internalStreamId },
      10 * 1000
    ).then(
      (result) => {
        terminateWorker(entry.handle, "VST2-поток закрыт");
        resolve(result);
      },
      (error) => {
        terminateWorker(entry.handle, "VST2-поток закрыт");
        reject(error);
      }
    );
  });
}

function dispose() {
  for (const handle of [...workers]) {
    terminateWorker(handle, "VST-хост остановлен");
  }
  streamWorkers.clear();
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
  resolveNodeExecutable32,
  defaultVst3Roots,
  defaultVst2Roots,
  collectModules,
  detectPeArchitecture,
};
