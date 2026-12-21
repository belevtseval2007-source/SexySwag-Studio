// Арранжировка: список дорожек слева и step-сетка справа.
// Сетка перерисовывается целиком при изменении проекта — это дёшево (сотни div) и проще, чем точечные патчи.
import { store, isInstrument } from "../state";
import type { AudioEngine } from "../audio/engine";
import { DRUM_VOICES, type DrumVoice, type Track, type AutomationParam, makeId } from "../types";
import { bridge } from "../bridge";
import { loadSample } from "../audio/sampler";
import { getProjectAudioContext } from "../audio/engine";

export interface Arranger {
  element: HTMLElement;
  render(): void;
  /** Подсветка текущей колонки при воспроизведении. */
  setStep(step: number): void;
}

const CW = 26; // ширина шага, должна совпадать с --cw в стилях
const HEAD = 236; // ширина заголовка дорожки, должна совпадать с --head-w

export function createArranger(engine: AudioEngine): Arranger {
  const root = document.createElement("section");
  root.className = "panel arranger";

  const head = document.createElement("div");
  head.className = "panel-head";

  const scroll = document.createElement("div");
  scroll.className = "scroll";

  const rows = document.createElement("div");
  rows.className = "rows";

  const playhead = document.createElement("div");
  playhead.className = "playhead";

  scroll.append(rows, playhead);
  root.append(head, scroll);

  // Текущий режим редактирования
  let editMode: "steps" | AutomationParam = "steps";

  const spacer = document.createElement("div");
  spacer.className = "spacer";
  head.prepend(spacer);

  // Кнопки переключения режимов
  const modeButtons: HTMLButtonElement[] = [];
  function addModeButton(label: string, mode: "steps" | AutomationParam) {
    const btn = button(label, () => {
      editMode = mode;
      updateModeButtons();
      render();
    });
    modeButtons.push(btn);
    head.append(btn);
  }

  addModeButton("Шаги", "steps");
  addModeButton("Громкость", "volume");
  addModeButton("Панорама", "pan");
  addModeButton("Фильтр", "cutoff");

  function updateModeButtons() {
    modeButtons.forEach((btn, i) => {
      const modes: ("steps" | AutomationParam)[] = ["steps", "volume", "pan", "cutoff"];
      btn.classList.toggle("primary", modes[i] === editMode);
    });
  }

  head.append(
    title("Дорожки"),
    addPicker("Добавить ударные", DRUM_VOICES, (value) => {
      store.addDrumTrack(value as DrumVoice);
      engine.previewDrum(value as DrumVoice);
    }),
    button("＋ Синт", () => store.addInstrumentTrack()),
    button("＋ Сэмплер", () => void addSampler()),
    button("Очистить выбранную", () => clearSelected())
  );

  async function addSampler(): Promise<void> {
    const api = bridge();
    if (!api) {
      alert("Загрузка сэмплов доступна только в Electron");
      return;
    }

    const res = await api.openSample();
    if (res.canceled || !res.data || !res.name) return;

    const sampleId = makeId();

    // УБРАНО: localStorage.setItem больше не нужен, сэмплы идут в JSON при сохранении

    // Декодируем и загружаем в движок
    const ctx = getProjectAudioContext();
    await loadSample(ctx, sampleId, res.data);

    store.addSamplerTrack(res.name, sampleId);
  }

  function clearSelected(): void {
    const track = store.selectedTrack;
    if (!track) return;
    if (track.kind === "drum") store.clearTrackSteps(track.id);
    else store.clearNotes(track.id);
  }

  function render(): void {
    rows.replaceChildren();
    for (const track of store.tracks) rows.append(buildRow(track));
    positionPlayhead(currentStep);
    updateModeButtons();
  }

  function buildRow(track: Track): HTMLElement {
    const container = document.createElement("div");
    container.className = `row${track.id === store.selectedTrackId ? " selected" : ""}`;
    container.style.flexDirection = "column"; // Чтобы холст был под дорожкой

    // --- ВЕРХНЯЯ ЧАСТЬ ДОРОЖКИ ---
    const rowMain = document.createElement("div");
    rowMain.style.display = "flex";
    rowMain.style.alignItems = "stretch";
    rowMain.style.height = "42px";

    const rowhead = document.createElement("div");
    rowhead.className = "rowhead";
    rowhead.addEventListener("click", () => store.select(track.id));

    const chip = document.createElement("div");
    chip.className = "chip";
    chip.style.background = track.color;

    const meta = document.createElement("div");
    meta.className = "meta";

    const name = document.createElement("div");
    name.className = "name";
    name.textContent = track.name;
    name.title = "Двойной клик — переименовать";
    name.addEventListener("dblclick", (event) => {
      event.stopPropagation();
      const next = window.prompt("Название дорожки", track.name);
      if (next) store.setTrackName(track.id, next.trim() || track.name);
    });

    const sub = document.createElement("div");
    sub.className = "sub";

    const kind = document.createElement("span");
    kind.textContent =
      track.kind === "drum" ? "ударные" : track.kind === "sampler" ? "сэмплер" : "синт";
    sub.append(kind);

    if (track.vst) {
      const vst = document.createElement("span");
      vst.className = "vst-badge";
      vst.textContent = "VST3";
      vst.title = `${track.vst.name}${track.vst.vendor ? ` (${track.vst.vendor})` : ""} — применяется при экспорте WAV`;
      sub.append(vst);
    }

    const mute = document.createElement("button");
    mute.className = `mini${track.mute ? " active" : ""}`;
    mute.textContent = "M";
    mute.addEventListener("click", (event) => {
      event.stopPropagation();
      store.toggleMute(track.id);
    });

    const solo = document.createElement("button");
    solo.className = `mini${track.solo ? " active" : ""}`;
    solo.textContent = "S";
    solo.addEventListener("click", (event) => {
      event.stopPropagation();
      store.toggleSolo(track.id);
    });

    sub.append(mute, solo);
    meta.append(name, sub);
    rowhead.append(chip, meta);

    const up = document.createElement("button");
    up.className = "mini";
    up.textContent = "↑";
    up.title = "Поднять дорожку";
    up.addEventListener("click", (event) => {
      event.stopPropagation();
      store.moveTrack(track.id, -1);
    });

    const down = document.createElement("button");
    down.className = "mini";
    down.textContent = "↓";
    down.title = "Опустить дорожку";
    down.addEventListener("click", (event) => {
      event.stopPropagation();
      store.moveTrack(track.id, 1);
    });

    const remove = document.createElement("button");
    remove.className = "mini danger";
    remove.textContent = "✕";
    remove.title = "Удалить дорожку";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      store.removeTrack(track.id);
    });

    rowhead.append(up, down, remove);
    rowMain.append(rowhead);

    // --- СЕТКА ШАГОВ ---
    const cells = document.createElement("div");
    cells.className = "cells";
    cells.style.setProperty("--cell-color", track.color);
    cells.style.display = editMode === "steps" ? "flex" : "none";

    if (track.kind === "drum") {
      for (let step = 0; step < store.length; step++) {
        const cell = document.createElement("div");
        cell.className = "cell";
        cell.dataset.step = String(step);
        if (step % 4 === 0) cell.classList.add("beat");
        if (step % 16 === 0) cell.classList.add("bar");
        if (track.steps[step]) cell.classList.add("on");
        cell.addEventListener("pointerdown", () => {
          store.toggleStep(track.id, step);
          if (track.steps[step]) engine.previewDrum(track.voice);
        });
        cells.append(cell);
      }
      rowMain.append(cells);
    } else {
      const hint = document.createElement("div");
      hint.className = "cells";
      const label = document.createElement("div");
      label.className = "empty-hint";
      label.textContent =
        track.kind === "sampler"
          ? `Сэмплер: ${track.sampleName} — редактируется в piano roll`
          : `${track.notes.length} нот — редактируется в piano roll ниже`;
      label.style.padding = "6px 12px";
      label.style.cursor = "pointer";
      label.addEventListener("click", () => store.select(track.id));
      hint.append(label);
      rowMain.append(hint);
    }

    container.append(rowMain);

    // --- ХОЛСТ АВТОМАТИЗАЦИИ ---
    if (editMode !== "steps") {
      const canvasWrap = document.createElement("div");
      canvasWrap.style.marginLeft = `${HEAD}px`;
      canvasWrap.style.position = "relative";
      canvasWrap.style.height = "48px";
      canvasWrap.style.background = "rgba(0,0,0,0.2)";
      canvasWrap.style.borderTop = "1px solid var(--line)";

      const canvas = document.createElement("canvas");
      canvas.width = store.length * (CW + 2);
      canvas.height = 48;
      canvas.style.display = "block";
      canvas.style.cursor = "crosshair";

      const ctx = canvas.getContext("2d");
      if (!ctx) return container;

      const points = track.automation[editMode] || [];
      const stepWidth = canvas.width / store.length;

      function draw() {
        if (!ctx) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        ctx.strokeStyle = "rgba(255,255,255,0.05)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 0; i <= store.length; i += 4) {
          const x = i * stepWidth;
          ctx.moveTo(x, 0);
          ctx.lineTo(x, canvas.height);
        }
        ctx.stroke();

        if (points.length === 0) return;

        ctx.beginPath();
        ctx.strokeStyle = track.color;
        ctx.lineWidth = 2;

        if (points[0].step > 0) {
          const y = canvas.height - points[0].value * canvas.height;
          ctx.moveTo(0, y);
        }

        for (const p of points) {
          const x = p.step * stepWidth;
          const y = canvas.height - p.value * canvas.height;
          ctx.lineTo(x, y);
        }

        if (points[points.length - 1].step < store.length - 1) {
          const y = canvas.height - points[points.length - 1].value * canvas.height;
          ctx.lineTo(canvas.width, y);
        }
        ctx.stroke();

        for (const p of points) {
          const x = p.step * stepWidth;
          const y = canvas.height - p.value * canvas.height;
          ctx.beginPath();
          ctx.arc(x, y, 4, 0, Math.PI * 2);
          ctx.fillStyle = track.color;
          ctx.fill();
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      draw();

      let isDrawing = false;
      canvas.onpointerdown = (e) => {
        isDrawing = true;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        const step = Math.round((x / rect.width) * store.length);
        let value = 1 - y / rect.height;
        value = Math.max(0, Math.min(1, value));

        if (e.button === 2) {
          store.removeAutomationPoint(track.id, editMode as AutomationParam, step);
        } else {
          store.addAutomationPoint(track.id, editMode as AutomationParam, step, value);
        }
      };

      canvas.onpointermove = (e) => {
        if (!isDrawing) return;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const step = Math.round((x / rect.width) * store.length);
        let value = 1 - y / rect.height;
        value = Math.max(0, Math.min(1, value));
        store.addAutomationPoint(track.id, editMode as AutomationParam, step, value);
      };

      canvas.onpointerup = () => {
        isDrawing = false;
      };
      canvas.onpointerleave = () => {
        isDrawing = false;
      };
      canvas.oncontextmenu = (e) => e.preventDefault();

      canvasWrap.append(canvas);
      container.append(canvasWrap);
    }

    return container;
  }

  let currentStep = -1;

  function positionPlayhead(step: number): void {
    if (step < 0) {
      playhead.classList.remove("live");
      return;
    }
    playhead.classList.add("live");
    playhead.style.left = `${HEAD + 2 + step * (CW + 2)}px`;
  }

  return {
    element: root,
    render,
    setStep(step) {
      currentStep = step;
      positionPlayhead(step);
    },
  };
}

function title(text: string): HTMLElement {
  const element = document.createElement("b");
  element.textContent = text;
  return element;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.className = "mini";
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

/** Выпадающий список вариантов для добавления дорожки. */
function addPicker(
  label: string,
  options: { value: string; label: string }[],
  onPick: (value: string) => void
): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "field";
  const caption = document.createElement("span");
  caption.textContent = label;
  const select = document.createElement("select");
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "выберите…";
  select.append(placeholder);
  for (const option of options) {
    const element = document.createElement("option");
    element.value = option.value;
    element.textContent = option.label;
    select.append(element);
  }
  select.addEventListener("change", () => {
    if (!select.value) return;
    onPick(select.value);
    select.value = "";
  });
  wrap.append(caption, select);
  return wrap;
}

export { isInstrument };
