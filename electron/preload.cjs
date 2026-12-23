// Мост между изолированным renderer-процессом и главным процессом Electron.
// Наружу отдаём только безопасный API — прямого доступа к fs у страницы нет.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("studio", {
  /** Сохранить проект (принимает Uint8Array ZIP-архива). */
  saveProject: (bytes, suggestedName) => ipcRenderer.invoke("project:save", bytes, suggestedName),

  /** Открыть проект через системный диалог (возвращает ArrayBuffer ZIP-архива). */
  openProject: () => ipcRenderer.invoke("project:open"),

  /** Сохранить отрендеренный WAV (Uint8Array). */
  exportWav: (bytes, suggestedName) => ipcRenderer.invoke("audio:exportWav", bytes, suggestedName),

  /** Загрузить аудио-сэмпл (WAV/MP3/OGG) через системный диалог. */
  openSample: () => ipcRenderer.invoke("sample:open"),

  /** Загрузить готовый бит (WAV/MP3/OGG) через системный диалог. */
  openBeat: () => ipcRenderer.invoke("beat:open"),

  /** Экспортировать проект в MIDI-файл. */
  exportMidi: (bytes, suggestedName) => ipcRenderer.invoke("midi:export", bytes, suggestedName),

  /** Импортировать MIDI-файл. */
  importMidi: () => ipcRenderer.invoke("midi:import"),

  /** VST3/VST2-хостинг: скан, параметры, состояние, обработка и VSTi-инструменты. */
  vst: {
    scan: (extraDirs) => ipcRenderer.invoke("vst:scan", extraDirs),
    chooseDirectory: () => ipcRenderer.invoke("vst:chooseDirectory"),
    describe: (request) => ipcRenderer.invoke("vst:describe", request),
    programs: (request) => ipcRenderer.invoke("vst:programs", request),
    parameters: (request) => ipcRenderer.invoke("vst:parameters", request),
    state: (request) => ipcRenderer.invoke("vst:state", request),
    process: (request) => ipcRenderer.invoke("vst:process", request),
    instrument: (request) => ipcRenderer.invoke("vst:instrument", request),
    streamOpen: (request) => ipcRenderer.invoke("vst:streamOpen", request),
    streamProcess: (request) => ipcRenderer.invoke("vst:streamProcess", request),
    streamConfigure: (request) => ipcRenderer.invoke("vst:streamConfigure", request),
    streamClose: (request) => ipcRenderer.invoke("vst:streamClose", request),
  },

  /** Команды из системного меню приложения. */
  onMenu: (callback) => {
    ipcRenderer.on("menu", (_event, command) => callback(command));
  },
});
