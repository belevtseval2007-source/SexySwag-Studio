// Модель данных проекта. Всё сериализуется в JSON, поэтому здесь только данные без логики.

export type DrumVoice = 'kick' | 'snare' | 'clap' | 'hihat' | 'openhat' | 'tom' | 'rim' | 'cowbell';
export type OscType = 'sine' | 'square' | 'sawtooth' | 'triangle';

export interface SynthParams {
  osc: OscType;
  osc2: OscType;
  detune: number;
  attack: number;
  decay: number;
  sustain: number;
  release: number;
  cutoff: number;
  resonance: number;
  octave: number;
}

export interface Note {
  step: number;
  pitch: number;
  length: number;
  velocity: number;
}

export interface AutomationPoint {
  step: number;
  value: number; // 0..1
}

export type AutomationParam = 'volume' | 'pan' | 'cutoff';

interface TrackBase {
  id: string;
  name: string;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  color: string;
  automation: Partial<Record<AutomationParam, AutomationPoint[]>>;
}

export interface DrumTrack extends TrackBase {
  kind: 'drum';
  voice: DrumVoice;
  steps: boolean[];
}

export interface InstrumentTrack extends TrackBase {
  kind: 'instrument';
  params: SynthParams;
  notes: Note[];
}

export interface SamplerTrack extends TrackBase {
  kind: 'sampler';
  sampleId: string;
  sampleName: string;
  notes: Note[]; // Сэмплер играет ноты, чтобы можно было менять питч
}

export type Track = DrumTrack | InstrumentTrack | SamplerTrack;

export interface Pattern {
  id: string;
  name: string;
  length: number;
  tracks: Track[];
}

export interface Scene {
  id: string;
  name: string;
  sequence: string[];
}

export interface Project {
  name: string;
  bpm: number;
  swing: number;
  master: number;
  patterns: Pattern[];
  scenes: Scene[];
  activePatternId: string;
  activeSceneId: string;
}

export const MIN_BPM = 40;
export const MAX_BPM = 240;
export const LENGTHS = [16, 32, 64] as const;
export const PITCH_LOW = 36;
export const PITCH_HIGH = 84;

export const DRUM_VOICES: { value: DrumVoice; label: string }[] = [
  { value: 'kick', label: 'Кик' },
  { value: 'snare', label: 'Снейр' },
  { value: 'clap', label: 'Хлопок' },
  { value: 'hihat', label: 'Хэт' },
  { value: 'openhat', label: 'Открытый хэт' },
  { value: 'tom', label: 'Том' },
  { value: 'rim', label: 'Рим' },
  { value: 'cowbell', label: 'Ковбел' },
];

export const OSC_TYPES: OscType[] = ['sine', 'square', 'sawtooth', 'triangle'];
export const TRACK_COLORS = ['#7c5cff', '#00e5a0', '#ff5c7a', '#ffb454', '#4dc9ff', '#c77dff', '#9be15d', '#ff8a3d'];

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const NOTE_NAMES = ['До', 'До#', 'Ре', 'Ре#', 'Ми', 'Фа', 'Фа#', 'Соль', 'Соль#', 'Ля', 'Ля#', 'Си'];

export function midiToName(midi: number): string {
  const name = NOTE_NAMES[midi % 12] ?? '?';
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

export function isBlackKey(midi: number): boolean {
  return [1, 3, 6, 8, 10].includes(midi % 12);
}

export function makeId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function defaultSynth(): SynthParams {
  return {
    osc: 'sawtooth',
    osc2: 'square',
    detune: 8,
    attack: 0.01,
    decay: 0.18,
    sustain: 0.6,
    release: 0.25,
    cutoff: 3200,
    resonance: 4,
    octave: 0,
  };
}

export function makeDrumTrack(name: string, voice: DrumVoice, length: number, color: string): DrumTrack {
  return {
    id: makeId(),
    kind: 'drum',
    name,
    voice,
    steps: new Array(length).fill(false),
    volume: 0.85,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
  };
}

export function makeInstrumentTrack(name: string, color: string, params?: Partial<SynthParams>): InstrumentTrack {
  return {
    id: makeId(),
    kind: 'instrument',
    name,
    notes: [],
    volume: 0.7,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
    params: { ...defaultSynth(), ...params },
  };
}

export function makeSamplerTrack(name: string, color: string, sampleId: string, sampleName: string): SamplerTrack {
  return {
    id: makeId(),
    kind: 'sampler',
    name,
    sampleId,
    sampleName,
    notes: [],
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
  };
}

export function createPattern(name: string, length: number, tracks: Track[]): Pattern {
  return { id: makeId(), name, length, tracks };
}

export function createScene(name: string, sequence: string[]): Scene {
  return { id: makeId(), name, sequence };
}

export function demoProject(): Project {
  const length = 16;
  const steps = (positions: number[]) => {
    const arr = new Array(length).fill(false);
    for (const p of positions) if (p >= 0 && p < length) arr[p] = true;
    return arr;
  };

  const kick = makeDrumTrack('Кик', 'kick', length, TRACK_COLORS[0] as string);
  kick.steps = steps([0, 7, 10]);
  const snare = makeDrumTrack('Снейр', 'snare', length, TRACK_COLORS[1] as string);
  snare.steps = steps([4, 12]);
  const hat = makeDrumTrack('Хэт', 'hihat', length, TRACK_COLORS[2] as string);
  hat.steps = steps([0, 2, 4, 6, 8, 10, 12, 14]);
  const clap = makeDrumTrack('Хлопок', 'clap', length, TRACK_COLORS[3] as string);
  clap.steps = steps([12]);

  const bass = makeInstrumentTrack('Бас', TRACK_COLORS[4] as string, {
    osc: 'sawtooth', osc2: 'sine', cutoff: 520, resonance: 8, attack: 0.005, decay: 0.2, sustain: 0.5, release: 0.15,
  });
  bass.notes = [
    { step: 0, pitch: 33, length: 3, velocity: 1 },
    { step: 6, pitch: 33, length: 2, velocity: 0.9 },
    { step: 10, pitch: 36, length: 2, velocity: 0.85 },
    { step: 14, pitch: 40, length: 2, velocity: 0.8 },
  ];

  const arp = makeInstrumentTrack('Арпеджио', TRACK_COLORS[5] as string, {
    osc: 'square', osc2: 'triangle', detune: 12, cutoff: 2600, resonance: 3, attack: 0.004, decay: 0.12, sustain: 0.25, release: 0.2,
  });
  const chord = [69, 72, 76, 79];
  arp.notes = chord.concat(chord.slice(1).reverse()).map((pitch, i) => ({ step: i * 2, pitch, length: 2, velocity: 0.7 }));

  const pad = makeInstrumentTrack('Пэд', TRACK_COLORS[6] as string, {
    osc: 'triangle', osc2: 'sawtooth', detune: 18, cutoff: 1500, resonance: 1, attack: 0.6, decay: 0.8, sustain: 0.8, release: 1.2,
  });
  pad.notes = [
    { step: 0, pitch: 57, length: 8, velocity: 0.5 }, { step: 0, pitch: 60, length: 8, velocity: 0.45 }, { step: 0, pitch: 64, length: 8, velocity: 0.45 },
    { step: 8, pitch: 53, length: 8, velocity: 0.5 }, { step: 8, pitch: 60, length: 8, velocity: 0.45 }, { step: 8, pitch: 65, length: 8, velocity: 0.45 },
  ];

  const mainPattern = createPattern('Паттерн 1', length, [kick, snare, hat, clap, bass, arp, pad]);
  const emptyScene = createScene('Сцена 1', [mainPattern.id]);

  return {
    name: 'Демо',
    bpm: 128,
    swing: 0.08,
    master: 0.9,
    patterns: [mainPattern],
    scenes: [emptyScene],
    activePatternId: mainPattern.id,
    activeSceneId: emptyScene.id,
  };
}

export function emptyProject(): Project {
  const length = 16;
  const tracks = [
    makeDrumTrack('Кик', 'kick', length, TRACK_COLORS[0] as string),
    makeInstrumentTrack('Синт', TRACK_COLORS[1] as string),
  ];
  const mainPattern = createPattern('Паттерн 1', length, tracks);
  const emptyScene = createScene('Сцена 1', [mainPattern.id]);

  return {
    name: 'Без названия', bpm: 120, swing: 0, master: 0.9,
    patterns: [mainPattern], scenes: [emptyScene],
    activePatternId: mainPattern.id, activeSceneId: emptyScene.id,
  };
}

export function sanitizeProject(raw: any): Project | null {
  if (typeof raw !== 'object' || raw === null) return null;

  if (!raw.patterns && Array.isArray(raw.tracks)) {
    const migratedLength = raw.length || 16;
    const migratedTracks: Track[] = [];
    for (const t of raw.tracks) {
      const fixed = sanitizeTrack(t, migratedLength);
      if (fixed) migratedTracks.push(fixed);
    }
    const migratedPattern = createPattern('Паттерн 1', migratedLength, migratedTracks);
    const migratedScene = createScene('Сцена 1', [migratedPattern.id]);
    raw = { ...raw, patterns: [migratedPattern], scenes: [migratedScene], activePatternId: migratedPattern.id, activeSceneId: migratedScene.id };
  }

  const base: Project = {
    name: typeof raw.name === 'string' ? raw.name : 'Импорт',
    bpm: typeof raw.bpm === 'number' ? Math.min(MAX_BPM, Math.max(MIN_BPM, raw.bpm)) : 120,
    swing: typeof raw.swing === 'number' ? Math.min(0.5, Math.max(0, raw.swing)) : 0,
    master: typeof raw.master === 'number' ? Math.min(1, Math.max(0, raw.master)) : 0.9,
    patterns: [], scenes: [], activePatternId: '', activeSceneId: '',
  };

  if (Array.isArray(raw.patterns)) {
    for (const p of raw.patterns) {
      if (typeof p !== 'object' || !p) continue;
      const pLength = LENGTHS.includes(p.length) ? p.length : 16;
      const fixedTracks: Track[] = [];
      if (Array.isArray(p.tracks)) {
        for (const t of p.tracks) {
          const fixed = sanitizeTrack(t, pLength);
          if (fixed) fixedTracks.push(fixed);
        }
      }
      base.patterns.push({ id: p.id || makeId(), name: p.name || 'Паттерн', length: pLength, tracks: fixedTracks });
    }
  }

  if (Array.isArray(raw.scenes)) {
    for (const s of raw.scenes) {
      if (typeof s !== 'object' || !s) continue;
      const seq = Array.isArray(s.sequence) ? s.sequence.filter((id: any) => typeof id === 'string') : [];
      base.scenes.push({ id: s.id || makeId(), name: s.name || 'Сцена', sequence: seq });
    }
  }

  if (base.patterns.length === 0) return null;
  if (base.scenes.length === 0) base.scenes.push(createScene('Сцена 1', [base.patterns[0]!.id]));

  base.activePatternId = base.patterns.find((p) => p.id === raw.activePatternId)?.id || base.patterns[0]!.id;
  base.activeSceneId = base.scenes.find((s) => s.id === raw.activeSceneId)?.id || base.scenes[0]!.id;

  return base;
}

function sanitizeTrack(raw: unknown, length: number): Track | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as any;

  // Сохраняем автоматизацию при загрузке
  const automation: Partial<Record<AutomationParam, AutomationPoint[]>> = {};
  if (value.automation && typeof value.automation === 'object') {
    for (const key of ['volume', 'pan', 'cutoff'] as AutomationParam[]) {
      if (Array.isArray(value.automation[key])) {
        automation[key] = value.automation[key]
          .filter((p: any) => p && typeof p.step === 'number' && typeof p.value === 'number')
          .map((p: any) => ({
            step: Math.max(0, Math.round(p.step)),
            value: clamp01(p.value, 0.5),
          }))
          .sort((a: any, b: any) => a.step - b.step);
      }
    }
  }

  const common = {
    id: typeof value.id === 'string' ? value.id : makeId(),
    name: typeof value.name === 'string' ? value.name : 'Дорожка',
    volume: clamp01(value.volume, 0.8),
    pan: clamp1(value.pan, 0),
    mute: Boolean(value.mute),
    solo: Boolean(value.solo),
    color: typeof value.color === 'string' ? value.color : (TRACK_COLORS[0] as string),
    automation,
  };

  if (value.kind === 'drum') {
    const steps = new Array(length).fill(false);
    if (Array.isArray(value.steps)) {
      for (let i = 0; i < length; i++) steps[i] = Boolean(value.steps[i]);
    }
    const voice = DRUM_VOICES.some((v) => v.value === value.voice) ? value.voice : 'kick';
    return { ...common, kind: 'drum', voice, steps };
  }

  if (value.kind === 'instrument' || value.kind === 'sampler') {
    const notes = Array.isArray(value.notes)
      ? value.notes.filter((n: any) => n && typeof n.step === 'number' && typeof n.pitch === 'number')
          .map((n: any) => ({
            step: Math.max(0, Math.round(n.step)),
            pitch: Math.min(PITCH_HIGH, Math.max(PITCH_LOW, Math.round(n.pitch))),
            length: Math.max(1, Math.round(n.length ?? 1)),
            velocity: clamp01(n.velocity, 1),
          }))
      : [];

    if (value.kind === 'instrument') {
      return { ...common, kind: 'instrument', notes, params: { ...defaultSynth(), ...(value.params ?? {}) } };
    } else {
      // Для сэмплера
      return {
        ...common,
        kind: 'sampler',
        notes,
        sampleId: typeof value.sampleId === 'string' ? value.sampleId : '',
        sampleName: typeof value.sampleName === 'string' ? value.sampleName : 'Unknown Sample',
      };
    }
  }

  return null;
}

function clamp01(value: unknown, fallback: number): number {
  return typeof value === 'number' ? Math.min(1, Math.max(0, value)) : fallback;
}
function clamp1(value: unknown, fallback: number): number {
  return typeof value === 'number' ? Math.min(1, Math.max(-1, value)) : fallback;
}