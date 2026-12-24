// Точка входа renderer-процесса: собирает интерфейс, вешает горячие клавиши и файловые операции.
import "./styles.css";
import { AudioEngine, getProjectAudioContext, type CountInHandle } from "./audio/engine";
import { ensureVstStreamWorklet } from "./audio/vst-stream";
import { renderProjectToWav } from "./audio/wav";
import { bridge, type MenuCommand } from "./bridge";
import { emptyProject, store } from "./state";
import { parseProject } from "./schemas";
import { unpackProjectFromZip } from "./zip";
import {
  collectProjectSampleIds,
  loadSample,
  registerSample,
  restorePersistedSamples,
} from "./audio/sampler";
import { VoiceRecorder, detectSoundOnset } from "./audio/recorder";
import { overlapsExistingClip } from "./audio/clips";
import { stepDuration } from "./audio/schedule";
import { clampTimelineStep, rewindStartStep } from "./timeline";
import { arrayBufferToBase64, beatTitleFromFileName, isBeatFileName } from "./beat";
import { makeId } from "./types";
import { createArranger } from "./ui/arranger";
import { createInspector } from "./ui/inspector";
import { createMixer } from "./ui/mixer";
import { createPianoRoll } from "./ui/pianoroll";
import { createTopbar } from "./ui/topbar";
import { createVstPanel } from "./ui/vst-panel";
import { createSettingsPanel } from "./ui/settings-panel";
import { getSettings, subscribeSettings } from "./settings";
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

/**
 * Поднимает сэмплы автосохранения из IndexedDB до отрисовки интерфейса и
 * запуска транспорта: иначе дорожки бита/аудио после перезапуска «немые».
 */
async function restoreAutosavedSamples(): Promise<{ expected: number; restored: number }> {
  const ids = collectProjectSampleIds(store.project);
  if (ids.length === 0) return { expected: 0, restored: 0 };
  try {
    const restored = await restorePersistedSamples(getProjectAudioContext(), ids);
    return { expected: ids.length, restored };
  } catch (error) {
    console.warn("[samples] не удалось восстановить сэмплы автосохранения:", error);
    return { expected: ids.length, restored: 0 };
  }
}

const sampleRestore = await restoreAutosavedSamples();

const toast = document.createElement("div");
toast.className = "toast";

const busy = document.createElement("div");
busy.className = "busy";
busy.textContent = "Рендер аудио…";

const dropHint = document.createElement("div");
dropHint.className = "drop-hint";
const dropHintBox = document.createElement("div");
dropHintBox.className = "drop-hint-box";
const dropHintTitle = document.createElement("b");
dropHintTitle.textContent = "Отпустите готовый бит";
const dropHintText = document.createElement("span");
dropHintText.textContent = "WAV, MP3 или OGG — добавится дорожка бита в проект";
dropHintBox.append(dropHintTitle, dropHintText);
dropHint.append(dropHintBox);

const vstPanel = createVstPanel();
const settingsPanel = createSettingsPanel();

const topbar = createTopbar(engine, {
  onNew: () => newProject(),
  onOpen: () => void openProject(),
  onSave: () => void saveProject(false),
  onExport: () => void exportWav(),
  onExportMidi: () => void exportMidi(),
  onImportMidi: () => void importMidi(),
  onRecord: () => toggleRecording(),
});

/** Транспорт запущен кнопкой одиночного прослушивания — повторное нажатие его останавливает. */
let auditionStarted = false;

/** Включает/выключает прослушивание только одной дорожки; при остановленном транспорте запускает его. */
function toggleAudition(trackId: string): void {
  const wasActive = store.auditionTrackId === trackId;
  store.toggleAudition(trackId);
  if (!wasActive) {
    if (!engine.playing) {
      auditionStarted = true;
      void engine.start();
    }
  } else if (auditionStarted) {
    auditionStarted = false;
    if (engine.playing) engine.stop();
  }
}

const arranger = createArranger(engine, {
  onAddBeat: () => void addBeat(),
  onOpenVst: (trackId) => {
    store.select(trackId);
    vstPanel.open();
  },
  onOpenMixer: (trackId) => {
    store.select(trackId);
    if (!panelVisibility.mixer) togglePanel("mixer");
    requestAnimationFrame(() => {
      const strip = mixer.element.querySelector<HTMLElement>(
        `.strip[data-track-id="${CSS.escape(trackId)}"]`
      );
      strip?.scrollIntoView({ block: "nearest", inline: "center" });
    });
  },
  onToggleAudition: toggleAudition,
  onSeekStepChange: (step, final) => {
    engine.setStartPositionStep(step);
    if (final && engine.playing) {
      void engine
        .seek(step)
        .then(() => {
          topbar.syncFromStore();
          topbar.setPosition(-1, engine.playing);
        })
        .catch((error) => notify(`Не удалось перемотать: ${String(error)}`));
    }
  },
});
const pianoRoll = createPianoRoll(engine);
const inspector = createInspector(engine, { onOpenVst: () => vstPanel.open() });
const mixer = createMixer(engine, {
  onOpenMasterVst: () => vstPanel.open("master"),
  onOpenGroupVst: (groupId) => vstPanel.open({ groupId }),
  onToggleAudition: toggleAudition,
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
btnVst.textContent = "VST";
btnVst.title = "VST-плагины (VST3/VST2) выбранной дорожки: live-стриминг и экспорт WAV";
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
document.body.append(toast, busy, dropHint);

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
  engine.setAudition(store.auditionTrackId);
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

if (sampleRestore.expected > sampleRestore.restored) {
  notify(
    `Не удалось восстановить звук части дорожек (${sampleRestore.restored} из ${sampleRestore.expected}) — загрузите аудиофайлы заново`
  );
}

engine.onStep = (step, patternStep) => {
  arranger.setStep(step);
  pianoRoll.setStep(step < 0 ? -1 : (patternStep ?? step));
  topbar.setPosition(step < 0 ? -1 : Math.floor(step / 4), engine.playing);
};

// --- Запись голоса с микрофона ---

let recorder: VoiceRecorder | null = null;
let recordingTrackId: string | null = null;
let recording = false;
let recordStartStep = 0;
let recordPlayheadStep = 0;
let armed = false;
let preparing = false;
let countIn = false;
let countInHandle: CountInHandle | null = null;

/** Взводит или снимает запись с взвода (кнопка / R), не запуская её. */
function setArmed(value: boolean): void {
  if (armed === value) return;
  armed = value;
  topbar.setArmed(armed);
}

engine.onStop = () => {
  auditionStarted = false;
  if (countIn) cancelCountIn();
  else if (recording) stopRecording();
  store.clearAudition();
};

/** Отменяет предзапуск записи и отпускает микрофон. */
function cancelCountIn(): void {
  if (!countIn) return;
  countIn = false;
  const handle = countInHandle;
  countInHandle = null;
  handle?.cancel();
  recording = false;
  setArmed(false);
  topbar.setCountIn(null);
  topbar.setRecording(false);
  const rec = recorder;
  recorder = null;
  recordingTrackId = null;
  rec?.stop();
  engine.stop();
  // Предзапуск отменён — возвращаем ползунку на исходную позицию.
  engine.setStartPositionStep(recordPlayheadStep);
  arranger.setSeekStep(recordPlayheadStep);
  notify("Запись отменена");
}

function describeMicrophoneError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "доступ запрещён — разрешите микрофон";
    if (error.name === "NotFoundError") return "микрофон не найден";
    if (error.name === "NotReadableError") return "микрофон занят другим приложением";
  }
  return error instanceof Error ? error.message : String(error);
}

/** Кнопка записи и клавиша R: взвести/снять запись, не начиная её. */
function toggleRecording(): void {
  if (countIn) {
    cancelCountIn();
    return;
  }
  if (recording) {
    stopRecording();
    return;
  }
  setArmed(!armed);
  notify(
    armed ? "Запись взведена — нажмите Пробел, чтобы начать запись" : "Запись снята со взвода"
  );
}

/** Пробел при взведённой записи: микрофон → предзапуск → запись на транспорте. */
async function startRecordSession(): Promise<void> {
  if (recording || countIn || preparing || !armed) return;
  preparing = true;

  engine.stop();
  const ctx = getProjectAudioContext();
  if (ctx.state === "suspended") await ctx.resume();

  const rec = new VoiceRecorder();
  try {
    await rec.start(ctx);
  } catch (error) {
    preparing = false;
    notify(`Не удалось подключиться к микрофону: ${describeMicrophoneError(error)}`);
    return;
  }
  preparing = false;
  if (!armed) {
    rec.stop();
    notify("Запись снята со взвода");
    return;
  }
  recorder = rec;

  // Дорожку создаём только после остановки записи, когда есть готовый клип —
  // отмена предзапуска или пустая запись не должны оставлять пустых дорожек.
  const selected = store.selectedTrack;
  recordingTrackId = selected && selected.kind === "audio" ? selected.id : null;

  // Старт записи — за 3 секунды до позиции ползуна: именно отсюда начнётся
  // воспроизведение, а ползунку перемотки ставим новую точку старта.
  const playheadStep = clampTimelineStep(engine.startPositionStep);
  recordPlayheadStep = playheadStep;
  const rewindStep = rewindStartStep(playheadStep, store.project.bpm);
  if (rewindStep < playheadStep) {
    engine.setStartPositionStep(rewindStep);
    arranger.setSeekStep(rewindStep);
  }

  recording = true;
  topbar.setRecording(true);

  const bars = getSettings().recordCountInBars;
  if (bars > 0) {
    countIn = true;
    const handle = engine.startCountIn(store.project.bpm, bars * 4, (remaining) => {
      if (countIn) topbar.setCountIn(remaining);
    });
    countInHandle = handle;
    notify("Предзапуск — нажмите Пробел, чтобы отменить запись");
    const completed = await handle.promise;
    if (countInHandle === handle) countInHandle = null;
    if (!completed || !countIn) return;
    countIn = false;
    topbar.setCountIn(null);
  }

  try {
    recordStartStep = engine.startPositionStep;
    if (!engine.playing) await engine.start();
  } catch (error) {
    notify(`Не удалось запустить воспроизведение: ${String(error)}`);
    stopRecording();
    return;
  }
  notify("Идёт запись голоса — Пробел останавливает запись");
}

function stopRecording(): void {
  if (!recording) return;
  recording = false;
  setArmed(false);
  topbar.setRecording(false);
  engine.stop();

  // Ползунку оставляем точку остановки записи: следующая запись начнётся
  // за 3 секунды до этого места (сдвиг делается в старте сессии).
  const stopStep = engine.stoppedAtStep;
  engine.setStartPositionStep(stopStep);
  arranger.setSeekStep(stopStep);

  const rec = recorder;
  recorder = null;
  if (!rec) return;

  const transportStart = engine.transportStartTime;
  const captureStart = rec.startedAt;
  const result = rec.stop();
  if (!result || result.buffer.duration < 0.05) {
    notify("Запись пустая — клип не добавлен");
    return;
  }

  const sampleId = makeId();
  registerSample(sampleId, result.buffer, result.base64);

  const sd = stepDuration(store.project.bpm);
  // Захват начинался до старта транспорта (предзапуск и открытие VST) —
  // этот тихий кусок в начале сэмпла обрезаем смещением клипа.
  const leadSeconds = Math.min(result.buffer.duration, Math.max(0, transportStart - captureStart));
  // Автообрезка по началу звука: находим первую слышимую атаку и ставим клип
  // на её позицию, сохраняя синхронизацию с сеткой паттерна.
  const onset = detectSoundOnset(result.buffer);
  const trimStart = Math.max(leadSeconds, onset ?? leadSeconds);
  const safeTrim = Math.min(trimStart, Math.max(0, result.buffer.duration - 0.01));
  const clipStartStep = Math.max(0, recordStartStep + (safeTrim - leadSeconds) / sd);
  const clipOffsetSteps = safeTrim / sd;
  const clipLengthSteps = Math.max(0.01, (result.buffer.duration - safeTrim) / sd);

  let trackId = recordingTrackId;
  let track = trackId ? store.trackById(trackId) : undefined;
  if (!trackId || !track || track.kind !== "audio") {
    trackId = store.addAudioTrack();
    track = store.trackById(trackId);
  }
  if (!track || track.kind !== "audio") return;

  // Запись поверх существующего клипа не трогает старую дорожку:
  // новый дубль получает отдельную аудиодорожку.
  const overlapsExisting = overlapsExistingClip(track.clips, clipStartStep, clipLengthSteps);
  if (overlapsExisting) {
    const newTrackId = store.addAudioTrack();
    const newTrack = store.trackById(newTrackId);
    if (newTrack && newTrack.kind === "audio") {
      trackId = newTrackId;
      track = newTrack;
    }
  }

  const clipName = `Запись ${track.clips.length + 1}`;
  recordingTrackId = null;
  store.addAudioClip(trackId, {
    id: makeId(),
    sampleId,
    sampleName: clipName,
    startStep: clipStartStep,
    offsetSteps: clipOffsetSteps,
    lengthSteps: clipLengthSteps,
  });
  notify(
    `Запись «${clipName}» добавлена на ` +
      (overlapsExisting
        ? `новую дорожку «${track.name}» (дубль поверх существующего клипа, старая дорожка не изменена)`
        : `дорожку «${track.name}»`) +
      `: ${(clipLengthSteps * sd).toFixed(1)} с` +
      (onset !== null ? ", подрезана по началу звука" : "")
  );
}

// --- Файловые операции ---

function newProject(): void {
  if (!window.confirm("Начать новый проект? Текущий будет потерян, если он не сохранён.")) return;
  engine.stop();
  engine.setStartPositionStep(0);
  arranger.setSeekStep(0);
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
  await applyProjectArchive(result.data, result.filePath ?? "");
}

async function applyProjectArchive(buffer: ArrayBuffer, source: string): Promise<void> {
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
  engine.setStartPositionStep(0);
  arranger.setSeekStep(0);
  store.replaceProject(project);
  void engine.disposeVstStreams();
  engine.setMasterVolume(project.master);

  // 3. Загрузка сэмплов из Base64
  if (project.samples) {
    const ctx = getProjectAudioContext();
    await Promise.all(
      Object.entries(project.samples).map(([id, b64]) => loadSample(ctx, id, b64 as string))
    );
    // После декодирования перерисовываем волны аудиоклипов.
    render();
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
      `Проект использует VST-плагины:\n\n${names}\n\n` +
        "VST3/VST2 — это нативный код, который получает доступ к вашему компьютеру. " +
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

interface BeatAddResult {
  ok: boolean;
  message: string;
}

async function addBeatFromBase64(
  fileName: string,
  base64: string,
  startStep = 0
): Promise<BeatAddResult> {
  const sampleId = makeId();
  const ctx = getProjectAudioContext();
  const buffer = await loadSample(ctx, sampleId, base64);
  if (!buffer) {
    return {
      ok: false,
      message: `Не удалось декодировать аудиофайл «${fileName}» (нужен WAV, MP3 или OGG)`,
    };
  }

  const title = beatTitleFromFileName(fileName);
  store.addBeatTrack(title, sampleId, fileName, true, startStep);
  return {
    ok: true,
    message:
      `Готовый бит «${title}» добавлен` +
      (startStep > 0 ? ` на шаг ${startStep + 1}` : "") +
      `: ${buffer.duration.toFixed(1)} с`,
  };
}

async function addBeat(): Promise<void> {
  const api = bridge();
  if (!api) {
    notify("Добавление готового бита доступно только в Electron");
    return;
  }
  const res = await api.openBeat();
  if (res.canceled) return;
  if (res.error || !res.data || !res.name) {
    notify(`Не удалось открыть аудиофайл: ${res.error || "нет данных"}`);
    return;
  }

  const result = await addBeatFromBase64(res.name, res.data);
  notify(result.message);
}

async function addBeatFromFile(file: File, startStep = 0): Promise<BeatAddResult> {
  if (!isBeatFileName(file.name)) {
    return { ok: false, message: `Файл «${file.name}» не подходит: нужен WAV, MP3 или OGG` };
  }
  try {
    const base64 = arrayBufferToBase64(await file.arrayBuffer());
    return await addBeatFromBase64(file.name, base64, startStep);
  } catch (error) {
    return { ok: false, message: `Не удалось прочитать файл «${file.name}»: ${String(error)}` };
  }
}

async function importDroppedFiles(files: File[], startStep = 0): Promise<void> {
  const audioFiles = files.filter((file) => isBeatFileName(file.name));
  const skipped = files.length - audioFiles.length;
  if (audioFiles.length === 0) {
    notify("Перетащите готовый бит в формате WAV, MP3 или OGG");
    return;
  }

  let added = 0;
  let firstError = "";
  let lastMessage = "";
  for (const file of audioFiles) {
    const result = await addBeatFromFile(file, startStep);
    lastMessage = result.message;
    if (result.ok) added += 1;
    else if (!firstError) firstError = result.message;
  }

  if (audioFiles.length === 1) {
    notify(lastMessage);
    return;
  }
  if (added > 0) {
    notify(
      `Добавлено готовых битов: ${added}` +
        (skipped > 0 ? `, пропущено неподходящих файлов: ${skipped}` : "")
    );
  } else {
    notify(firstError || "Не удалось добавить перетащенные файлы");
  }
}

// --- Drag & drop готового бита ---

let dropDepth = 0;

function hasDraggedFiles(event: DragEvent): boolean {
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  return Array.from(transfer.types).includes("Files") || (transfer.files?.length ?? 0) > 0;
}

function hideDropHint(): void {
  dropDepth = 0;
  dropHint.classList.remove("show");
  dropHintTitle.textContent = "Отпустите готовый бит";
  dropHintText.textContent = "WAV, MP3 или OGG — добавится дорожка бита в проект";
}

function updateDropHint(clientX: number, clientY: number): void {
  const step = arranger.stepFromPoint(clientX, clientY);
  if (step === null) {
    dropHintTitle.textContent = "Отпустите готовый бит";
    dropHintText.textContent = "WAV, MP3 или OGG — добавится дорожка бита в проект";
    return;
  }
  dropHintTitle.textContent = `Отпустите готовый бит на шаг ${step + 1}`;
  dropHintText.textContent = "Бит встанет на таймлайн с выбранного места";
}

window.addEventListener("dragenter", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  dropDepth += 1;
  dropHint.classList.add("show");
  updateDropHint(event.clientX, event.clientY);
});

window.addEventListener("dragover", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  dropHint.classList.add("show");
  updateDropHint(event.clientX, event.clientY);
});

window.addEventListener("dragleave", () => {
  if (dropDepth === 0) return;
  dropDepth = Math.max(0, dropDepth - 1);
  if (dropDepth === 0) dropHint.classList.remove("show");
});

window.addEventListener("drop", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  const startStep = arranger.stepFromPoint(event.clientX, event.clientY) ?? 0;
  hideDropHint();
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length > 0) void importDroppedFiles(files, startStep);
});

window.addEventListener("blur", hideDropHint);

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
    if (countIn) {
      cancelCountIn();
      topbar.setPosition(-1, false);
      return;
    }
    if (recording) {
      stopRecording();
      topbar.setPosition(-1, false);
      return;
    }
    if (preparing) return;
    if (armed) {
      void startRecordSession();
      topbar.setPosition(-1, false);
      return;
    }
    engine.toggle();
    topbar.setPosition(-1, false);
    return;
  }

  if (event.code === "KeyR" && !meta && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    toggleRecording();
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
    case "KeyB":
      event.preventDefault();
      void addBeat();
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
    case "addBeat":
      void addBeat();
      break;
    case "togglePlay":
      engine.toggle();
      break;
    default:
      break;
  }
});
