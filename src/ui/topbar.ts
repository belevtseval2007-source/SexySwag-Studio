// Верхняя панель: транспорт, темп, свинг, длина паттерна и файловые операции.
import type { AudioEngine } from '../audio/engine';
import { store } from '../state';
import { LENGTHS, MAX_BPM, MIN_BPM } from '../types';

export interface FileActions {
  onNew(): void;
  onOpen(): void;
  onSave(): void;
  onExport(): void;
}

export interface Topbar {
  element: HTMLElement;
  /** Обновляет индикатор «такт.доля» и состояние кнопки. */
  setPosition(beat: number, playing: boolean): void;
  syncFromStore(): void;
}

export function createTopbar(engine: AudioEngine, actions: FileActions): Topbar {
  const root = document.createElement('header');
  root.className = 'topbar';

  const play = document.createElement('button');
  play.className = 'primary';
  play.textContent = '▶ Старт';

  const stop = document.createElement('button');
  stop.textContent = '■ Стоп';

  const metro = document.createElement('button');
  metro.textContent = 'Метроном';
  metro.title = 'Клик метронома на каждую долю';

  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'project-name';
  name.value = store.project.name;
  name.title = 'Название проекта';

  const bpm = document.createElement('input');
  bpm.type = 'number';
  bpm.className = 'bpm';
  bpm.min = String(MIN_BPM);
  bpm.max = String(MAX_BPM);
  bpm.value = String(store.project.bpm);

  const swing = range(0, 0.5, 0.01, store.project.swing);
  const master = range(0, 1, 0.01, store.project.master);

  const length = document.createElement('select');
  for (const value of LENGTHS) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = `${value} шагов`;
    length.appendChild(option);
  }
  length.value = String(store.project.length);

  const position = document.createElement('div');
  position.className = 'position';
  position.textContent = '1.1 · —';

  const newBtn = button('Новый', actions.onNew);
  const openBtn = button('Открыть', actions.onOpen);
  const saveBtn = button('Сохранить', actions.onSave);
  const exportBtn = button('Экспорт WAV', actions.onExport);
  exportBtn.title = 'Рендер 4 повторов паттерна в WAV';

  const brand = document.createElement('div');
  brand.className = 'brand';
  brand.innerHTML = 'Sexyswag Studio<small>секвенсор на Web Audio</small>';

  play.addEventListener('click', () => {
    void engine.start();
    reflect();
  });
  stop.addEventListener('click', () => {
    engine.stop();
    reflect();
  });
  metro.addEventListener('click', () => {
    engine.metronome = !engine.metronome;
    metro.classList.toggle('on', engine.metronome);
  });
  name.addEventListener('input', () => store.setName(name.value));
  bpm.addEventListener('input', () => store.setBpm(Number(bpm.value) || store.project.bpm));
  swing.addEventListener('input', () => store.setSwing(Number(swing.value)));
  master.addEventListener('input', () => {
    store.setMaster(Number(master.value));
    engine.setMasterVolume(store.project.master);
  });
  length.addEventListener('change', () => store.setLength(Number(length.value)));

  root.append(
    brand,
    play,
    stop,
    metro,
    field('Проект', name),
    field('BPM', bpm),
    field('Свинг', swing),
    field('Длина', length),
    field('Мастер', master),
    position,
    document.createElement('div'),
  );
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  root.append(spacer, newBtn, openBtn, saveBtn, exportBtn);

  function reflect(): void {
    play.classList.toggle('on', engine.playing);
    play.textContent = engine.playing ? '❚❚ Пауза' : '▶ Старт';
  }

  function syncFromStore(): void {
    if (document.activeElement !== name) name.value = store.project.name;
    if (document.activeElement !== bpm) bpm.value = String(store.project.bpm);
    swing.value = String(store.project.swing);
    master.value = String(store.project.master);
    length.value = String(store.project.length);
    metro.classList.toggle('on', engine.metronome);
    reflect();
  }

  return {
    element: root,
    setPosition(beat, playing) {
      reflect();
      if (!playing || beat < 0) {
        position.textContent = '1.1 · —';
        return;
      }
      const bar = Math.floor(beat / 4) + 1;
      const part = (beat % 4) + 1;
      position.textContent = `${bar}.${part} · ${store.project.bpm}`;
    },
    syncFromStore,
  };
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.textContent = label;
  element.addEventListener('click', onClick);
  return element;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const wrap = document.createElement('label');
  wrap.className = 'field';
  const caption = document.createElement('span');
  caption.textContent = label;
  wrap.append(caption, control);
  return wrap;
}

function range(min: number, max: number, step: number, value: number): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.style.width = '84px';
  return input;
}
