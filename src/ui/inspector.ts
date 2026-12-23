// Инспектор: параметры звука выбранной дорожки.
import { store } from "../state";
import type { AudioEngine } from "../audio/engine";
import { getBuffer } from "../audio/sampler";
import {
  deletePreset,
  exportPresetsJson,
  getPresets,
  importPresetsJson,
  presetFromTrack,
  savePreset,
} from "../presets";
import { OSC_TYPES, type OscType, type SynthParams, type Track, type TrackEffects } from "../types";

export interface Inspector {
  element: HTMLElement;
  render(): void;
}

export interface InspectorOptions {
  onOpenVst?: () => void;
}

export function createInspector(engine: AudioEngine, options: InspectorOptions = {}): Inspector {
  const root = document.createElement("aside");
  root.className = "inspector";
  let presetNotice = "";

  function render(): void {
    root.replaceChildren();
    const track = store.selectedTrack;

    if (!track) {
      root.append(note("Дорожка не выбрана."));
      return;
    }

    const heading = document.createElement("h3");
    heading.textContent = `Звук: ${track.name}`;
    root.append(heading);

    // --- Базовые параметры ---
    root.append(
      knob("Громкость", 0, 1, 0.01, track.volume, (value) => store.setVolume(track.id, value))
    );
    root.append(knob("Панорама", -1, 1, 0.02, track.pan, (value) => store.setPan(track.id, value)));

    if (track.kind === "instrument") {
      renderSynthParams(track.id, track.params);
    } else if (track.kind === "sampler") {
      root.append(note(`Сэмплер: ${track.sampleName}`));
    } else if (track.kind === "beat") {
      renderBeatInfo(track.id, track.sampleId, track.sampleName, track.loop, track.startStep);
    } else if (track.kind === "audio") {
      root.append(note(`Аудиодорожка: клипов ${track.clips.length}`));
      root.append(
        note(
          "Запись голоса: нажмите «● Запись» на верхней панели (запись взведётся), затем " +
            "Пробел — начнётся предзапуск и запись; Пробел в любой момент останавливает запись. " +
            "Клипы двигаются и режутся в арранжере: тяните клип мышью, тяните за края для обрезки, " +
            "двойной клик или инструмент «✂ Нож» — разрез, Delete — удалить клип."
        )
      );
    } else {
      root.append(note("Барабанная дорожка: звук задаётся голосом ударной установки."));
    }

    // --- Эффекты ---
    renderEffects(track.id, track.effects);

    // --- Пользовательские пресеты ---
    if (track.kind !== "audio") renderCustomPresets(track);

    // --- VST3 ---
    renderVst(track);
  }

  function renderBeatInfo(
    id: string,
    sampleId: string,
    sampleName: string,
    loop: boolean,
    startStep: number
  ): void {
    const buffer = getBuffer(sampleId);
    const duration = buffer ? ` (${buffer.duration.toFixed(1)} с)` : "";
    root.append(note(`Готовый бит: ${sampleName}${duration}`));
    root.append(note(`Старт на таймлайне: шаг ${startStep + 1}`));

    const loopLabel = document.createElement("label");
    loopLabel.style.cursor = "pointer";
    loopLabel.style.display = "flex";
    loopLabel.style.alignItems = "center";
    loopLabel.style.gap = "6px";
    loopLabel.style.margin = "4px 0 8px";

    const loopCheck = document.createElement("input");
    loopCheck.type = "checkbox";
    loopCheck.checked = loop;
    loopCheck.addEventListener("change", () => store.setBeatLoop(id, loopCheck.checked));

    const loopText = document.createElement("span");
    loopText.textContent = "Зацикливать бит";
    loopLabel.append(loopCheck, loopText);
    root.append(loopLabel);

    root.append(
      note(
        "Бит стартует с указанного шага и звучит целиком (с повтором при цикле). Темп проекта должен совпадать с темпом бита."
      )
    );
  }

  function renderCustomPresets(track: Track): void {
    const sectionTitle = document.createElement("h3");
    sectionTitle.textContent = "Мои пресеты";
    sectionTitle.style.marginTop = "16px";
    root.append(sectionTitle);

    const nameRow = document.createElement("div");
    nameRow.className = "field preset-custom";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.placeholder = "Название пресета";
    nameInput.maxLength = 60;
    nameInput.setAttribute("aria-label", "Название пресета");
    const saveBtn = document.createElement("button");
    saveBtn.className = "mini";
    saveBtn.textContent = "Сохранить";

    const list = document.createElement("div");
    list.className = "preset-list";

    const status = document.createElement("p");
    status.className = "empty-hint preset-status";
    status.textContent = presetNotice;
    presetNotice = "";

    const refreshList = (): void => {
      list.replaceChildren();
      const presets = getPresets(track.kind);
      if (presets.length === 0) {
        const empty = document.createElement("p");
        empty.className = "empty-hint";
        empty.textContent = "Своих пресетов для этого типа дорожки пока нет.";
        list.append(empty);
        return;
      }

      for (const preset of presets) {
        const row = document.createElement("div");
        row.className = "preset-item";

        const apply = document.createElement("button");
        apply.className = "mini preset-apply";
        apply.textContent = preset.name;
        apply.title = "Применить пресет";
        apply.addEventListener("click", () => {
          const warning = store.applyTrackPreset(track.id, preset);
          presetNotice = warning ?? `Пресет «${preset.name}» применён`;
          render();
        });

        const remove = document.createElement("button");
        remove.className = "mini danger preset-delete";
        remove.textContent = "×";
        remove.title = "Удалить пресет";
        remove.setAttribute("aria-label", `Удалить пресет ${preset.name}`);
        remove.addEventListener("click", () => {
          deletePreset(preset.id);
          refreshList();
          status.textContent = `Пресет «${preset.name}» удалён`;
        });

        row.append(apply, remove);
        list.append(row);
      }
    };

    const save = (): void => {
      const preset = presetFromTrack(track, nameInput.value);
      if (!preset) {
        status.textContent = "Введите название пресета";
        nameInput.focus();
        return;
      }
      savePreset(preset);
      nameInput.value = "";
      refreshList();
      status.textContent = `Пресет «${preset.name}» сохранён`;
    };

    saveBtn.addEventListener("click", save);
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        save();
      }
    });

    const actions = document.createElement("div");
    actions.className = "preset-actions";

    const exportBtn = document.createElement("button");
    exportBtn.className = "mini";
    exportBtn.textContent = "Экспорт JSON";
    exportBtn.addEventListener("click", () => {
      const count = getPresets().length;
      const blob = new Blob([exportPresetsJson()], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "sexyswag-presets.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      status.textContent = `Экспортировано пресетов: ${count}`;
    });

    const importBtn = document.createElement("button");
    importBtn.className = "mini";
    importBtn.textContent = "Импорт JSON";
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.style.display = "none";
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void file
        .text()
        .then((text) => {
          const result = importPresetsJson(text);
          fileInput.value = "";
          if (result.error) {
            status.textContent = `Ошибка импорта: ${result.error}`;
            return;
          }
          refreshList();
          status.textContent =
            `Импортировано пресетов: ${result.imported}` +
            (result.skipped ? `, пропущено: ${result.skipped}` : "");
        })
        .catch((error: unknown) => {
          status.textContent = `Ошибка чтения файла: ${String(error)}`;
        });
    });

    actions.append(exportBtn, importBtn, fileInput);

    nameRow.append(nameInput, saveBtn);
    root.append(nameRow, actions, list, status);
    refreshList();
  }

  function renderVst(track: Track): void {
    const sectionTitle = document.createElement("h3");
    sectionTitle.textContent = "VST";
    sectionTitle.style.marginTop = "16px";
    root.append(sectionTitle);

    const note = document.createElement("p");
    note.className = "empty-hint";
    note.style.padding = "4px 0";

    if (!track.vst) {
      note.textContent =
        "VST-эффект применяется к дорожке при экспорте WAV. В live-режиме звучит сухой сигнал.";
      root.append(note);

      const add = document.createElement("button");
      add.textContent = "Добавить VST…";
      add.addEventListener("click", () => options.onOpenVst?.());
      root.append(add);
      return;
    }

    const current = document.createElement("div");
    current.className = "vst-current";
    const name = document.createElement("b");
    name.textContent = track.vst.name;
    const vendor = document.createElement("span");
    vendor.textContent =
      track.vst.vendor ||
      track.vst.subCategories ||
      (track.vst.format === "vst2" ? "VST2" : "VST3");
    current.append(name, vendor);

    const enabledLabel = document.createElement("label");
    enabledLabel.className = "vst-enable";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = track.vst.enabled;
    enabled.addEventListener("change", () => store.setTrackVstEnabled(track.id, enabled.checked));
    const enabledText = document.createElement("span");
    enabledText.textContent = "Включён при экспорте";
    enabledLabel.append(enabled, enabledText);

    note.textContent =
      "Плагин звучит только при экспорте WAV. Управление параметрами — в окне VST.";

    const actions = document.createElement("div");
    actions.className = "vst-inspector-actions";

    const params = document.createElement("button");
    params.className = "mini";
    params.textContent = "Параметры…";
    params.addEventListener("click", () => options.onOpenVst?.());

    const remove = document.createElement("button");
    remove.className = "mini danger";
    remove.textContent = "Убрать";
    remove.addEventListener("click", () => store.setTrackVst(track.id, null));

    actions.append(params, remove);
    root.append(current, enabledLabel, note, actions);
  }

  function renderSynthParams(id: string, params: SynthParams) {
    root.append(
      twoColumns(
        selectKnob("Осциллятор", OSC_TYPES, params.osc, (value) =>
          store.updateSynth(id, { osc: value as OscType })
        ),
        selectKnob("Осциллятор 2", OSC_TYPES, params.osc2, (value) =>
          store.updateSynth(id, { osc2: value as OscType })
        )
      )
    );

    root.append(
      knob("Расстройка, центы", -50, 50, 1, params.detune, (value) =>
        store.updateSynth(id, { detune: value })
      )
    );
    root.append(
      knob("Октава", -2, 2, 1, params.octave, (value) => store.updateSynth(id, { octave: value }))
    );

    root.append(
      twoColumns(
        knob("Атака, с", 0.001, 2, 0.001, params.attack, (value) =>
          store.updateSynth(id, { attack: value })
        ),
        knob("Спад, с", 0.005, 2, 0.005, params.decay, (value) =>
          store.updateSynth(id, { decay: value })
        )
      ),
      twoColumns(
        knob("Удержание", 0, 1, 0.01, params.sustain, (value) =>
          store.updateSynth(id, { sustain: value })
        ),
        knob("Релиз, с", 0.02, 4, 0.02, params.release, (value) =>
          store.updateSynth(id, { release: value })
        )
      ),
      knob("Срез фильтра, Гц", 80, 12000, 20, params.cutoff, (value) =>
        store.updateSynth(id, { cutoff: value })
      ),
      knob("Резонанс", 0.1, 20, 0.1, params.resonance, (value) =>
        store.updateSynth(id, { resonance: value })
      )
    );

    root.append(presetsRow(id, params));
  }

  function renderEffects(id: string, effects: TrackEffects) {
    const sectionTitle = document.createElement("h3");
    sectionTitle.textContent = "Эффекты";
    sectionTitle.style.marginTop = "16px";
    root.append(sectionTitle);

    // Reverb
    const reverbWrap = document.createElement("div");
    reverbWrap.className = "knob";

    const reverbHeader = document.createElement("label");
    reverbHeader.style.cursor = "pointer";
    reverbHeader.style.display = "flex";
    reverbHeader.style.alignItems = "center";
    reverbHeader.style.gap = "6px";

    const reverbCheck = document.createElement("input");
    reverbCheck.type = "checkbox";
    reverbCheck.checked = effects.reverb.enabled;
    reverbCheck.addEventListener("change", () => {
      store.updateTrackEffects(id, { reverb: { ...effects.reverb, enabled: reverbCheck.checked } });
    });

    const reverbName = document.createElement("span");
    reverbName.textContent = "Reverb (реверберация)";

    reverbHeader.append(reverbCheck, reverbName);
    reverbWrap.append(reverbHeader);

    if (effects.reverb.enabled) {
      reverbWrap.append(
        knob("Mix", 0, 1, 0.01, effects.reverb.mix, (value) => {
          store.updateTrackEffects(id, { reverb: { ...effects.reverb, mix: value } });
        })
      );
    }
    root.append(reverbWrap);

    // Delay
    const delayWrap = document.createElement("div");
    delayWrap.className = "knob";

    const delayHeader = document.createElement("label");
    delayHeader.style.cursor = "pointer";
    delayHeader.style.display = "flex";
    delayHeader.style.alignItems = "center";
    delayHeader.style.gap = "6px";

    const delayCheck = document.createElement("input");
    delayCheck.type = "checkbox";
    delayCheck.checked = effects.delay.enabled;
    delayCheck.addEventListener("change", () => {
      store.updateTrackEffects(id, { delay: { ...effects.delay, enabled: delayCheck.checked } });
    });

    const delayName = document.createElement("span");
    delayName.textContent = "Delay (эхо)";

    delayHeader.append(delayCheck, delayName);
    delayWrap.append(delayHeader);

    if (effects.delay.enabled) {
      delayWrap.append(
        knob("Mix", 0, 1, 0.01, effects.delay.mix, (value) => {
          store.updateTrackEffects(id, { delay: { ...effects.delay, mix: value } });
        })
      );
      delayWrap.append(
        knob("Время, с", 0.01, 1.5, 0.01, effects.delay.time, (value) => {
          store.updateTrackEffects(id, { delay: { ...effects.delay, time: value } });
        })
      );
      delayWrap.append(
        knob("Повторы", 0, 0.95, 0.01, effects.delay.feedback, (value) => {
          store.updateTrackEffects(id, { delay: { ...effects.delay, feedback: value } });
        })
      );
    }
    root.append(delayWrap);
  }

  return { element: root, render };

  function presetsRow(id: string, params: SynthParams): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.style.flexWrap = "wrap";
    const caption = document.createElement("span");
    caption.textContent = "Пресеты:";

    const presets: { label: string; patch: Partial<SynthParams> }[] = [
      {
        label: "Бас",
        patch: {
          osc: "sawtooth",
          osc2: "sine",
          cutoff: 500,
          resonance: 9,
          attack: 0.005,
          decay: 0.2,
          sustain: 0.5,
          release: 0.15,
          detune: 6,
        },
      },
      {
        label: "Лид",
        patch: {
          osc: "sawtooth",
          osc2: "square",
          cutoff: 4200,
          resonance: 6,
          attack: 0.004,
          decay: 0.15,
          sustain: 0.65,
          release: 0.3,
          detune: 12,
        },
      },
      {
        label: "Пэд",
        patch: {
          osc: "triangle",
          osc2: "sawtooth",
          cutoff: 1400,
          resonance: 1.5,
          attack: 0.6,
          decay: 0.9,
          sustain: 0.85,
          release: 1.4,
          detune: 20,
        },
      },
      {
        label: "Плак",
        patch: {
          osc: "square",
          osc2: "triangle",
          cutoff: 1900,
          resonance: 3,
          attack: 0.01,
          decay: 0.3,
          sustain: 0.2,
          release: 0.4,
          detune: 4,
        },
      },
    ];

    for (const preset of presets) {
      const item = document.createElement("button");
      item.className = "mini";
      item.textContent = preset.label;
      item.addEventListener("click", () => {
        store.updateSynth(id, preset.patch);
        engine.previewNote({ ...params, ...preset.patch }, 60);
      });
      wrap.append(item);
    }

    const audition = document.createElement("button");
    audition.className = "mini";
    audition.textContent = "▶ Прослушать";
    audition.addEventListener("click", () => engine.previewNote(params, 60));
    wrap.append(caption, audition);
    return wrap;
  }
}

// --- Вспомогательные элементы UI ---

function knob(
  label: string,
  min: number,
  max: number,
  step: number,
  value: number,
  onChange: (value: number) => void
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "knob";

  const caption = document.createElement("label");
  const name = document.createElement("span");
  name.textContent = label;
  const readout = document.createElement("b");
  readout.textContent = format(value);
  caption.append(name, readout);

  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener("input", () => {
    const next = Number(input.value);
    readout.textContent = format(next);
    onChange(next);
  });

  wrap.append(caption, input);
  return wrap;
}

function selectKnob(
  label: string,
  options: readonly string[],
  value: string,
  onChange: (value: string) => void
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "knob";
  const caption = document.createElement("label");
  const name = document.createElement("span");
  name.textContent = label;
  caption.append(name);

  const select = document.createElement("select");
  for (const option of options) {
    const element = document.createElement("option");
    element.value = option;
    element.textContent = option;
    select.append(element);
  }
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));

  wrap.append(caption, select);
  return wrap;
}

function twoColumns(...items: HTMLElement[]): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "knob-row";
  wrap.append(...items);
  return wrap;
}

function note(text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = "empty-hint";
  element.style.padding = "8px 0";
  element.textContent = text;
  return element;
}

function format(value: number): string {
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2);
}
