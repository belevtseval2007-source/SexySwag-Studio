// Модель данных проекта. Типы выводятся из схем Zod (src/schemas.ts).
import { z } from "zod";
import {
  SynthParamsSchema,
  NoteSchema,
  AutomationPointSchema,
  VstSlotSchema,
  VstPresetSchema,
  DrumTrackSchema,
  InstrumentTrackSchema,
  SamplerTrackSchema,
  BeatTrackSchema,
  AudioClipSchema,
  AudioTrackSchema,
  TrackSchema,
  PatternSchema,
  SceneSchema,
  GroupBusSchema,
  ProjectSchema,
} from "./schemas";
import { CURRENT_SCHEMA_VERSION } from "./migrations";

// --- Экспорт типов, выведенных из схем Zod ---

export type SynthParams = z.infer<typeof SynthParamsSchema>;
export type Note = z.infer<typeof NoteSchema>;
export type AutomationPoint = z.infer<typeof AutomationPointSchema>;
export type VstSlot = z.infer<typeof VstSlotSchema>;
export type VstPreset = z.infer<typeof VstPresetSchema>;
export type VstFormat = "vst3" | "vst2";

export type DrumTrack = z.infer<typeof DrumTrackSchema>;
export type InstrumentTrack = z.infer<typeof InstrumentTrackSchema>;
export type SamplerTrack = z.infer<typeof SamplerTrackSchema>;
export type BeatTrack = z.infer<typeof BeatTrackSchema>;
export type AudioClip = z.infer<typeof AudioClipSchema>;
export type AudioTrack = z.infer<typeof AudioTrackSchema>;
export type Track = z.infer<typeof TrackSchema>;

export type Pattern = z.infer<typeof PatternSchema>;
export type Scene = z.infer<typeof SceneSchema>;
export type GroupBus = z.infer<typeof GroupBusSchema>;
export type Project = z.infer<typeof ProjectSchema>;

// --- Дополнительные типы ---

export type DrumVoice = "kick" | "snare" | "clap" | "hihat" | "openhat" | "tom" | "rim" | "cowbell";
export type OscType = "sine" | "square" | "sawtooth" | "triangle";
export type AutomationParam = "volume" | "pan" | "cutoff";

export interface TrackEffects {
  reverb: { enabled: boolean; mix: number };
  delay: { enabled: boolean; mix: number; time: number; feedback: number };
  compressor: { enabled: boolean };
}

/** Метаданные плагина, которые возвращает скан VST3. */
export interface VstPluginInfo {
  /** Формат плагина (по умолчанию VST3 для старых записей). */
  format?: VstFormat;
  path: string;
  name: string;
  vendor: string;
  version: string;
  category: string;
  subCategories: string;
  classId: string;
  /** Предполагаемый тип по заявленным сабкатегориям ('effect' | 'instrument'). */
  hintedKind?: "effect" | "instrument" | "unknown";
  /** Категория из манифеста библиотеки ('voice' | 'instrumental'). */
  pluginCategory?: "voice" | "instrumental";
  /** Плагин поставляется вместе с проектом (bundled). */
  bundled?: boolean;
}

export interface VstParameterInfo {
  id: number;
  title: string;
  shortTitle: string;
  units: string;
  stepCount: number;
  value: number;
  displayValue: string;
}

export interface VstScanError {
  path?: string;
  message: string;
}

export type VstMidiEvent =
  | { type: "noteOn"; note: number; velocity: number; channel?: number; offset: number }
  | { type: "noteOff"; note: number; velocity?: number; channel?: number; offset: number }
  | {
      type: "controller";
      controllerNumber: number;
      controllerValue: number;
      channel?: number;
      offset: number;
    }
  | { type: "pitchBend"; value: number; channel?: number; offset: number };

export const DEFAULT_EFFECTS: TrackEffects = {
  reverb: { enabled: false, mix: 0.2 },
  delay: { enabled: false, mix: 0.2, time: 0.3, feedback: 0.3 },
  compressor: { enabled: false },
};

// --- Константы ---

export const MIN_BPM = 40;
export const MAX_BPM = 240;
export const LENGTHS = [16, 32, 64] as const;
export const PITCH_LOW = 36; // C2
export const PITCH_HIGH = 84; // C6

export const DRUM_VOICES: { value: DrumVoice; label: string }[] = [
  { value: "kick", label: "Кик" },
  { value: "snare", label: "Снейр" },
  { value: "clap", label: "Хлопок" },
  { value: "hihat", label: "Хэт" },
  { value: "openhat", label: "Открытый хэт" },
  { value: "tom", label: "Том" },
  { value: "rim", label: "Рим" },
  { value: "cowbell", label: "Ковбел" },
];

export const OSC_TYPES: OscType[] = ["sine", "square", "sawtooth", "triangle"];
export const TRACK_COLORS = [
  "#7c5cff",
  "#00e5a0",
  "#ff5c7a",
  "#ffb454",
  "#4dc9ff",
  "#c77dff",
  "#9be15d",
  "#ff8a3d",
];

// --- Утилиты ---

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const NOTE_NAMES = [
  "До",
  "До#",
  "Ре",
  "Ре#",
  "Ми",
  "Фа",
  "Фа#",
  "Соль",
  "Соль#",
  "Ля",
  "Ля#",
  "Си",
];

export function midiToName(midi: number): string {
  const name = NOTE_NAMES[midi % 12] ?? "?";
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
    osc: "sawtooth",
    osc2: "square",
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

// --- Фабрики сущностей ---

export function makeDrumTrack(
  name: string,
  voice: DrumVoice,
  length: number,
  color: string
): DrumTrack {
  return {
    id: makeId(),
    kind: "drum",
    name,
    voice,
    steps: new Array(length).fill(false),
    volume: 0.85,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
    effects: JSON.parse(JSON.stringify(DEFAULT_EFFECTS)),
    groupId: null,
    vst: null,
  };
}

export function makeInstrumentTrack(
  name: string,
  color: string,
  params?: Partial<SynthParams>
): InstrumentTrack {
  return {
    id: makeId(),
    kind: "instrument",
    name,
    notes: [],
    volume: 0.7,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
    effects: JSON.parse(JSON.stringify(DEFAULT_EFFECTS)),
    groupId: null,
    vst: null,
    params: { ...defaultSynth(), ...params },
  };
}

export function makeSamplerTrack(
  name: string,
  color: string,
  sampleId: string,
  sampleName: string
): SamplerTrack {
  return {
    id: makeId(),
    kind: "sampler",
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
    effects: JSON.parse(JSON.stringify(DEFAULT_EFFECTS)),
    groupId: null,
    vst: null,
  };
}

export function makeBeatTrack(
  name: string,
  color: string,
  sampleId: string,
  sampleName: string,
  loop = true,
  startStep = 0
): BeatTrack {
  return {
    id: makeId(),
    kind: "beat",
    name,
    sampleId,
    sampleName,
    loop,
    startStep: Math.max(0, Math.round(startStep)),
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
    effects: JSON.parse(JSON.stringify(DEFAULT_EFFECTS)),
    groupId: null,
    vst: null,
  };
}

export function makeAudioTrack(name: string, color: string): AudioTrack {
  return {
    id: makeId(),
    kind: "audio",
    name,
    clips: [],
    volume: 0.85,
    pan: 0,
    mute: false,
    solo: false,
    color,
    automation: {},
    effects: JSON.parse(JSON.stringify(DEFAULT_EFFECTS)),
    groupId: null,
    vst: null,
  };
}

export function createPattern(name: string, length: number, tracks: Track[]): Pattern {
  return { id: makeId(), name, length, tracks };
}

export function createScene(name: string, sequence: string[]): Scene {
  return { id: makeId(), name, sequence };
}

// --- Демо-проект ---

export function demoProject(): Project {
  const length = 16;
  const steps = (positions: number[]) => {
    const arr = new Array(length).fill(false);
    for (const p of positions) if (p >= 0 && p < length) arr[p] = true;
    return arr;
  };

  const kick = makeDrumTrack("Кик", "kick", length, TRACK_COLORS[0] as string);
  kick.steps = steps([0, 7, 10]);
  const snare = makeDrumTrack("Снейр", "snare", length, TRACK_COLORS[1] as string);
  snare.steps = steps([4, 12]);
  const hat = makeDrumTrack("Хэт", "hihat", length, TRACK_COLORS[2] as string);
  hat.steps = steps([0, 2, 4, 6, 8, 10, 12, 14]);
  const clap = makeDrumTrack("Хлопок", "clap", length, TRACK_COLORS[3] as string);
  clap.steps = steps([12]);

  const bass = makeInstrumentTrack("Бас", TRACK_COLORS[4] as string, {
    osc: "sawtooth",
    osc2: "sine",
    cutoff: 520,
    resonance: 8,
    attack: 0.005,
    decay: 0.2,
    sustain: 0.5,
    release: 0.15,
  });
  bass.notes = [
    { step: 0, pitch: 33, length: 3, velocity: 1 },
    { step: 6, pitch: 33, length: 2, velocity: 0.9 },
    { step: 10, pitch: 36, length: 2, velocity: 0.85 },
    { step: 14, pitch: 40, length: 2, velocity: 0.8 },
  ];

  const arp = makeInstrumentTrack("Арпеджио", TRACK_COLORS[5] as string, {
    osc: "square",
    osc2: "triangle",
    detune: 12,
    cutoff: 2600,
    resonance: 3,
    attack: 0.004,
    decay: 0.12,
    sustain: 0.25,
    release: 0.2,
  });
  const chord = [69, 72, 76, 79];
  arp.notes = chord
    .concat(chord.slice(1).reverse())
    .map((pitch, i) => ({ step: i * 2, pitch, length: 2, velocity: 0.7 }));

  const pad = makeInstrumentTrack("Пэд", TRACK_COLORS[6] as string, {
    osc: "triangle",
    osc2: "sawtooth",
    detune: 18,
    cutoff: 1500,
    resonance: 1,
    attack: 0.6,
    decay: 0.8,
    sustain: 0.8,
    release: 1.2,
  });
  pad.notes = [
    { step: 0, pitch: 57, length: 8, velocity: 0.5 },
    { step: 0, pitch: 60, length: 8, velocity: 0.45 },
    { step: 0, pitch: 64, length: 8, velocity: 0.45 },
    { step: 8, pitch: 53, length: 8, velocity: 0.5 },
    { step: 8, pitch: 60, length: 8, velocity: 0.45 },
    { step: 8, pitch: 65, length: 8, velocity: 0.45 },
  ];

  pad.effects.reverb.enabled = true;
  pad.effects.reverb.mix = 0.4;

  const mainPattern = createPattern("Паттерн 1", length, [kick, snare, hat, clap, bass, arp, pad]);
  const emptyScene = createScene("Сцена 1", [mainPattern.id]);

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    name: "Демо",
    bpm: 128,
    swing: 0.08,
    master: 0.9,
    masterVst: null,
    groups: [],
    vstPresets: [],
    patterns: [mainPattern],
    scenes: [emptyScene],
    activePatternId: mainPattern.id,
    activeSceneId: emptyScene.id,
    samples: {}, // <-- ДОБАВЛЕНО
  };
}

export function emptyProject(): Project {
  const length = 16;
  const tracks = [
    makeDrumTrack("Кик", "kick", length, TRACK_COLORS[0] as string),
    makeInstrumentTrack("Синт", TRACK_COLORS[1] as string),
  ];
  const mainPattern = createPattern("Паттерн 1", length, tracks);
  const emptyScene = createScene("Сцена 1", [mainPattern.id]);

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    name: "Без названия",
    bpm: 120,
    swing: 0,
    master: 0.9,
    masterVst: null,
    groups: [],
    vstPresets: [],
    patterns: [mainPattern],
    scenes: [emptyScene],
    activePatternId: mainPattern.id,
    activeSceneId: emptyScene.id,
    samples: {}, // <-- ДОБАВЛЕНО
  };
}
