// Главный процесс Electron: создаёт окно, меню и отвечает за работу с файлами.
// Renderer-процесс не имеет прямого доступа к диску — только через IPC из preload.cjs.
const { app, BrowserWindow, Menu, dialog, ipcMain, session } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const vstService = require("./vst-service.cjs");

// В режиме разработки URL dev-сервера Vite передаётся аргументом командной строки.
const devFlag = process.argv.find((arg) => arg.startsWith("--renderer-url="));
const DEV_URL = devFlag ? devFlag.split("=").slice(1).join("=") : null;
// --smoke-test: проверить, что интерфейс собрался, напечатать отчёт и закрыться.
const SMOKE_TEST = process.argv.includes("--smoke-test");

const PROJECT_FILTER = { name: "Проект Sexyswag Studio (*.swagzip)", extensions: ["swagzip"] };
const WAV_FILTER = { name: "Аудио WAV (*.wav)", extensions: ["wav"] };
const AUDIO_FILTER = {
  name: "Аудио файлы (*.wav, *.mp3, *.ogg)",
  extensions: ["wav", "mp3", "ogg"],
};
const MIDI_FILTER = { name: "MIDI (*.mid, *.midi)", extensions: ["mid", "midi"] };

/** @type {BrowserWindow | null} */
let mainWindow = null;

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: "#0f1116",
    show: false,
    title: "Sexyswag Studio",
    icon: process.platform === "win32" ? path.join(__dirname, "icon.ico") : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow && mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  const logs = mainWindow.webContents;
  logs.on("console-message", (_event, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer] ${message} (${sourceId}:${line})`);
  });
  logs.on("did-fail-load", (_event, code, description, url) => {
    console.error(`[renderer] не удалось загрузить ${url}: ${code} ${description}`);
  });
  logs.on("render-process-gone", (_event, details) => {
    console.error(`[renderer] процесс страницы завершился: ${details.reason}`);
  });

  if (SMOKE_TEST) {
    logs.once("did-finish-load", async () => {
      try {
        const report = await logs.executeJavaScript(`(async () => {
          const count = (selector) => document.querySelectorAll(selector).length;
          const raf = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

          let audio = 'none';
          try { audio = new AudioContext().state; } catch (e) { audio = 'error: ' + e.message; }

          const before = {
            rows: count('.row'),
            cells: count('.cell'),
            cellsOn: count('.cell.on'),
            strips: count('.strip'),
            bridge: !!window.studio,
            audioState: audio,
          };

          const synthRow = [...document.querySelectorAll('.row')].find((row) => row.textContent.includes('синт'));
          synthRow && synthRow.querySelector('.rowhead').click();
          await raf();

          const roll = {
            pianoKeys: count('.pr-key'),
            lanes: count('.lane'),
            notes: count('.note'),
            knobs: count('.knob'),
          };

          let wav = null;
          if (typeof window.__selftest === 'function') wav = await window.__selftest();

          return JSON.stringify({ before, roll, wav }, null, 1);
        })()`);
        console.log("[smoke] " + report);
        process.exitCode = 0;
      } catch (error) {
        console.error("[smoke] провален: " + error);
        process.exitCode = 1;
      }
      app.quit();
    });
  }

  if (DEV_URL) {
    mainWindow.loadURL(
      SMOKE_TEST ? `${DEV_URL}${DEV_URL.includes("?") ? "&" : "?"}selftest=1` : DEV_URL
    );
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"), {
      query: SMOKE_TEST ? { selftest: "1" } : undefined,
    });
  }
}

function buildMenu() {
  const template = [
    {
      label: "Файл",
      submenu: [
        { label: "Новый проект", accelerator: "CmdOrCtrl+N", click: () => send("menu", "new") },
        { type: "separator" },
        { label: "Открыть…", accelerator: "CmdOrCtrl+O", click: () => send("menu", "open") },
        { label: "Сохранить", accelerator: "CmdOrCtrl+S", click: () => send("menu", "save") },
        {
          label: "Сохранить как…",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => send("menu", "saveAs"),
        },
        { type: "separator" },
        {
          label: "Экспорт в WAV…",
          accelerator: "CmdOrCtrl+E",
          click: () => send("menu", "export"),
        },
        { type: "separator" },
        { label: "Экспорт в MIDI…", click: () => send("menu", "exportMidi") },
        { label: "Импорт из MIDI…", click: () => send("menu", "importMidi") },
        { type: "separator" },
        {
          label: "Добавить готовый бит…",
          accelerator: "CmdOrCtrl+B",
          click: () => send("menu", "addBeat"),
        },
        { type: "separator" },
        { role: "quit", label: "Выход" },
      ],
    },
    {
      label: "Проект",
      submenu: [
        { label: "Старт / стоп", accelerator: "Space", click: () => send("menu", "togglePlay") },
        { role: "reload", label: "Перезагрузить" },
        { role: "toggleDevTools", label: "Инструменты разработчика" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- IPC: сохранение и загрузка проекта ---

// Папка проектов по умолчанию: папка текущего проекта «bro thats rap» на рабочем столе,
// если её нет — стандартная папка «Документы».
function defaultProjectsDir() {
  const dir = path.join(app.getPath("desktop"), "bro thats rap");
  return fs.existsSync(dir) ? dir : app.getPath("documents");
}

ipcMain.handle("project:save", async (_event, bytes, suggestedName) => {
  const options = {
    title: "Сохранить проект",
    defaultPath: path.join(defaultProjectsDir(), suggestedName || "untitled.swagzip"),
    filters: [PROJECT_FILTER],
  };
  const { canceled, filePath } = await dialog.showSaveDialog(options);
  if (canceled || !filePath) return { saved: false };

  // bytes приходит как Uint8Array из renderer-процесса
  fs.writeFileSync(filePath, Buffer.from(bytes));
  return { saved: true, filePath };
});

ipcMain.handle("project:open", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Открыть проект",
    filters: [PROJECT_FILTER],
    properties: ["openFile"],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };

  try {
    const buffer = fs.readFileSync(filePaths[0]);
    // Возвращаем как ArrayBuffer, чтобы renderer мог распаковать ZIP
    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength
    );
    return { canceled: false, filePath: filePaths[0], data: arrayBuffer };
  } catch (error) {
    return { canceled: false, error: String(error) };
  }
});

// Экспорт готового аудио
ipcMain.handle("audio:exportWav", async (_event, bytes, suggestedName) => {
  const options = {
    title: "Экспорт в WAV",
    defaultPath: path.join(app.getPath("music"), suggestedName || "track.wav"),
    filters: [WAV_FILTER],
  };
  const { canceled, filePath } = await dialog.showSaveDialog(options);
  if (canceled || !filePath) return { saved: false };
  fs.writeFileSync(filePath, Buffer.from(bytes));
  return { saved: true, filePath };
});

// Загрузка аудио-сэмплов
ipcMain.handle("sample:open", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Выберите сэмпл",
    filters: [AUDIO_FILTER],
    properties: ["openFile"],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };

  try {
    const data = fs.readFileSync(filePaths[0]);
    return {
      canceled: false,
      data: data.toString("base64"),
      name: path.basename(filePaths[0]),
    };
  } catch (error) {
    return { canceled: false, error: String(error) };
  }
});

// Загрузка готового бита (аудиофайла, который играет с начала проекта)
ipcMain.handle("beat:open", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Выберите готовый бит",
    filters: [AUDIO_FILTER],
    properties: ["openFile"],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };

  try {
    const data = fs.readFileSync(filePaths[0]);
    return {
      canceled: false,
      data: data.toString("base64"),
      name: path.basename(filePaths[0]),
    };
  } catch (error) {
    return { canceled: false, error: String(error) };
  }
});

// Экспорт и Импорт MIDI
ipcMain.handle("midi:export", async (_event, bytes, suggestedName) => {
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: "Экспорт в MIDI",
    defaultPath: path.join(app.getPath("documents"), suggestedName || "track.mid"),
    filters: [MIDI_FILTER],
  });
  if (canceled || !filePath) return { saved: false };

  fs.writeFileSync(filePath, Buffer.from(bytes));
  return { saved: true, filePath };
});

ipcMain.handle("midi:import", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Импорт MIDI",
    filters: [MIDI_FILTER],
    properties: ["openFile"],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };

  try {
    const data = fs.readFileSync(filePaths[0]);
    const arrayBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return { canceled: false, data: arrayBuffer };
  } catch (error) {
    return { canceled: false, error: String(error) };
  }
});

// --- VST3/VST2: скан, параметры и офлайн-обработка ---

ipcMain.handle("vst:scan", async (_event, extraDirs) => {
  try {
    return await vstService.scan(Array.isArray(extraDirs) ? extraDirs : []);
  } catch (error) {
    return { ok: false, plugins: [], errors: [], error: String(error) };
  }
});

ipcMain.handle("vst:chooseDirectory", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "Папка с VST-плагинами (VST3/VST2)",
    properties: ["openDirectory"],
  });
  if (canceled || filePaths.length === 0) return { canceled: true };
  return { canceled: false, path: filePaths[0] };
});

ipcMain.handle("vst:parameters", async (_event, request) => {
  try {
    return await vstService.readParameters(request || {});
  } catch (error) {
    return { ok: false, parameters: [], error: String(error) };
  }
});

ipcMain.handle("vst:describe", async (_event, request) => {
  try {
    return await vstService.describe(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:programs", async (_event, request) => {
  try {
    return await vstService.readPrograms(request || {});
  } catch (error) {
    return { ok: false, programs: [], hasPrograms: false, error: String(error) };
  }
});

ipcMain.handle("vst:instrument", async (_event, request) => {
  try {
    return await vstService.processInstrument(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:state", async (_event, request) => {
  try {
    return await vstService.readState(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:process", async (_event, request) => {
  try {
    return await vstService.processAudio(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

// --- Realtime-стриминг: постоянные сессии и аудиоблоки ---

ipcMain.handle("vst:streamOpen", async (_event, request) => {
  try {
    return await vstService.openStream(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:streamProcess", async (_event, request) => {
  try {
    return await vstService.processStream(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:streamConfigure", async (_event, request) => {
  try {
    return await vstService.configureStream(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

ipcMain.handle("vst:streamClose", async (_event, request) => {
  try {
    return await vstService.closeStream(request || {});
  } catch (error) {
    return { ok: false, error: String(error) };
  }
});

app.whenReady().then(() => {
  // Разрешаем приложению доступ к микрофону для записи голоса.
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === "media");
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return permission === "media";
  });
  buildMenu();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
  vstService.dispose();
});
