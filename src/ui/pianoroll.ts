// Piano roll: рисование нот мышью. Координаты считаются математически, а не по DOM-ячейкам,
// поэтому сетка — это просто фон, а ноты лежат абсолютным слоем поверх.
import { store } from "../state";
import type { AudioEngine } from "../audio/engine";
import {
  PITCH_HIGH,
  PITCH_LOW,
  midiToName,
  isBlackKey,
  type InstrumentTrack,
  type SamplerTrack,
  type Note,
  type Track,
} from "../types";

const CW = 26; // ширина шага, совпадает с --cw
const RH = 19; // высота ряда ноты, совпадает с --rh
const ROWS = PITCH_HIGH - PITCH_LOW + 1;

export interface PianoRoll {
  element: HTMLElement;
  render(): void;
  setStep(step: number): void;
  /** Добавляет дополнительную панель (инспектор) справа от piano roll. */
  mount(element: HTMLElement): void;
}

// Объединяем типы, с которыми умеет работать Piano Roll
type EditableTrack = InstrumentTrack | SamplerTrack;

export function createPianoRoll(engine: AudioEngine): PianoRoll {
  const root = document.createElement("section");
  root.className = "panel lower";

  const head = document.createElement("div");
  head.className = "panel-head";

  const body = document.createElement("div");
  body.className = "lower-body";

  const wrap = document.createElement("div");
  wrap.className = "pr-wrap";

  head.append(
    bold("Piano roll"),
    lengthPicker(),
    button("Очистить", () => {
      const track = store.selectedTrack;
      if (isEditable(track)) store.clearNotes(track.id);
    })
  );
  const hint = document.createElement("span");
  hint.textContent = "ЛКМ — нота, тянуть вправо — длиннее, тянуть ноту — двигать, ПКМ — удалить";
  hint.style.marginLeft = "12px";
  head.append(hint);

  body.append(wrap);
  root.append(head, body);

  let lanes: HTMLElement | null = null;
  let playhead: HTMLElement | null = null;
  let currentStep = -1;

  function isEditable(track: Track | null | undefined): track is EditableTrack {
    return !!track && (track.kind === "instrument" || track.kind === "sampler");
  }

  function lengthPicker(): HTMLElement {
    const wrapField = document.createElement("span");
    wrapField.className = "field";
    const caption = document.createElement("span");
    caption.textContent = "Длина ноты";
    const select = document.createElement("select");
    for (const [value, label] of [
      [1, "1/16"],
      [2, "1/8"],
      [4, "1/4"],
      [8, "1/2"],
      [16, "1 такт"],
    ] as [number, string][]) {
      const option = document.createElement("option");
      option.value = String(value);
      option.textContent = label;
      select.append(option);
    }
    select.value = String(store.drawLength);
    select.addEventListener("change", () => store.setDrawLength(Number(select.value)));
    wrapField.append(caption, select);
    return wrapField;
  }

  function render(): void {
    const track = store.selectedTrack;
    playhead = null;
    lanes = null;

    if (!isEditable(track)) {
      const message = document.createElement("div");
      message.className = "empty-hint";
      message.textContent = track
        ? track.kind === "beat"
          ? `«${track.name}» — дорожка готового бита. Бит звучит целиком с начала воспроизведения.`
          : track.kind === "audio"
            ? `«${track.name}» — аудиодорожка. Клипы записываются, режутся и перемещаются в арранжере.`
            : `«${track.name}» — барабанная дорожка. Выберите синт или сэмплер, чтобы рисовать ноты.`
        : "Нет выбранной дорожки.";
      wrap.replaceChildren(message);
      return;
    }

    wrap.replaceChildren(buildRoll(track));
    if (lanes) attachPointerHandlers(lanes, track);
    setStep(currentStep);
  }

  function buildRoll(track: EditableTrack): HTMLElement {
    const pr = document.createElement("div");
    pr.className = "pr";

    const keys = document.createElement("div");
    keys.className = "pr-keys";
    const corner = document.createElement("div");
    corner.style.height = "20px";
    corner.style.background = "var(--bg-panel-2)";
    keys.append(corner);

    for (let midi = PITCH_HIGH; midi >= PITCH_LOW; midi--) {
      const key = document.createElement("div");
      key.className = "pr-key";
      if (isBlackKey(midi)) key.classList.add("black");
      if (midi % 12 === 0) key.classList.add("c");
      key.textContent = midiToName(midi);
      key.addEventListener("click", () => {
        // Для сэмплера пока просто проигрываем его без изменения питча (можно улучшить позже)
        if (track.kind === "instrument") {
          engine.previewNote(track.params, midi);
        } else {
          // Быстрый превью сэмпла (играем с текущим питчем)
          engine.previewNote(
            {
              osc: "sine",
              osc2: "sine",
              detune: 0,
              attack: 0.01,
              decay: 0.1,
              sustain: 0,
              release: 0.1,
              cutoff: 20000,
              resonance: 0,
              octave: 0,
            },
            midi
          );
        }
      });
      keys.append(key);
    }

    const grid = document.createElement("div");
    grid.className = "pr-grid";

    const ruler = document.createElement("div");
    ruler.className = "pr-ruler";
    for (let step = 0; step < store.length; step++) {
      const mark = document.createElement("div");
      mark.textContent = step % 4 === 0 ? String(step / 4 + 1) : "";
      ruler.append(mark);
    }

    lanes = document.createElement("div");
    lanes.className = "lanes";
    lanes.style.width = `${store.length * CW}px`;
    lanes.style.height = `${ROWS * RH}px`;

    for (let row = 0; row < ROWS; row++) {
      const lane = document.createElement("div");
      const midi = PITCH_HIGH - row;
      lane.className = "lane";
      if (isBlackKey(midi)) lane.classList.add("black");
      if (midi % 12 === 0) lane.classList.add("c");
      if (row % 4 === 0) lane.classList.add("beatline");
      lanes.append(lane);
    }

    for (let i = 0; i < track.notes.length; i++) {
      const note = track.notes[i];
      if (!note) continue;
      lanes.append(buildNote(note, i, track));
    }

    playhead = document.createElement("div");
    playhead.className = "pr-playhead";
    lanes.append(playhead);

    grid.append(ruler, lanes);
    pr.append(keys, grid);
    return pr;
  }

  function buildNote(note: Note, index: number, track: EditableTrack): HTMLElement {
    const element = document.createElement("div");
    element.className = "note";
    element.dataset.index = String(index);
    element.style.setProperty("--cell-color", track.color);
    element.title = `${midiToName(note.pitch)} · ${note.length} шаг(ов)`;
    placeNote(element, note);
    return element;
  }

  function placeNote(element: HTMLElement, note: Note): void {
    const row = PITCH_HIGH - note.pitch;
    element.style.left = `${note.step * CW}px`;
    element.style.top = `${row * RH}px`;
    element.style.width = `${Math.max(6, note.length * CW - 2)}px`;
    element.style.height = `${RH - 1}px`;
    element.style.opacity = String(0.45 + note.velocity * 0.55);
  }

  function attachPointerHandlers(container: HTMLElement, track: EditableTrack): void {
    container.addEventListener("pointerdown", (event) => {
      if (event.button === 2) return;
      const target = event.target as HTMLElement;
      const rect = container.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;

      const noteEl = target.closest<HTMLElement>(".note");
      const startStep = clamp(Math.floor(x / CW), 0, store.length - 1);
      const startPitch = clamp(PITCH_HIGH - Math.floor(y / RH), PITCH_LOW, PITCH_HIGH);

      if (noteEl) {
        const index = Number(noteEl.dataset.index);
        const note = track.notes[index];
        if (!note) return;
        const mode = x - note.step * CW >= note.length * CW - 8 ? "resize" : "move";
        startDrag({ container, noteEl, note, index, track, mode, startX: x, startY: y, event });
        return;
      }

      const ghost = document.createElement("div");
      ghost.className = "note";
      ghost.style.setProperty("--cell-color", track.color);
      const draft: Note = {
        step: startStep,
        pitch: startPitch,
        length: Math.min(store.drawLength, store.length - startStep),
        velocity: 0.9,
      };
      placeNote(ghost, draft);
      container.append(ghost);

      if (track.kind === "instrument") {
        engine.previewNote(track.params, draft.pitch, 0.18);
      }
      startDrag({
        container,
        noteEl: ghost,
        note: draft,
        index: -1,
        track,
        mode: "create",
        startX: x,
        startY: y,
        event,
      });
    });

    container.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const noteEl = (event.target as HTMLElement).closest<HTMLElement>(".note");
      if (!noteEl) return;
      store.removeNote(track.id, Number(noteEl.dataset.index));
    });
  }

  interface DragState {
    container: HTMLElement;
    noteEl: HTMLElement;
    note: Note;
    index: number;
    track: EditableTrack;
    mode: "move" | "resize" | "create";
    startX: number;
    startY: number;
    event: PointerEvent;
  }

  function startDrag(state: DragState): void {
    const { container, noteEl, note, mode, track } = state;
    const origin = { ...note };
    const pointerId = state.event.pointerId;
    noteEl.classList.add(mode === "resize" ? "resizing" : "dragging");
    container.setPointerCapture(pointerId);

    const onMove = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const dx = Math.round((event.clientX - rect.left - state.startX) / CW);
      const dy = Math.round((event.clientY - rect.top - state.startY) / RH);

      if (mode === "resize") {
        note.length = clamp(origin.length + dx, 1, store.length - note.step);
      } else if (mode === "create") {
        note.length = clamp(store.drawLength + dx, 1, store.length - note.step);
      } else {
        note.step = clamp(origin.step + dx, 0, store.length - note.length);
        note.pitch = clamp(origin.pitch - dy, PITCH_LOW, PITCH_HIGH);
      }
      placeNote(noteEl, note);
    };

    const onUp = () => {
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerup", onUp);
      container.removeEventListener("pointercancel", onUp);
      noteEl.classList.remove("dragging", "resizing");

      if (mode === "create") {
        store.addNote(track.id, note);
      } else if (
        note.step !== origin.step ||
        note.pitch !== origin.pitch ||
        note.length !== origin.length
      ) {
        store.updateNote(track.id, state.index, note);
        if (track.kind === "instrument") {
          engine.previewNote(track.params, note.pitch, note.length * 0.12);
        }
      } else {
        if (track.kind === "instrument") {
          engine.previewNote(track.params, note.pitch, note.length * 0.12);
        }
      }
    };

    container.addEventListener("pointermove", onMove);
    container.addEventListener("pointerup", onUp);
    container.addEventListener("pointercancel", onUp);
  }

  function setStep(step: number): void {
    currentStep = step;
    if (!playhead) return;
    if (step < 0) {
      playhead.classList.remove("live");
      return;
    }
    playhead.classList.add("live");
    playhead.style.left = `${step * CW}px`;
  }

  return {
    element: root,
    render,
    setStep,
    mount(element: HTMLElement) {
      body.append(element);
    },
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.className = "mini";
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

function bold(text: string): HTMLElement {
  const element = document.createElement("b");
  element.textContent = text;
  return element;
}
