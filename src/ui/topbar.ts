// Верхняя панель: транспорт, темп, свинг, длина паттерна, файловые операции и история.
import type { AudioEngine } from "../audio/engine";
import { store } from "../state";
import { LENGTHS, MAX_BPM, MIN_BPM } from "../types";

export interface FileActions {
  onNew(): void;
  onOpen(): void;
  onSave(): void;
  onExport(): void;
  onExportMidi(): void;
  onImportMidi(): void;
  /** Клик по кнопке записи: взводит/снимает запись (старт — Пробелом). */
  onRecord(): void;
}

export interface Topbar {
  element: HTMLElement;
  /** Обновляет индикатор «такт.доля» и состояние кнопки. */
  setPosition(beat: number, playing: boolean): void;
  syncFromStore(): void;
  /** Показывает/снимает состояние записи на кнопке. */
  setRecording(recording: boolean): void;
  /** Показывает/снимает состояние «запись взведена» на кнопке. */
  setArmed(armed: boolean): void;
  /** Показывает отсчёт предзапуска в индикаторе позиции (null — убрать). */
  setCountIn(remaining: number | null): void;
}

export function createTopbar(engine: AudioEngine, actions: FileActions): Topbar {
  const root = document.createElement("header");
  root.className = "topbar";

  const play = document.createElement("button");
  play.className = "primary";
  play.textContent = "▶ Старт";

  const stop = document.createElement("button");
  stop.textContent = "■ Стоп";

  const record = document.createElement("button");
  record.className = "record";
  record.textContent = "● Запись";
  record.title =
    "Клик — взвести или снять запись. Пробел — начать запись (с предзапуском) и остановить её";
  let recording = false;
  let armed = false;

  const metro = document.createElement("button");
  metro.textContent = "Метроном";
  metro.title = "Клик метронома на каждую долю";

  const name = document.createElement("input");
  name.type = "text";
  name.className = "project-name";
  name.value = store.project.name;
  name.title = "Название проекта";

  const bpm = document.createElement("input");
  bpm.type = "number";
  bpm.className = "bpm";
  bpm.min = String(MIN_BPM);
  bpm.max = String(MAX_BPM);
  bpm.value = String(store.project.bpm);

  const swing = range(0, 0.5, 0.01, store.project.swing);
  const master = range(0, 1, 0.01, store.project.master);

  const length = document.createElement("select");
  for (const value of LENGTHS) {
    const option = document.createElement("option");
    option.value = String(value);
    option.textContent = `${value} шагов`;
    length.appendChild(option);
  }
  length.value = String(store.length);

  // === Управление сценами и паттернами ===
  const sceneSelect = document.createElement("select");
  sceneSelect.title = "Активная сцена";

  const btnAddScene = document.createElement("button");
  btnAddScene.textContent = "+ Сцена";
  btnAddScene.className = "mini";
  btnAddScene.title = "Создать новую сцену";
  btnAddScene.onclick = () => store.addScene();

  const patternSelect = document.createElement("select");
  patternSelect.title = "Активный паттерн";

  const btnAddPattern = document.createElement("button");
  btnAddPattern.textContent = "+ Паттерн";
  btnAddPattern.className = "mini";
  btnAddPattern.title = "Создать новый паттерн";
  btnAddPattern.onclick = () => store.addPattern();

  const btnChainPattern = document.createElement("button");
  btnChainPattern.textContent = "В цепочку";
  btnChainPattern.className = "mini";
  btnChainPattern.title = "Добавить текущий паттерн в конец текущей сцены";
  btnChainPattern.onclick = () => {
    const scene = store.project.scenes.find((s) => s.id === store.project.activeSceneId);
    if (scene) {
      scene.sequence.push(store.project.activePatternId);
      store.switchScene(scene.id);
    }
  };

  const position = document.createElement("div");
  position.className = "position";
  position.textContent = "1.1 · —";

  const newBtn = button("Новый", actions.onNew);
  const openBtn = button("Открыть", actions.onOpen);
  const saveBtn = button("Сохранить", actions.onSave);
  const exportBtn = button("Экспорт WAV", actions.onExport);
  exportBtn.title = "Рендер 4 повторов паттерна в WAV";

  // === MIDI ===
  const exportMidiBtn = button("Экспорт MIDI", actions.onExportMidi);
  exportMidiBtn.title = "Сохранить текущий паттерн как MIDI-файл";
  const importMidiBtn = button("Импорт MIDI", actions.onImportMidi);
  importMidiBtn.title = "Добавить дорожки из MIDI-файла";

  const brand = document.createElement("div");
  brand.className = "brand";
  brand.innerHTML = "Sexyswag Studio<small>секвенсор на Web Audio</small>";

  play.addEventListener("click", () => {
    void engine.start();
    reflect();
  });
  stop.addEventListener("click", () => {
    engine.stop();
    reflect();
  });
  record.addEventListener("click", () => {
    // Снимаем фокус, чтобы следующий Пробел не «нажал» кнопку записи повторно.
    record.blur();
    actions.onRecord();
  });
  metro.addEventListener("click", () => {
    engine.metronome = !engine.metronome;
    metro.classList.toggle("on", engine.metronome);
  });
  name.addEventListener("input", () => store.setName(name.value));
  bpm.addEventListener("input", () => store.setBpm(Number(bpm.value) || store.project.bpm));
  swing.addEventListener("input", () => store.setSwing(Number(swing.value)));
  master.addEventListener("input", () => {
    store.setMaster(Number(master.value));
    engine.setMasterVolume(store.project.master);
  });
  length.addEventListener("change", () => store.setLength(Number(length.value)));

  sceneSelect.addEventListener("change", (e) => {
    store.switchScene((e.target as HTMLSelectElement).value);
  });
  patternSelect.addEventListener("change", (e) => {
    store.switchPattern((e.target as HTMLSelectElement).value);
  });

  root.append(
    brand,
    play,
    stop,
    record,
    metro,
    field("Проект", name),
    field("BPM", bpm),
    field("Свинг", swing),
    field("Длина", length),
    field("Мастер", master),
    field("Сцена", sceneSelect),
    btnAddScene,
    field("Паттерн", patternSelect),
    btnAddPattern,
    btnChainPattern,
    position
  );
  const spacer = document.createElement("div");
  spacer.className = "spacer";
  root.append(spacer, newBtn, openBtn, saveBtn, exportBtn, exportMidiBtn, importMidiBtn);

  function reflect(): void {
    play.classList.toggle("on", engine.playing);
    play.textContent = engine.playing ? "❚❚ Пауза" : "▶ Старт";
    record.classList.toggle("recording", recording);
    record.classList.toggle("armed", armed && !recording);
    record.textContent = recording ? "■ Стоп записи" : armed ? "● Запись взведена" : "● Запись";
  }

  function syncFromStore(): void {
    if (document.activeElement !== name) name.value = store.project.name;
    if (document.activeElement !== bpm) bpm.value = String(store.project.bpm);
    swing.value = String(store.project.swing);
    master.value = String(store.project.master);
    length.value = String(store.length);
    metro.classList.toggle("on", engine.metronome);

    // Обновляем списки сцен и паттернов
    sceneSelect.innerHTML = "";
    for (const scene of store.project.scenes) {
      const opt = document.createElement("option");
      opt.value = scene.id;
      opt.textContent = `${scene.name} (${scene.sequence.length} шагов)`;
      if (scene.id === store.project.activeSceneId) opt.selected = true;
      sceneSelect.appendChild(opt);
    }

    patternSelect.innerHTML = "";
    for (const pattern of store.project.patterns) {
      const opt = document.createElement("option");
      opt.value = pattern.id;
      opt.textContent = pattern.name;
      if (pattern.id === store.project.activePatternId) opt.selected = true;
      patternSelect.appendChild(opt);
    }

    reflect();
  }

  // Сразу заполняем списки при создании
  syncFromStore();

  return {
    element: root,
    setPosition(beat, playing) {
      reflect();
      if (!playing || beat < 0) {
        position.textContent = "1.1 · —";
        return;
      }
      const bar = Math.floor(beat / 4) + 1;
      const part = (beat % 4) + 1;
      position.textContent = `${bar}.${part} · ${store.project.bpm}`;
    },
    syncFromStore,
    setRecording(value: boolean) {
      recording = value;
      reflect();
    },
    setArmed(value: boolean) {
      armed = value;
      reflect();
    },
    setCountIn(remaining: number | null) {
      if (remaining === null) {
        if (!engine.playing) position.textContent = "1.1 · —";
        return;
      }
      position.textContent = `Предзапуск · ${remaining}`;
    },
  };
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const wrap = document.createElement("label");
  wrap.className = "field";
  const caption = document.createElement("span");
  caption.textContent = label;
  wrap.append(caption, control);
  return wrap;
}

function range(min: number, max: number, step: number, value: number): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.style.width = "84px";
  return input;
}
