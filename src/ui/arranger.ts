// Арранжировка: список дорожек слева и step-сетка справа.
// Сетка перерисовывается целиком при изменении проекта — это дёшево (сотни div) и проще, чем точечные патчи.
import { store, isInstrument } from '../state';
import type { AudioEngine } from '../audio/engine';
import { DRUM_VOICES, type DrumVoice, type Track } from '../types';

export interface Arranger {
  element: HTMLElement;
  render(): void;
  /** Подсветка текущей колонки при воспроизведении. */
  setStep(step: number): void;
}

const CW = 26; // ширина шага, должна совпадать с --cw в стилях
const HEAD = 236; // ширина заголовка дорожки, должна совпадать с --head-w

export function createArranger(engine: AudioEngine): Arranger {
  const root = document.createElement('section');
  root.className = 'panel arranger';

  const head = document.createElement('div');
  head.className = 'panel-head';

  const scroll = document.createElement('div');
  scroll.className = 'scroll';

  const rows = document.createElement('div');
  rows.className = 'rows';

  const playhead = document.createElement('div');
  playhead.className = 'playhead';

  scroll.append(rows, playhead);
  root.append(head, scroll);

  head.append(
    title('Дорожки'),
    addPicker('Добавить ударные', DRUM_VOICES, (value) => {
      store.addDrumTrack(value as DrumVoice);
      engine.previewDrum(value as DrumVoice);
    }),
    button('＋ Синт', () => store.addInstrumentTrack()),
    button('Очистить выбранную', () => clearSelected()),
  );

  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  head.prepend(spacer);

  function clearSelected(): void {
    const track = store.selectedTrack;
    if (!track) return;
    if (track.kind === 'drum') store.clearTrackSteps(track.id);
    else store.clearNotes(track.id);
  }

  function render(): void {
    rows.replaceChildren();
    for (const track of store.tracks) rows.append(buildRow(track));
    positionPlayhead(currentStep);
  }

  function buildRow(track: Track): HTMLElement {
    const row = document.createElement('div');
    row.className = `row${track.id === store.selectedTrackId ? ' selected' : ''}`;

    const rowhead = document.createElement('div');
    rowhead.className = 'rowhead';
    rowhead.addEventListener('click', () => store.select(track.id));

    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.style.background = track.color;

    const meta = document.createElement('div');
    meta.className = 'meta';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = track.name;
    name.title = 'Двойной клик — переименовать';
    name.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      const next = window.prompt('Название дорожки', track.name);
      if (next) store.setTrackName(track.id, next.trim() || track.name);
    });

    const sub = document.createElement('div');
    sub.className = 'sub';

    const kind = document.createElement('span');
    kind.textContent = track.kind === 'drum' ? 'ударные' : 'синт';
    sub.append(kind);

    const mute = document.createElement('button');
    mute.className = `mini${track.mute ? ' active' : ''}`;
    mute.textContent = 'M';
    mute.addEventListener('click', (event) => {
      event.stopPropagation();
      store.toggleMute(track.id);
    });

    const solo = document.createElement('button');
    solo.className = `mini${track.solo ? ' active' : ''}`;
    solo.textContent = 'S';
    solo.addEventListener('click', (event) => {
      event.stopPropagation();
      store.toggleSolo(track.id);
    });

    sub.append(mute, solo);
    meta.append(name, sub);
    rowhead.append(chip, meta);

    const up = document.createElement('button');
    up.className = 'mini';
    up.textContent = '↑';
    up.title = 'Поднять дорожку';
    up.addEventListener('click', (event) => {
      event.stopPropagation();
      store.moveTrack(track.id, -1);
    });

    const down = document.createElement('button');
    down.className = 'mini';
    down.textContent = '↓';
    down.title = 'Опустить дорожку';
    down.addEventListener('click', (event) => {
      event.stopPropagation();
      store.moveTrack(track.id, 1);
    });

    const remove = document.createElement('button');
    remove.className = 'mini danger';
    remove.textContent = '✕';
    remove.title = 'Удалить дорожку';
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      store.removeTrack(track.id);
    });

    rowhead.append(up, down, remove);
    row.append(rowhead);

    if (track.kind === 'drum') {
      const cells = document.createElement('div');
      cells.className = 'cells';
      cells.style.setProperty('--cell-color', track.color);
      for (let step = 0; step < store.length; step++) {
        const cell = document.createElement('div');
        cell.className = 'cell';
        cell.dataset.step = String(step);
        if (step % 4 === 0) cell.classList.add('beat');
        if (step % 16 === 0) cell.classList.add('bar');
        if (track.steps[step]) cell.classList.add('on');
        cell.addEventListener('pointerdown', () => {
          store.toggleStep(track.id, step);
          if (track.steps[step]) engine.previewDrum(track.voice);
        });
        cells.append(cell);
      }
      row.append(cells);
    } else {
      const hint = document.createElement('div');
      hint.className = 'cells';
      const label = document.createElement('div');
      label.className = 'empty-hint';
      label.textContent = `${track.notes.length} нот — редактируется в piano roll ниже`;
      label.style.padding = '6px 12px';
      label.style.cursor = 'pointer';
      label.addEventListener('click', () => store.select(track.id));
      hint.append(label);
      row.append(hint);
    }

    return row;
  }

  let currentStep = -1;

  function positionPlayhead(step: number): void {
    if (step < 0) {
      playhead.classList.remove('live');
      return;
    }
    playhead.classList.add('live');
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
  const element = document.createElement('b');
  element.textContent = text;
  return element;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.className = 'mini';
  element.textContent = label;
  element.addEventListener('click', onClick);
  return element;
}

/** Выпадающий список вариантов для добавления дорожки. */
function addPicker(label: string, options: { value: string; label: string }[], onPick: (value: string) => void): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'field';
  const caption = document.createElement('span');
  caption.textContent = label;
  const select = document.createElement('select');
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'выберите…';
  select.append(placeholder);
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option.value;
    element.textContent = option.label;
    select.append(element);
  }
  select.addEventListener('change', () => {
    if (!select.value) return;
    onPick(select.value);
    select.value = '';
  });
  wrap.append(caption, select);
  return wrap;
}

export { isInstrument };
