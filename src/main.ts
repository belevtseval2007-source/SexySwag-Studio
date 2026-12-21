// Точка входа renderer-процесса: собирает интерфейс, вешает горячие клавиши и файловые операции.
import "./styles.css";
import { AudioEngine, getProjectAudioContext } from "./audio/engine";
import { ensureVstStreamWorklet } from "./audio/vst-stream";
import { renderProjectToWav } from "./audio/wav";
import { bridge, type MenuCommand } from "./bridge";
import { emptyProject, store } from "./state";
import { parseProject } from "./schemas";
import { unpackProjectFromZip } from "./zip";
import { loadSample } from "./audio/sampler";
import { createArranger } from "./ui/arranger";
import { createInspector } from "./ui/inspector";
import { createMixer } from "./ui/mixer";
import { createPianoRoll } from "./ui/pianoroll";
import { createTopbar } from "./ui/topbar";
import { createVstPanel } from "./ui/vst-panel";
import { createSettingsPanel } from "./ui/settings-panel";
import { subscribeSettings } from "./settings";
import { history } from "./history";
import { exportProjectToMidi, importMidiToProject } from "./audio/midi";
import { collectVstSlots } from "./audio/vst";
import Split from "split.js";

// Очистка старых сэмплов из localStorage (теперь они в ZIP)
for (let i = 0; i < localStorage.length; i++) {
  const key = localStorage.key(i);
  if (key?.startsWith("sexyswag:sample:")) {
    localStorage.removeItem(key);
    i--;
  }
}

const engine = new AudioEngine(() => store.project);
subscribeSettings((settings) => engine.setVstBufferBlocks(settings.vstBufferBlocks));

const toast = document.createElement("div");
toast.className = "toast";

const busy = document.createElement("div");
busy.className = "busy";
busy.textContent = "Рендер аудио…";

const vstPanel = createVstPanel();
const settingsPanel = createSettingsPanel();

const topbar = createTopbar(engine, {
  onNew: () => newProject(),
  onOpen: () => void openProject(),
  onSave: () => void saveProject(false),
  onExport: () => void exportWav(),
  onExportMidi: () => void exportMidi(),
  onImportMidi: () => void importMidi(),
});

const arranger = createArranger(engine);
const pianoRoll = createPianoRoll(engine);
const inspector = createInspector(engine, { onOpenVst: () => vstPanel.open() });
const mixer = createMixer(engine, {
  onOpenMasterVst: () => vstPanel.open("master"),
  onOpenGroupVst: (groupId) => vstPanel.open({ groupId }),
});

const app = document.getElementById("app");
if (!app) throw new Error("Не найден корень интерфейса #app");
pianoRoll.mount(inspector.element);

// --- Управление окнами ---
let splitInstance: Split.Instance | null = null;
const panelVisibility = { arranger: true, pianoroll: true, mixer: true };

const workspace = document.createElement("div");
workspace.id = "workspace";

arranger.element.id = "panel-arranger";
pianoRoll.element.id = "panel-pianoroll";
mixer.element.id = "panel-mixer";

workspace.append(arranger.element, pianoRoll.element, mixer.element);
app.append(topbar.element, workspace);

const viewControls = document.createElement("div");
viewControls.className = "field";
viewControls.style.marginLeft = "12px";
viewControls.innerHTML = "<span>Окна:</span>";

const btnPR = document.createElement("button");
btnPR.textContent = "Piano Roll";
btnPR.title = "Показать/Скрыть Piano Roll (Ctrl+2)";
btnPR.addEventListener("click", () => togglePanel("pianoroll"));

const btnMixer = document.createElement("button");
btnMixer.textContent = "Микшер";
btnMixer.title = "Показать/Скрыть Микшер (Ctrl+3)";
btnMixer.addEventListener("click", () => togglePanel("mixer"));

const btnVst = document.createElement("button");
btnVst.textContent = "VST3";
btnVst.title = "VST3-плагины выбранной дорожки: live-стриминг и экспорт WAV";
btnVst.addEventListener("click", () => vstPanel.open());

const btnSettings = document.createElement("button");
btnSettings.textContent = "Настройки";
btnSettings.title = "Настройки приложения (буфер VST)";
btnSettings.addEventListener("click", () => settingsPanel.open());

viewControls.append(btnPR, btnMixer, btnVst, btnSettings);
topbar.element.appendChild(viewControls);

// --- Кнопки Undo / Redo ---
const historyControls = document.createElement("div");
historyControls.className = "field";
historyControls.style.marginLeft = "12px";

const btnUndo = document.createElement("button");
btnUndo.textContent = "↶ Undo";
btnUndo.title = "Отменить (Ctrl+Z)";
btnUndo.addEventListener("click", () => store.undo());

const btnRedo = document.createElement("button");
btnRedo.textContent = "↷ Redo";
btnRedo.title = "Повторить (Ctrl+Y)";
btnRedo.addEventListener("click", () => store.redo());

historyControls.append(btnUndo, btnRedo);
topbar.element.appendChild(historyControls);

function updateLayout() {
  if (splitInstance) {
    splitInstance.destroy();
    splitInstance = null;
  }

  const active = [];
  if (panelVisibility.arranger) active.push("#panel-arranger");
  if (panelVisibility.pianoroll) active.push("#panel-pianoroll");
  if (panelVisibility.mixer) active.push("#panel-mixer");

  (document.getElementById("panel-arranger") as HTMLElement).style.display =
    panelVisibility.arranger ? "flex" : "none";
  (document.getElementById("panel-pianoroll") as HTMLElement).style.display =
    panelVisibility.pianoroll ? "flex" : "none";
  (document.getElementById("panel-mixer") as HTMLElement).style.display = panelVisibility.mixer
    ? "flex"
    : "none";

  if (active.length > 1) {
    splitInstance = Split(active, {
      direction: "vertical",
      sizes: active.map((_, i) => (i === 0 ? 50 : 50 / (active.length - 1))),
      minSize: active.map((s) => (s === "#panel-arranger" ? 200 : 0)),
      gutterSize: 8,
      cursor: "row-resize",
      onDrag: () => window.dispatchEvent(new Event("resize")),
    });
  } else if (active.length === 1) {
    const el = document.querySelector(active[0]) as HTMLElement;
    el.style.height = "100%";
    el.style.flex = "1";
  }
}

function togglePanel(id: "pianoroll" | "mixer" | "arranger") {
  if (id === "arranger") return;
  panelVisibility[id] = !panelVisibility[id];
  updateLayout();
}

function addWindowControls(element: HTMLElement, id: "pianoroll" | "mixer", canClose: boolean) {
  const head = element.querySelector(".panel-head");
  if (!head) return;

  const controls = document.createElement("div");
  controls.className = "window-controls";

  const minBtn = document.createElement("button");
  minBtn.className = "mini";
  minBtn.innerHTML = "−";
  minBtn.title = "Свернуть";
  minBtn.onclick = () => {
    if (!splitInstance) return;
    const active = [];
    if (panelVisibility.arranger) active.push("#panel-arranger");
    if (panelVisibility.pianoroll) active.push("#panel-pianoroll");
    if (panelVisibility.mixer) active.push("#panel-mixer");
    const idx = active.indexOf(`#panel-${id}`);
    if (idx !== -1) splitInstance.collapse(idx);
  };
  controls.appendChild(minBtn);

  if (canClose) {
    const closeBtn = document.createElement("button");
    closeBtn.className = "mini";
    closeBtn.innerHTML = "✕";
    closeBtn.title = "Закрыть";
    closeBtn.onclick = () => togglePanel(id);
    controls.appendChild(closeBtn);
  }
  head.appendChild(controls);
}

addWindowControls(pianoRoll.element, "pianoroll", true);
addWindowControls(mixer.element, "mixer", true);

window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey) {
    if (e.code === "Digit2") {
      e.preventDefault();
      togglePanel("pianoroll");
    }
    if (e.code === "Digit3") {
      e.preventDefault();
      togglePanel("mixer");
    }
  }
});

updateLayout();
document.body.append(toast, busy);

// Синхронизация realtime VST-потоков: при изменении параметров/пресетов —
// быстро (живое обновление), при прочих структурных изменениях — с дебаунсом.
let vstSyncTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleVstSync(delayMs: number): void {
  if (vstSyncTimer) clearTimeout(vstSyncTimer);
  vstSyncTimer = setTimeout(() => {
    vstSyncTimer = null;
    void engine.syncVstStreams();
  }, delayMs);
}

store.subscribe(() => {
  render();
  topbar.syncFromStore();
  scheduleVstSync(200);
});

store.onVstChange = () => scheduleVstSync(30);

function render(): void {
  arranger.render();
  pianoRoll.render();
  inspector.render();
  mixer.render();
}

render();

engine.onStep = (step) => {
  arranger.setStep(step);
  pianoRoll.setStep(step);
  topbar.setPosition(step < 0 ? -1 : Math.floor(step / 4), engine.playing);
};

// --- Файловые операции ---

function newProject(): void {
  if (!window.confirm("Начать новый проект? Текущий будет потерян, если он не сохранён.")) return;
  engine.stop();
  store.replaceProject(emptyProject());
  void engine.disposeVstStreams();
  history.clear();
  notify("Создан новый проект");
}

async function openProject(): Promise<void> {
  const api = bridge();
  if (!api) {
    notify("Открытие проектов доступно только в Electron");
    return;
  }
  const result = await api.openProject();
  if (result.canceled) return;
  if (result.error) {
    notify(`Не удалось открыть файл: ${result.error}`);
    return;
  }
  if (!result.data) {
    notify("Файл пуст или повреждён");
    return;
  }
  applyProjectArchive(result.data, result.filePath ?? "");
}

function applyProjectArchive(buffer: ArrayBuffer, source: string): void {
  // 1. Распаковываем ZIP в JSON
  const rawJson = unpackProjectFromZip(buffer);
  if (!rawJson) {
    notify("Файл повреждён или не является ZIP-архивом");
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    notify(`Ошибка чтения JSON: ${String(error)}`);
    return;
  }

  // 2. Миграция и валидация (Zod)
  const result = parseProject(parsed);
  if (!result.success) {
    notify(`Ошибка формата проекта: ${result.error}`);
    return;
  }

  const project = result.data;
  engine.stop();
  store.replaceProject(project);
  void engine.disposeVstStreams();
  engine.setMasterVolume(project.master);

  // 3. Загрузка сэмплов из Base64
  if (project.samples) {
    const ctx = getProjectAudioContext();
    for (const [id, b64] of Object.entries(project.samples)) {
      void loadSample(ctx, id, b64 as string);
    }
  }

  history.clear();
  notify(source ? `Загружен проект из ${source}` : "Проект загружен");
}

async function saveProject(forceDialog: boolean): Promise<void> {
  const bytes = store.toArchive(); // Возвращает Uint8Array (ZIP)
  const fileName = `${slug(store.project.name)}.swagzip`;
  const api = bridge();

  if (!api) {
    downloadBlob(new Blob([new Uint8Array(bytes)], { type: "application/zip" }), fileName);
    notify("Файл сохранён через загрузку браузера");
    return;
  }

  const result = await api.saveProject(
    bytes,
    forceDialog ? `${slug(store.project.name)}-copy.swagzip` : fileName
  );
  if (result.saved) notify(`Сохранено: ${result.filePath ?? fileName}`);
}

async function exportWav(): Promise<void> {
  const activePattern =
    store.project.patterns.find((pattern) => pattern.id === store.project.activePatternId) ??
    store.project.patterns[0];
  const vstSlots = activePattern
    ? collectVstSlots([activePattern], store.project.masterVst, store.project.groups)
    : [];
  if (vstSlots.length > 0) {
    const names = vstSlots
      .map((slot) => `${slot.name}${slot.vendor ? ` (${slot.vendor})` : ""}\n${slot.path}`)
      .join("\n\n");
    const confirmed = window.confirm(
      `Проект использует VST3-плагины:\n\n${names}\n\n` +
        "VST3 — это нативный код, который получает доступ к вашему компьютеру. " +
        "Загружайте только доверенные плагины.\n\nПродолжить экспорт?"
    );
    if (!confirmed) return;
  }

  busy.classList.add("show");
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  try {
    const bytes = await renderProjectToWav(store.project, 4);
    const fileName = `${slug(store.project.name)}.wav`;
    const api = bridge();
    if (!api) {
      downloadBlob(new Blob([new Uint8Array(bytes)], { type: "audio/wav" }), fileName);
      notify("WAV сохранён через загрузку браузера");
      return;
    }
    const result = await api.exportWav(bytes, fileName);
    if (result.saved) notify(`Экспортировано: ${result.filePath ?? fileName}`);
  } catch (error) {
    notify(`Ошибка экспорта: ${String(error)}`);
  } finally {
    busy.classList.remove("show");
  }
}

async function exportMidi(): Promise<void> {
  const bytes = exportProjectToMidi(store.project);
  const fileName = `${slug(store.project.name)}.mid`;
  const api = bridge();
  if (!api) {
    downloadBlob(new Blob([new Uint8Array(bytes)], { type: "audio/midi" }), fileName);
    notify("MIDI сохранён через загрузку браузера");
    return;
  }
  const result = await api.exportMidi(bytes, fileName);
  if (result.saved) notify(`MIDI экспортирован: ${result.filePath ?? fileName}`);
}

async function importMidi(): Promise<void> {
  const api = bridge();
  if (!api) {
    notify("Импорт MIDI доступен только в Electron");
    return;
  }
  const res = await api.importMidi();
  if (res.canceled) return;
  if (res.error || !res.data) {
    notify(`Ошибка импорта MIDI: ${res.error || "нет данных"}`);
    return;
  }

  const result = importMidiToProject(res.data);
  if (!result) {
    notify("Не удалось распарсить MIDI файл");
    return;
  }

  store.addTracksFromMidi(result.tracks);
  if (result.bpm) store.setBpm(result.bpm);
  notify(`Импортировано дорожек: ${result.tracks.length}`);
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function notify(message: string): void {
  toast.textContent = message;
  toast.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 5000);
}

function slug(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "_");
  return cleaned || "untitled";
}

// --- Горячие клавиши ---

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  const typing =
    !!target &&
    (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA");
  if (typing) return;

  const meta = event.ctrlKey || event.metaKey;

  if (event.code === "Space") {
    event.preventDefault();
    engine.toggle();
    topbar.setPosition(-1, false);
    return;
  }

  if (!meta) return;

  if (event.code === "KeyZ") {
    event.preventDefault();
    if (event.shiftKey) store.redo();
    else store.undo();
    return;
  }
  if (event.code === "KeyY") {
    event.preventDefault();
    store.redo();
    return;
  }

  switch (event.code) {
    case "KeyS":
      event.preventDefault();
      void saveProject(event.shiftKey);
      break;
    case "KeyO":
      event.preventDefault();
      void openProject();
      break;
    case "KeyN":
      event.preventDefault();
      newProject();
      break;
    case "KeyE":
      event.preventDefault();
      void exportWav();
      break;
    case "KeyM":
      event.preventDefault();
      void exportMidi();
      break;
    case "KeyI":
      event.preventDefault();
      void importMidi();
      break;
    default:
      break;
  }
});

// --- Самопроверка для смоук-теста ---

if (new URLSearchParams(window.location.search).has("selftest")) {
  window.__selftest = async () => {
    const bytes = await renderProjectToWav(store.project, 1);
    const view = new DataView(bytes.buffer);
    const json = JSON.stringify(store.project);

    const parsedResult = parseProject(JSON.parse(json));
    const parsed = parsedResult.success ? parsedResult.data : null;

    const tracks = parsed ? (parsed.patterns[0]?.tracks.length ?? 0) : 0;
    const notes = parsed
      ? (parsed.patterns[0]?.tracks.reduce(
          (s, t) => s + (t.kind === "instrument" || t.kind === "sampler" ? t.notes.length : 0),
          0
        ) ?? 0)
      : 0;
    const steps = parsed
      ? (parsed.patterns[0]?.tracks.reduce(
          (s, t) => s + (t.kind === "drum" ? t.steps.filter(Boolean).length : 0),
          0
        ) ?? 0)
      : 0;
    let worklet = false;
    try {
      const ctx = new AudioContext();
      await ensureVstStreamWorklet(ctx);
      const node = new AudioWorkletNode(ctx, "vst-stream-processor", {
        processorOptions: { mode: "effect", blockSize: 512, latencyBlocks: 3 },
      });
      worklet = !!node;
      node.disconnect();
      await ctx.close();
    } catch (error) {
      console.warn("[selftest] AudioWorklet недоступен:", error);
    }

    return {
      header: String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0),
      size: bytes.length,
      sampleRate: view.getUint32(24, true),
      seconds: (bytes.length - 44) / (view.getUint32(28, true) || 1),
      roundTrip: { ok: parsed ? tracks === store.tracks.length : false, tracks, notes, steps },
      worklet,
    };
  };
}

// --- Меню Electron ---

bridge()?.onMenu((command: MenuCommand) => {
  switch (command) {
    case "new":
      newProject();
      break;
    case "open":
      void openProject();
      break;
    case "save":
      void saveProject(false);
      break;
    case "saveAs":
      void saveProject(true);
      break;
    case "export":
      void exportWav();
      break;
    case "exportMidi":
      void exportMidi();
      break;
    case "importMidi":
      void importMidi();
      break;
    case "togglePlay":
      engine.toggle();
      break;
    default:
      break;
  }
});
