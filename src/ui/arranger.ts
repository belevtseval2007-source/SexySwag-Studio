// Арранжировка: список дорожек слева и step-сетка справа.
// Сетка перерисовывается целиком при изменении проекта — это дёшево (сотни div) и проще, чем точечные патчи.
import { store, isInstrument } from "../state";
import type { AudioEngine } from "../audio/engine";
import {
  DRUM_VOICES,
  type AudioClip,
  type AudioTrack,
  type DrumTrack,
  type DrumVoice,
  type Track,
  type AutomationParam,
  makeId,
} from "../types";
import { bridge } from "../bridge";
import { getBuffer, loadSample } from "../audio/sampler";
import { getProjectAudioContext } from "../audio/engine";
import { stepDuration } from "../audio/schedule";
import { TIMELINE_STEPS, clampTimelineStep, timelineStepAtX } from "../timeline";

export interface Arranger {
  element: HTMLElement;
  render(): void;
  /** Подсветка текущей колонки при воспроизведении. */
  setStep(step: number): void;
  /** Шаг таймлайна под точкой окна (для drag & drop бита); null — вне сетки. */
  stepFromPoint(clientX: number, clientY: number): number | null;
  /** Позиция ползунка перемотки (в шагах таймлайна). */
  setSeekStep(step: number): void;
}

export interface ArrangerOptions {
  /** Добавить готовый бит из аудиофайла (диалог открывает main.ts). */
  onAddBeat?: () => void;
  /** Открыть окно VST-плагинов для дорожки. */
  onOpenVst?: (trackId: string) => void;
  /** Показать дорожку в окне микшера. */
  onOpenMixer?: (trackId: string) => void;
  /** Включить/выключить прослушивание только этой дорожки. */
  onToggleAudition?: (trackId: string) => void;
  /** Перемещение ползунка перемотки; final — отпускание мыши. */
  onSeekStepChange?: (step: number, final: boolean) => void;
}

const CW = 26; // ширина шага, должна совпадать с --cw в стилях
const STEP_W = CW + 2; // шаг сетки с промежутком
const HEAD = 236; // ширина заголовка дорожки, должна совпадать с --head-w
const CLIP_H = 28; // высота клипа аудиодорожки
const CLIP_GAP = 4; // зазор между слоями дублей
const CLIP_TOP = 4; // отступ сверху

export function createArranger(engine: AudioEngine, options: ArrangerOptions = {}): Arranger {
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

  scroll.append(rows);

  const seekLine = document.createElement("div");
  seekLine.className = "seek-line";
  seekLine.title = "Перемотка: перетащите за ручку сверху, чтобы начать с нужного места";
  const seekHandle = document.createElement("div");
  seekHandle.className = "seek-handle";
  seekHandle.title = "Ползунок перемотки — удерживайте и тяните мышью";
  seekLine.append(seekHandle);
  root.append(head, scroll, seekLine);

  let seekStep = clampTimelineStep(engine.startPositionStep);

  // Текущий режим редактирования
  let editMode: "steps" | AutomationParam = "steps";
  // Режим ножа для аудиоклипов и выбранный клип (для Delete).
  let sliceMode = false;
  let selectedClip: { trackId: string; clipId: string } | null = null;
  function toggleAudition(trackId: string): void {
    options.onToggleAudition?.(trackId);
  }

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

  const sliceButton = button("✂ Нож", () => {
    sliceMode = !sliceMode;
    sliceButton.classList.toggle("primary", sliceMode);
    render();
  });
  sliceButton.title =
    "Нож: клик по аудиоклипу разрежет его в месте клика (удерживайте Alt — без привязки к сетке)";
  head.append(sliceButton);

  function updateModeButtons() {
    modeButtons.forEach((btn, i) => {
      const modes: ("steps" | AutomationParam)[] = ["steps", "volume", "pan", "cutoff"];
      btn.classList.toggle("primary", modes[i] === editMode);
    });
  }

  function updateSeekLine(): void {
    const scrollRect = scroll.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    const gridLeft = scrollRect.left - rootRect.left - scroll.scrollLeft + HEAD + 2;
    seekLine.style.left = `${gridLeft + seekStep * STEP_W}px`;
  }

  function gridLeftClientX(): number {
    const scrollRect = scroll.getBoundingClientRect();
    return scrollRect.left - scroll.scrollLeft + HEAD + 2;
  }

  function seekStepAtClientX(clientX: number): number {
    return timelineStepAtX(clientX, gridLeftClientX(), STEP_W);
  }

  let scrubbing = false;

  function applyScrubStep(step: number, final: boolean): void {
    seekStep = step;
    updateSeekLine();
    options.onSeekStepChange?.(step, final);
  }

  function beginSeekDrag(clientX: number): void {
    scrubbing = true;
    applyScrubStep(seekStepAtClientX(clientX), false);
  }

  seekHandle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    beginSeekDrag(event.clientX);
  });

  // Захват за верхнюю часть окна дорожек (шапка/полоса ручки) тоже начинает перемотку:
  // не нужно целиком попадать в маленькую ручку.
  root.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || scrubbing) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea, a, .seek-handle")) return;
    const rootRect = root.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const headHeight = scrollRect.top - rootRect.top;
    const relativeY = event.clientY - rootRect.top;
    if (relativeY < 0 || relativeY > headHeight + 12) return;
    event.preventDefault();
    event.stopPropagation();
    beginSeekDrag(event.clientX);
  });

  window.addEventListener("pointermove", (event) => {
    if (!scrubbing) return;
    applyScrubStep(seekStepAtClientX(event.clientX), false);
  });

  const finishSeekDrag = (event: PointerEvent): void => {
    if (!scrubbing) return;
    scrubbing = false;
    applyScrubStep(seekStepAtClientX(event.clientX), true);
  };
  window.addEventListener("pointerup", finishSeekDrag);
  window.addEventListener("pointercancel", finishSeekDrag);

  scroll.addEventListener("scroll", updateSeekLine);
  window.addEventListener("resize", updateSeekLine);

  /** Длина сетки: сразу вся, без догрузки при прокрутке. */
  function timelineSteps(): number {
    return TIMELINE_STEPS;
  }

  const addBeatButton = button("＋ Бит", () => {
    if (options.onAddBeat) options.onAddBeat();
    else alert("Добавление готового бита доступно только в Electron");
  });
  addBeatButton.title =
    "Добавить готовый бит (WAV/MP3/OGG); файл можно перетащить прямо на сетку — бит встанет на выбранный шаг";

  head.append(
    title("Дорожки"),
    addPicker("Добавить ударные", DRUM_VOICES, (value) => {
      store.addDrumTrack(value as DrumVoice);
      engine.previewDrum(value as DrumVoice);
    }),
    button("＋ Синт", () => store.addInstrumentTrack()),
    button("＋ Сэмплер", () => void addSampler()),
    button("＋ Аудио", () => store.addAudioTrack()),
    addBeatButton,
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

  function clearTrack(track: Track): void {
    if (track.kind === "drum") store.clearTrackSteps(track.id);
    else if (track.kind === "instrument" || track.kind === "sampler") store.clearNotes(track.id);
    else if (track.kind === "audio") store.clearAudioClips(track.id);
  }

  function clearSelected(): void {
    const track = store.selectedTrack;
    if (track) clearTrack(track);
  }

  /** Дорожка ударных: одна широкая полоса с повторяющимся фоном-паттерном. */
  function buildDrumLane(track: DrumTrack): HTMLElement {
    const totalSteps = timelineSteps();
    const lane = document.createElement("div");
    lane.className = "drum-lane";
    lane.style.width = `${totalSteps * STEP_W}px`;
    lane.style.backgroundImage = `url(${drumPatternBackground(track, store.length)})`;
    lane.title = "Клик — переключить шаг; паттерн повторяется по всей длине";
    if (editMode !== "steps") lane.style.display = "none";

    const hover = document.createElement("div");
    hover.className = "cell-hover";
    hover.style.display = "none";
    lane.append(hover);

    const hitAt = (clientX: number): { step: number; base: number } | null => {
      const rect = lane.getBoundingClientRect();
      const x = clientX - rect.left;
      if (x < 0) return null;
      const step = Math.min(totalSteps - 1, Math.floor(x / STEP_W));
      return { step, base: step % store.length };
    };

    lane.addEventListener("pointermove", (event) => {
      const hit = hitAt(event.clientX);
      if (!hit) {
        hover.style.display = "none";
        return;
      }
      hover.style.display = "block";
      hover.style.left = `${hit.step * STEP_W}px`;
    });
    lane.addEventListener("pointerleave", () => {
      hover.style.display = "none";
    });
    lane.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const hit = hitAt(event.clientX);
      if (!hit) return;
      store.toggleStep(track.id, hit.base);
      if (track.steps[hit.base]) engine.previewDrum(track.voice);
    });
    return lane;
  }

  // --- Контекстное меню дорожки ---

  let openMenu: HTMLElement | null = null;

  function closeMenu(): void {
    if (!openMenu) return;
    openMenu.remove();
    openMenu = null;
  }

  function showTrackMenu(track: Track, clientX: number, clientY: number): void {
    closeMenu();
    store.select(track.id);

    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.addEventListener("contextmenu", (event) => event.preventDefault());

    const addItem = (label: string, action: () => void, className = ""): void => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `context-menu-item${className ? ` ${className}` : ""}`;
      item.textContent = label;
      item.addEventListener("click", () => {
        closeMenu();
        action();
      });
      menu.append(item);
    };
    const addSeparator = (): void => {
      const separator = document.createElement("div");
      separator.className = "context-menu-sep";
      menu.append(separator);
    };

    addItem("Переименовать…", () => {
      const next = window.prompt("Название дорожки", track.name);
      if (next !== null) store.setTrackName(track.id, next.trim() || track.name);
    });
    addItem(track.mute ? "Включить звук (снять M)" : "Заглушить (M)", () =>
      store.toggleMute(track.id)
    );
    addItem(track.solo ? "Снять соло (S)" : "Соло (S)", () => store.toggleSolo(track.id));
    addItem(
      store.auditionTrackId === track.id
        ? "Вернуться к общему миксу"
        : "Прослушать только эту дорожку",
      () => toggleAudition(track.id)
    );
    if (track.kind === "beat") {
      addItem(track.loop ? "Выключить цикл бита" : "Зациклить бит", () =>
        store.setBeatLoop(track.id, !track.loop)
      );
    }

    addSeparator();
    if (track.vst) {
      addItem(`Настроить VST: ${track.vst.name}…`, () => options.onOpenVst?.(track.id));
      addItem("Убрать VST-плагин", () => store.setTrackVst(track.id, null));
    } else {
      addItem("Добавить VST-плагин…", () => options.onOpenVst?.(track.id));
    }
    addItem("Открыть в микшере", () => options.onOpenMixer?.(track.id));

    addSeparator();
    addItem("Поднять дорожку", () => store.moveTrack(track.id, -1));
    addItem("Опустить дорожку", () => store.moveTrack(track.id, 1));
    if (track.kind !== "beat") addItem("Очистить дорожку", () => clearTrack(track));
    addItem("Удалить дорожку", () => store.removeTrack(track.id), "danger");

    document.body.append(menu);
    const rect = menu.getBoundingClientRect();
    const x = Math.max(4, Math.min(clientX, window.innerWidth - rect.width - 4));
    const y = Math.max(4, Math.min(clientY, window.innerHeight - rect.height - 4));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    openMenu = menu;
  }

  window.addEventListener(
    "pointerdown",
    (event) => {
      if (openMenu && !openMenu.contains(event.target as Node)) closeMenu();
    },
    true
  );
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenu();
  });
  window.addEventListener("blur", closeMenu);
  scroll.addEventListener("scroll", closeMenu);

  function render(): void {
    rows.replaceChildren();
    for (const track of store.tracks) rows.append(buildRow(track));
    // Playhead живёт внутри прокручиваемого содержимого и двигается вместе с сеткой.
    rows.append(playhead);
    positionPlayhead(currentStep);
    updateModeButtons();
    updateSeekLine();
  }

  function buildRow(track: Track): HTMLElement {
    const container = document.createElement("div");
    container.className = `row${track.id === store.selectedTrackId ? " selected" : ""}`;
    container.style.flexDirection = "column"; // Чтобы холст был под дорожкой

    // Перекрывающиеся дубли аудиоклипов раскладываются по слоям (как тейки).
    const clipLayout = track.kind === "audio" ? computeClipLayers(track.clips) : null;
    const rowHeight =
      clipLayout && clipLayout.count > 1
        ? Math.max(42, CLIP_TOP + clipLayout.count * (CLIP_H + CLIP_GAP))
        : 42;
    if (track.kind === "audio") container.style.height = `${rowHeight}px`;

    // --- ВЕРХНЯЯ ЧАСТЬ ДОРОЖКИ ---
    const rowMain = document.createElement("div");
    rowMain.style.display = "flex";
    rowMain.style.alignItems = "stretch";
    rowMain.style.height = `${rowHeight}px`;

    const rowhead = document.createElement("div");
    rowhead.className = "rowhead";
    rowhead.addEventListener("click", () => store.select(track.id));
    rowhead.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      showTrackMenu(track, event.clientX, event.clientY);
    });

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
      track.kind === "drum"
        ? "ударные"
        : track.kind === "sampler"
          ? "сэмплер"
          : track.kind === "beat"
            ? "бит"
            : track.kind === "audio"
              ? "аудио"
              : "синт";
    sub.append(kind);

    if (track.vst) {
      const vst = document.createElement("span");
      vst.className = "vst-badge";
      vst.textContent = "VST";
      vst.title = `${track.vst.name}${track.vst.vendor ? ` (${track.vst.vendor})` : ""} (${track.vst.format === "vst2" ? "VST2" : "VST3"}) — применяется при экспорте WAV`;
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

    const audition = document.createElement("button");
    const auditioning = store.auditionTrackId === track.id;
    audition.className = `mini audition${auditioning ? " active" : ""}`;
    audition.textContent = "♪";
    audition.title = auditioning
      ? "Идёт прослушивание только этой дорожки — клик, чтобы вернуться к общему миксу"
      : "Прослушать только эту дорожку";
    audition.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleAudition(track.id);
    });

    sub.append(mute, solo, audition);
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
    if (track.kind === "drum") {
      rowMain.append(buildDrumLane(track));
    } else if (track.kind === "beat") {
      const totalSteps = timelineSteps();
      const lane = document.createElement("div");
      lane.className = "beat-lane";
      lane.style.width = `${totalSteps * STEP_W}px`;
      lane.title = "Перетащите сюда аудиофайл, чтобы добавить бит на таймлайн";

      const clip = document.createElement("div");
      clip.className = `beat-clip${track.loop ? " looped" : ""}`;
      const visualStep = Math.min(track.startStep, Math.max(0, totalSteps - 1));
      clip.style.left = `${2 + visualStep * STEP_W}px`;
      clip.style.width = `${Math.max(3 * CW + 4, (totalSteps - visualStep) * STEP_W - 4)}px`;
      clip.style.background = track.color;
      const clipLabel = document.createElement("span");
      clipLabel.className = "beat-clip-label";
      clipLabel.textContent = `▶ ${track.sampleName} · шаг ${track.startStep + 1}${track.loop ? " · цикл" : ""}`;
      const loopBtn = document.createElement("button");
      loopBtn.className = `mini beat-loop${track.loop ? " active" : ""}`;
      loopBtn.textContent = "⟳";
      loopBtn.title = track.loop
        ? "Цикл включён: клик — выключить, бит доиграет до конца и оборвётся"
        : "Цикл выключен: клик — зациклить бит";
      loopBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        store.setBeatLoop(track.id, !track.loop);
      });
      clip.append(clipLabel, loopBtn);
      clip.title =
        `Готовый бит «${track.name}» — старт с шага ${track.startStep + 1}` +
        (track.loop ? ", зациклен" : ", без цикла");
      clip.addEventListener("click", () => store.select(track.id));
      lane.append(clip);
      rowMain.append(lane);
    } else if (track.kind === "audio") {
      rowMain.append(buildAudioLane(track, clipLayout ?? computeClipLayers(track.clips)));
    } else {
      const hint = document.createElement("div");
      hint.className = "cells";
      hint.style.width = `${timelineSteps() * STEP_W}px`;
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

      const totalSteps = timelineSteps();
      const totalWidth = totalSteps * STEP_W;
      const patternWidth = store.length * STEP_W;
      const points = track.automation[editMode] || [];

      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("width", String(totalWidth));
      svg.setAttribute("height", "48");
      svg.setAttribute("viewBox", `0 0 ${totalWidth} 48`);
      svg.style.display = "block";
      svg.style.pointerEvents = "none";

      // Точки автоматизации хранятся в пределах паттерна; рисуем их как повторяющийся SVG-паттерн.
      const defs = document.createElementNS(svgNS, "defs");
      const pattern = document.createElementNS(svgNS, "pattern");
      const patternId = `auto-pattern-${track.id}-${editMode}`;
      pattern.setAttribute("id", patternId);
      pattern.setAttribute("width", String(patternWidth));
      pattern.setAttribute("height", "48");
      pattern.setAttribute("patternUnits", "userSpaceOnUse");

      if (points.length > 0) {
        const stepWidth = patternWidth / store.length;
        const sorted = [...points].sort((a, b) => a.step - b.step);
        const d: string[] = [];
        if (sorted[0].step > 0) d.push(`M 0 ${48 - sorted[0].value * 48}`);
        for (const p of sorted) d.push(`L ${p.step * stepWidth} ${48 - p.value * 48}`);
        if (sorted[sorted.length - 1].step < store.length - 1) {
          d.push(`L ${patternWidth} ${48 - sorted[sorted.length - 1].value * 48}`);
        }
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", d.join(" "));
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", track.color);
        path.setAttribute("stroke-width", "2");
        pattern.append(path);
        for (const p of sorted) {
          const circle = document.createElementNS(svgNS, "circle");
          circle.setAttribute("cx", String(p.step * stepWidth));
          circle.setAttribute("cy", String(48 - p.value * 48));
          circle.setAttribute("r", "4");
          circle.setAttribute("fill", track.color);
          circle.setAttribute("stroke", "#fff");
          circle.setAttribute("stroke-width", "1");
          pattern.append(circle);
        }
      }
      defs.append(pattern);
      svg.append(defs);

      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("width", String(totalWidth));
      rect.setAttribute("height", "48");
      rect.setAttribute("fill", `url(#${patternId})`);
      svg.append(rect);

      canvasWrap.style.width = `${totalWidth}px`;
      canvasWrap.style.backgroundImage =
        "repeating-linear-gradient(to right, rgba(255,255,255,0.05) 0 1px, transparent 1px " +
        `${4 * STEP_W}px)`;
      canvasWrap.style.cursor = "crosshair";

      const baseStepAt = (x: number, rect: DOMRect): number => {
        const step = Math.max(
          0,
          Math.min(totalSteps - 1, Math.round((x / rect.width) * totalSteps))
        );
        return step % store.length;
      };

      let isDrawing = false;
      canvasWrap.addEventListener("pointerdown", (event) => {
        isDrawing = true;
        const rect = canvasWrap.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        const step = baseStepAt(x, rect);
        const value = Math.max(0, Math.min(1, 1 - y / rect.height));

        if (event.button === 2) {
          store.removeAutomationPoint(track.id, editMode as AutomationParam, step);
        } else {
          store.addAutomationPoint(track.id, editMode as AutomationParam, step, value);
        }
      });

      canvasWrap.addEventListener("pointermove", (event) => {
        if (!isDrawing) return;
        const rect = canvasWrap.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const step = baseStepAt(x, rect);
        const value = Math.max(0, Math.min(1, 1 - y / rect.height));
        store.addAutomationPoint(track.id, editMode as AutomationParam, step, value);
      });

      canvasWrap.addEventListener("pointerup", () => {
        isDrawing = false;
      });
      canvasWrap.addEventListener("pointerleave", () => {
        isDrawing = false;
      });
      canvasWrap.addEventListener("contextmenu", (event) => event.preventDefault());

      canvasWrap.append(svg);
      container.append(canvasWrap);
    }

    return container;
  }

  // --- Аудиодорожка: клипы с волной, перемещением, обрезкой и ножом ---

  function audioLaneWidth(track: AudioTrack): number {
    let end = timelineSteps();
    for (const clip of track.clips) {
      end = Math.max(end, Math.ceil(clip.startStep + clip.lengthSteps));
    }
    return Math.max(1, end) * STEP_W;
  }

  function buildAudioLane(track: AudioTrack, layout: ClipLayout): HTMLElement {
    const lane = document.createElement("div");
    lane.className = "audio-lane";
    lane.style.width = `${audioLaneWidth(track)}px`;
    lane.title = sliceMode
      ? "Нож: кликните по клипу, чтобы разрезать его в этом месте"
      : "Клипы: тяните мышью, чтобы перемещать; за края — обрезать; двойной клик — разрез; Delete — удалить";
    lane.addEventListener("pointerdown", (event) => {
      if (event.target === lane) store.select(track.id);
    });
    for (const clip of track.clips) {
      lane.append(buildAudioClip(track, clip, layout.layers.get(clip.id) ?? 0));
    }
    return lane;
  }

  function buildAudioClip(track: AudioTrack, clip: AudioClip, layer: number): HTMLElement {
    const element = document.createElement("div");
    element.className = "audio-clip";
    if (layer > 0) element.classList.add("take-under");
    element.style.top = `${CLIP_TOP + layer * (CLIP_H + CLIP_GAP)}px`;
    const isSelected = selectedClip?.trackId === track.id && selectedClip?.clipId === clip.id;
    if (isSelected) element.classList.add("selected");
    if (sliceMode) element.classList.add("slice-ready");
    element.style.background = track.color;

    const buffer = getBuffer(clip.sampleId);
    const sd = stepDuration(store.project.bpm);
    const durationSteps = buffer ? buffer.duration / sd : Infinity;

    const canvas = document.createElement("canvas");
    canvas.className = "audio-wave";
    const label = document.createElement("span");
    label.className = "audio-clip-label";
    element.append(canvas, label);

    let leftStep = clip.startStep;
    let offsetSteps = clip.offsetSteps;
    let lengthSteps = clip.lengthSteps;

    const layout = (): void => {
      element.style.left = `${leftStep * STEP_W}px`;
      element.style.width = `${Math.max(18, lengthSteps * STEP_W)}px`;
      label.textContent = clip.sampleName;
      element.title =
        `${clip.sampleName}: шаг ${(clip.startStep + 1).toFixed(2)}, ` +
        `длина ${clip.lengthSteps.toFixed(2)} шага · двойной клик — разрез, Delete — удалить`;
    };
    const wave = (): void => {
      drawClipWave(canvas, buffer, offsetSteps, lengthSteps, sd);
    };
    layout();
    wave();

    const sliceAtPoint = (clientX: number, altKey: boolean): void => {
      const lane = element.parentElement;
      if (!lane) return;
      const rect = lane.getBoundingClientRect();
      const at = (clientX - rect.left) / STEP_W;
      const snapped = altKey ? Math.max(0, Math.round(at * 100) / 100) : Math.round(at);
      const rightId = store.sliceAudioClip(track.id, clip.id, snapped);
      selectedClip = rightId
        ? { trackId: track.id, clipId: rightId }
        : { trackId: track.id, clipId: clip.id };
      store.select(track.id);
    };

    const startMove = (event: PointerEvent): void => {
      const startX = event.clientX;
      const initialStart = leftStep;
      let moved = false;
      let nextStart = initialStart;

      const onMove = (moveEvent: PointerEvent): void => {
        const raw = initialStart + (moveEvent.clientX - startX) / STEP_W;
        nextStart = moveEvent.altKey
          ? Math.max(0, Math.round(raw * 100) / 100)
          : Math.max(0, Math.round(raw));
        moved = moved || Math.abs(nextStart - initialStart) > 1e-6;
        leftStep = nextStart;
        layout();
      };
      const onUp = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (moved) store.moveAudioClip(track.id, clip.id, nextStart);
        store.select(track.id);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const startTrim = (side: "left" | "right", event: PointerEvent): void => {
      const startX = event.clientX;
      const initStart = leftStep;
      const initOffset = offsetSteps;
      const initLength = lengthSteps;
      let changed = false;
      let next = { startStep: initStart, offsetSteps: initOffset, lengthSteps: initLength };

      const onMove = (moveEvent: PointerEvent): void => {
        const rawDelta = (moveEvent.clientX - startX) / STEP_W;
        const delta = moveEvent.altKey ? rawDelta : Math.round(rawDelta);
        if (side === "left") {
          const minDelta = -initOffset;
          const maxDelta = initLength - 0.05;
          const d = Math.max(minDelta, Math.min(maxDelta, delta));
          const startStep = Math.max(0, initStart + d);
          const applied = startStep - initStart;
          next = {
            startStep,
            offsetSteps: initOffset + applied,
            lengthSteps: initLength - applied,
          };
        } else {
          const maxLength = Number.isFinite(durationSteps)
            ? Math.max(0.05, durationSteps - initOffset)
            : Math.max(0.05, initLength + delta);
          const newLength = Math.max(0.05, Math.min(maxLength, initLength + delta));
          next = { startStep: initStart, offsetSteps: initOffset, lengthSteps: newLength };
        }
        changed =
          Math.abs(next.startStep - initStart) > 1e-6 ||
          Math.abs(next.offsetSteps - initOffset) > 1e-6 ||
          Math.abs(next.lengthSteps - initLength) > 1e-6;
        leftStep = next.startStep;
        offsetSteps = next.offsetSteps;
        lengthSteps = next.lengthSteps;
        layout();
        wave();
      };
      const onUp = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (changed) store.trimAudioClip(track.id, clip.id, next);
        store.select(track.id);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const makeHandle = (side: "left" | "right"): HTMLElement => {
      const handle = document.createElement("div");
      handle.className = `clip-handle ${side}`;
      handle.title = side === "left" ? "Обрезать начало клипа" : "Обрезать конец клипа";
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        selectedClip = { trackId: track.id, clipId: clip.id };
        startTrim(side, event);
      });
      handle.addEventListener("dblclick", (event) => event.stopPropagation());
      return handle;
    };

    element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      if (sliceMode) {
        selectedClip = { trackId: track.id, clipId: clip.id };
        sliceAtPoint(event.clientX, event.altKey);
        return;
      }
      selectedClip = { trackId: track.id, clipId: clip.id };
      startMove(event);
    });

    element.addEventListener("dblclick", (event) => {
      if (sliceMode) return;
      event.stopPropagation();
      selectedClip = { trackId: track.id, clipId: clip.id };
      sliceAtPoint(event.clientX, event.altKey);
    });

    element.append(makeHandle("left"), makeHandle("right"));
    return element;
  }

  let currentStep = -1;

  function positionPlayhead(step: number): void {
    if (step < 0) {
      playhead.classList.remove("live");
      return;
    }
    const total = timelineSteps();
    const visualStep = ((step % total) + total) % total;
    playhead.classList.add("live");
    playhead.style.left = `${HEAD + 2 + visualStep * STEP_W}px`;
  }

  window.addEventListener("keydown", (event) => {
    if (!selectedClip) return;
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA")
    ) {
      return;
    }
    const track = store.trackById(selectedClip.trackId);
    if (!track || track.kind !== "audio") {
      selectedClip = null;
      return;
    }
    event.preventDefault();
    const { trackId, clipId } = selectedClip;
    selectedClip = null;
    store.removeAudioClip(trackId, clipId);
  });

  return {
    element: root,
    render,
    setStep(step) {
      currentStep = step;
      positionPlayhead(step);
    },
    stepFromPoint(clientX, clientY) {
      const scrollRect = scroll.getBoundingClientRect();
      if (clientX < scrollRect.left || clientX > scrollRect.right) return null;
      if (clientY < scrollRect.top || clientY > scrollRect.bottom) return null;
      const gridLeft = scrollRect.left - scroll.scrollLeft + HEAD + 2;
      if (clientX < gridLeft) return null;
      const step = Math.floor((clientX - gridLeft) / STEP_W);
      return Math.max(0, Math.min(timelineSteps() - 1, step));
    },
    setSeekStep(step) {
      seekStep = clampTimelineStep(step);
      updateSeekLine();
    },
  };
}

interface ClipLayout {
  /** Слой (0 — верхний) для каждого клипа дорожки. */
  layers: Map<string, number>;
  /** Число занятых слоёв. */
  count: number;
}

/**
 * Раскладывает клипы аудиодорожки по слоям: перекрывающиеся клипы не прячут
 * друг друга, а показываются отдельными тейками. Новые дубли — всегда выше старых.
 */
function computeClipLayers(clips: AudioClip[]): ClipLayout {
  const layers = new Map<string, number>();
  const layerIntervals: { start: number; end: number }[][] = [];
  for (let index = clips.length - 1; index >= 0; index--) {
    const clip = clips[index]!;
    const start = clip.startStep;
    const end = start + clip.lengthSteps;
    let layer = 0;
    while (true) {
      const intervals = layerIntervals[layer];
      if (!intervals) {
        layerIntervals[layer] = [];
      } else {
        const overlaps = intervals.some(
          (item) => item.start < end - 1e-6 && item.end > start + 1e-6
        );
        if (overlaps) {
          layer += 1;
          continue;
        }
      }
      layerIntervals[layer]!.push({ start, end });
      layers.set(clip.id, layer);
      break;
    }
  }
  return { layers, count: Math.max(1, layerIntervals.length) };
}

/** Рисует один повтор паттерна ударных для фоновой картинки дорожки. */
function drumPatternBackground(track: DrumTrack, patternLength: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, patternLength * STEP_W);
  canvas.height = 26;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  for (let step = 0; step < patternLength; step++) {
    const x = step * STEP_W;
    ctx.fillStyle = track.steps[step] ? track.color : "#212633";
    ctx.fillRect(x, 0, CW, 26);
    if (step % 4 === 0) {
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, 0.5, CW - 1, 25);
    }
    if (step % 16 === 0) {
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      ctx.fillRect(x, 0, 2, 26);
    }
  }
  return canvas.toDataURL();
}

/** Рисует волну сэмпла клипа в видимом диапазоне [offsetSteps, offsetSteps + lengthSteps]. */
function drawClipWave(
  canvas: HTMLCanvasElement,
  buffer: AudioBuffer | null,
  offsetSteps: number,
  lengthSteps: number,
  sd: number
): void {
  const width = Math.max(18, Math.round(lengthSteps * STEP_W));
  const height = CLIP_H;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);
  if (!buffer) return;

  const data = buffer.getChannelData(0);
  const startSample = Math.max(0, Math.floor(offsetSteps * sd * buffer.sampleRate));
  const endSample = Math.min(
    data.length,
    Math.ceil((offsetSteps + lengthSteps) * sd * buffer.sampleRate)
  );
  if (endSample <= startSample) return;
  const span = endSample - startSample;

  const mins = new Float32Array(width);
  const maxs = new Float32Array(width);
  let peak = 0;
  for (let x = 0; x < width; x++) {
    const a = startSample + Math.floor((x / width) * span);
    const b = Math.max(a + 1, startSample + Math.floor(((x + 1) / width) * span));
    let min = 0;
    let max = 0;
    for (let i = a; i < b && i < endSample; i++) {
      const value = data[i] as number;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    mins[x] = min;
    maxs[x] = max;
    peak = Math.max(peak, Math.abs(min), Math.abs(max));
  }

  const scale = peak > 0.0001 ? Math.min(1 / peak, 6) : 1;
  const mid = height / 2;
  ctx.fillStyle = "rgba(255,255,255,0.55)";
  for (let x = 0; x < width; x++) {
    const top = mid - (maxs[x] as number) * mid * scale;
    const bottom = mid - (mins[x] as number) * mid * scale;
    ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
  }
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
