// Отдельный Node-процесс для VST3. Electron не может загрузить нативный
// nvst3-host (собран под обычный Node), поэтому хост живёт в дочернем node.exe.
// Это заодно изолирует падения плагинов от главного процесса приложения.
const vst = require("./vst-host.cjs");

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
    switch (action) {
      case "inspect":
        result = vst.inspectPlugin(payload && payload.path);
        break;
      case "describe":
        result = vst.describe(payload || {});
        break;
      case "programs":
        result = vst.readPrograms(payload || {});
        break;
      case "parameters":
        result = vst.readParameters(payload || {});
        break;
      case "state":
        result = vst.readState(payload || {});
        break;
      case "process":
        result = vst.processAudio(payload || {});
        break;
      case "instrument":
        result = vst.processInstrument(payload || {});
        break;
      case "stream-open":
        result = vst.openStream(payload || {});
        break;
      case "stream-process":
        result = vst.processStream(payload || {});
        break;
      case "stream-configure":
        result = vst.configureStream(payload || {});
        break;
      case "stream-close":
        result = vst.closeStream(payload || {});
        break;
      default:
        throw new Error(`Неизвестное действие VST-хоста: ${String(action)}`);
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
