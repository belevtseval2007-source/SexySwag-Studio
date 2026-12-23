// Отдельный Node-процесс для VST3/VST2. Electron не может загрузить нативные
// nvst3-host и koffi (собраны под обычный Node), поэтому хосты живут в дочернем
// node.exe. Для VST2 сервис запускает отдельный worker на каждый экземпляр
// плагина (и 32-битный node.exe для x86-DLL), чтобы глобальные данные DLL не
// смешивались, а падение плагина не задевало другие.
let vst3 = null;
let vst2 = null;

const ACTIONS = {
  describe: "describe",
  programs: "readPrograms",
  parameters: "readParameters",
  state: "readState",
  process: "processAudio",
  instrument: "processInstrument",
  "stream-open": "openStream",
  "stream-process": "processStream",
  "stream-configure": "configureStream",
  "stream-close": "closeStream",
};

function getVst2() {
  if (!vst2) vst2 = require("./vst2-host.cjs");
  return vst2;
}

function getVst3() {
  if (!vst3) vst3 = require("./vst-host.cjs");
  return vst3;
}

function resolveHost(payload) {
  return payload && payload.format === "vst2" ? getVst2() : getVst3();
}

let chain = Promise.resolve();

function send(message) {
  if (!process.connected) return;
  try {
    process.send(message);
  } catch {
    // Родитель уже закрыл канал — завершаемся по событию disconnect.
  }
}

function handle(message) {
  const { id, action, payload } = message || {};
  try {
    let result;
    if (action === "inspect") {
      result =
        payload && payload.format === "vst2"
          ? getVst2().inspectPlugin(payload.path)
          : getVst3().inspectPlugin(payload && payload.path);
    } else {
      const method = ACTIONS[action];
      if (!method) throw new Error(`Неизвестное действие VST-хоста: ${String(action)}`);
      const host = resolveHost(payload);
      result = host[method](payload || {});
    }
    send({ id, ok: true, result });
  } catch (error) {
    send({ id, ok: false, error: error && error.message ? error.message : String(error) });
  }
}

process.on("message", (message) => {
  // Плагины грузятся последовательно: один экземпляр за раз.
  chain = chain
    .then(() => handle(message))
    .catch((error) => {
      send({
        id: message && message.id,
        ok: false,
        error: error && error.message ? error.message : String(error),
      });
    });
});

process.on("disconnect", () => {
  process.exit(0);
});
