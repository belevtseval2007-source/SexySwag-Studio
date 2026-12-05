// Мост между изолированным renderer-процессом и главным процессом Electron.
// Наружу наружу отдаём только безопасный API — прямого доступа к fs у страницы нет.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  /** Сохранить проект. Возвращает { saved, filePath }. */
  saveProject: (json, suggestedName) => ipcRenderer.invoke('project:save', json, suggestedName),
  /** Открыть проект через системный диалог. */
  openProject: () => ipcRenderer.invoke('project:open'),
  /** Сохранить отрендеренный WAV (Uint8Array). */
  exportWav: (bytes, suggestedName) => ipcRenderer.invoke('audio:exportWav', bytes, suggestedName),
  /** Команды из системного меню приложения. */
  onMenu: (callback) => {
    ipcRenderer.on('menu', (_event, command) => callback(command));
  },
});
