// Инспектор: параметры звука выбранной дорожки.
import { store, isInstrument } from '../state';
import type { AudioEngine } from '../audio/engine';
import { OSC_TYPES, type OscType, type SynthParams } from '../types';

export interface Inspector {
  element: HTMLElement;
  render(): void;
}

export function createInspector(engine: AudioEngine): Inspector {
  const root = document.createElement('aside');
  root.className = 'inspector';

  function render(): void {
    root.replaceChildren();
    const track = store.selectedTrack;

    if (!track) {
      root.append(note('Дорожка не выбрана.'));
      return;
    }

    const heading = document.createElement('h3');
    heading.textContent = `Звук: ${track.name}`;
    root.append(heading);

    root.append(knob('Громкость', 0, 1, 0.01, track.volume, (value) => store.setVolume(track.id, value)));
    root.append(knob('Панорама', -1, 1, 0.02, track.pan, (value) => store.setPan(track.id, value)));

    if (!isInstrument(track)) {
      root.append(note('Барабанная дорожка: звук задаётся голосом ударной установки.'));
      return;
    }

    const params = track.params;
    root.append(
      twoColumns(
        selectKnob('Осциллятор', OSC_TYPES, params.osc, (value) => store.updateSynth(track.id, { osc: value as OscType })),
        selectKnob('Осциллятор 2', OSC_TYPES, params.osc2, (value) => store.updateSynth(track.id, { osc2: value as OscType })),
      ),
    );

    root.append(knob('Расстройка, центы', -50, 50, 1, params.detune, (value) => store.updateSynth(track.id, { detune: value })));
    root.append(knob('Октава', -2, 2, 1, params.octave, (value) => store.updateSynth(track.id, { octave: value })));

    root.append(
      twoColumns(
        knob('Атака, с', 0.001, 2, 0.001, params.attack, (value) => store.updateSynth(track.id, { attack: value })),
        knob('Спад, с', 0.005, 2, 0.005, params.decay, (value) => store.updateSynth(track.id, { decay: value })),
      ),
      twoColumns(
        knob('Удержание', 0, 1, 0.01, params.sustain, (value) => store.updateSynth(track.id, { sustain: value })),
        knob('Релиз, с', 0.02, 4, 0.02, params.release, (value) => store.updateSynth(track.id, { release: value })),
      ),
      knob('Срез фильтра, Гц', 80, 12000, 20, params.cutoff, (value) => store.updateSynth(track.id, { cutoff: value })),
      knob('Резонанс', 0.1, 20, 0.1, params.resonance, (value) => store.updateSynth(track.id, { resonance: value })),
    );

    root.append(presetsRow(track.id, params));
  }

  return { element: root, render };

  function presetsRow(id: string, params: SynthParams): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    wrap.style.flexWrap = 'wrap';
    const caption = document.createElement('span');
    caption.textContent = 'Пресеты:';

    const presets: { label: string; patch: Partial<SynthParams> }[] = [
      { label: 'Бас', patch: { osc: 'sawtooth', osc2: 'sine', cutoff: 500, resonance: 9, attack: 0.005, decay: 0.2, sustain: 0.5, release: 0.15, detune: 6 } },
      { label: 'Лид', patch: { osc: 'sawtooth', osc2: 'square', cutoff: 4200, resonance: 6, attack: 0.004, decay: 0.15, sustain: 0.65, release: 0.3, detune: 12 } },
      { label: 'Пэд', patch: { osc: 'triangle', osc2: 'sawtooth', cutoff: 1400, resonance: 1.5, attack: 0.6, decay: 0.9, sustain: 0.85, release: 1.4, detune: 20 } },
      { label: 'Плак', patch: { osc: 'square', osc2: 'triangle', cutoff: 1900, resonance: 3, attack: 0.01, decay: 0.3, sustain: 0.2, release: 0.4, detune: 4 } },
    ];

    for (const preset of presets) {
      const item = document.createElement('button');
      item.className = 'mini';
      item.textContent = preset.label;
      item.addEventListener('click', () => {
        store.updateSynth(id, preset.patch);
        engine.previewNote({ ...params, ...preset.patch }, 60);
      });
      wrap.append(item);
    }

    const audition = document.createElement('button');
    audition.className = 'mini';
    audition.textContent = '▶ Прослушать';
    audition.addEventListener('click', () => engine.previewNote(params, 60));
    wrap.append(caption, audition);
    return wrap;
  }
}

function knob(label: string, min: number, max: number, step: number, value: number, onChange: (value: number) => void): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'knob';

  const caption = document.createElement('label');
  const name = document.createElement('span');
  name.textContent = label;
  const readout = document.createElement('b');
  readout.textContent = format(value);
  caption.append(name, readout);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener('input', () => {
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
  onChange: (value: string) => void,
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'knob';
  const caption = document.createElement('label');
  const name = document.createElement('span');
  name.textContent = label;
  caption.append(name);

  const select = document.createElement('select');
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option;
    element.textContent = option;
    select.append(element);
  }
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));

  wrap.append(caption, select);
  return wrap;
}

function twoColumns(...items: HTMLElement[]): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'knob-row';
  wrap.append(...items);
  return wrap;
}

function note(text: string): HTMLElement {
  const element = document.createElement('p');
  element.className = 'empty-hint';
  element.style.padding = '8px 0';
  element.textContent = text;
  return element;
}

function format(value: number): string {
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2);
}
