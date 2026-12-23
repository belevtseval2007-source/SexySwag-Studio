// Типы для моста Electron, который preload.cjs кладёт в window.studio.
import type { VstFormat, VstParameterInfo, VstPluginInfo, VstScanError } from "./types";

export interface SaveResult {
  saved: boolean;
  filePath?: string;
}

export interface OpenResult {
  canceled: boolean;
  filePath?: string;
  /** Теперь возвращается ArrayBuffer (ZIP-архив), а не строка JSON. */
  data?: ArrayBuffer;
  error?: string;
}

export interface SampleResult {
  canceled: boolean;
  data?: string;
  name?: string;
  error?: string;
}

export interface MidiImportResult {
  canceled: boolean;
  data?: ArrayBuffer;
  error?: string;
}

export type MenuCommand =
  | "new"
  | "open"
  | "save"
  | "saveAs"
  | "export"
  | "togglePlay"
  | "exportMidi"
  | "importMidi"
  | "addBeat";

export interface VstScanResult {
  ok: boolean;
  plugins: VstPluginInfo[];
  errors: VstScanError[];
  error?: string;
}

export interface VstDirectoryResult {
  canceled: boolean;
  path?: string;
}

export interface VstParametersRequest {
  /** Формат плагина; по умолчанию VST3. */
  format?: VstFormat;
  pluginPath: string;
  classId: string;
  sampleRate: number;
  state?: string;
  params?: Record<string, number>;
  /** Выбранный пресет/программа (unitId + programIndex из VstProgram). */
  program?: { unitId: number; programIndex: number } | null;
}

export interface VstParametersResult {
  ok: boolean;
  parameters?: VstParameterInfo[];
  error?: string;
}

export interface VstProcessRequest extends VstParametersRequest {
  bpm: number;
  /** Стерео-пары: [left, right]. */
  channels: Float32Array[];
}

export interface VstProcessResult {
  ok: boolean;
  channels?: Float32Array[];
  latencySamples?: number;
  error?: string;
}

export interface VstStateResult {
  ok: boolean;
  state?: string;
  error?: string;
}

/** Инструментальный VSTi-рендер: только MIDI-события, без аудио-входа. */
export interface VstInstrumentRequest extends VstParametersRequest {
  /** Длина выходного буфера в сэмплах. */
  length: number;
  /** MIDI-события в возрастающем порядке по offset (сэмплы). */
  events: VstMidiEvent[];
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

export interface VstDescribeResult {
  ok: boolean;
  kind?: "effect" | "instrument";
  name?: string;
  vendor?: string;
  version?: string;
  category?: string;
  subCategories?: string;
  classId?: string;
  numAudioInputs?: number;
  numAudioOutputs?: number;
  numMidiInputs?: number;
  hasController?: boolean;
  error?: string;
}

export interface VstProgram {
  unitId: number;
  listId: number;
  programIndex: number;
  name: string;
}

export interface VstProgramsResult {
  ok: boolean;
  programs?: VstProgram[];
  hasPrograms?: boolean;
  error?: string;
}

/** Realtime-стриминг VST3: постоянная сессия плагина в хосте. */
export interface VstStreamOpenRequest extends VstParametersRequest {
  mode: "effect" | "instrument";
  /** Размер аудиоблока в сэмплах (не больше 512). */
  blockSize?: number;
  /** Темп проекта для timeInfo плагинов (VST2). */
  bpm?: number;
}

export interface VstStreamOpenResult {
  ok: boolean;
  streamId?: number;
  kind?: "effect" | "instrument";
  blockSize?: number;
  latencySamples?: number;
  error?: string;
}

/** MIDI-событие в блоке потока; sampleOffset — сэмпл внутри блока. */
export type VstStreamEvent =
  | { type: "noteOn"; note: number; velocity: number; channel?: number; sampleOffset: number }
  | { type: "noteOff"; note: number; velocity?: number; channel?: number; sampleOffset: number }
  | {
      type: "controller";
      controllerNumber: number;
      controllerValue: number;
      channel?: number;
      sampleOffset: number;
    }
  | { type: "pitchBend"; value: number; channel?: number; sampleOffset: number };

export interface VstStreamProcessRequest {
  streamId: number;
  format?: VstFormat;
  numSamples: number;
  /** Входные каналы (для эффекта): [L, R]. Для инструмента не передаются. */
  channels?: Float32Array[];
  events?: VstStreamEvent[];
}

export interface VstStreamProcessResult {
  ok: boolean;
  channels?: Float32Array[];
  error?: string;
}

export interface VstStreamConfigureRequest {
  streamId: number;
  format?: VstFormat;
  params?: Record<string, number>;
  program?: { unitId: number; programIndex: number } | null;
}

export interface VstStreamConfigureResult {
  ok: boolean;
  error?: string;
}

export interface VstApi {
  scan(extraDirs?: string[]): Promise<VstScanResult>;
  chooseDirectory(): Promise<VstDirectoryResult>;
  describe(request: VstParametersRequest): Promise<VstDescribeResult>;
  programs(request: VstParametersRequest): Promise<VstProgramsResult>;
  parameters(request: VstParametersRequest): Promise<VstParametersResult>;
  state(request: VstParametersRequest): Promise<VstStateResult>;
  process(request: VstProcessRequest): Promise<VstProcessResult>;
  instrument(request: VstInstrumentRequest): Promise<VstProcessResult>;
  streamOpen(request: VstStreamOpenRequest): Promise<VstStreamOpenResult>;
  streamProcess(request: VstStreamProcessRequest): Promise<VstStreamProcessResult>;
  streamConfigure(request: VstStreamConfigureRequest): Promise<VstStreamConfigureResult>;
  streamClose(request: {
    streamId: number;
    format?: VstFormat;
  }): Promise<{ ok: boolean; error?: string }>;
}

export interface StudioBridge {
  /** Сохранить проект (принимает Uint8Array ZIP-архива). */
  saveProject(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  /** Открыть проект через системный диалог (возвращает ArrayBuffer ZIP-архива). */
  openProject(): Promise<OpenResult>;
  exportWav(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  openSample(): Promise<SampleResult>;
  openBeat(): Promise<SampleResult>;
  exportMidi(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  importMidi(): Promise<MidiImportResult>;
  onMenu(callback: (command: MenuCommand) => void): void;
  /** VST3-хостинг доступен только в Electron. */
  vst?: VstApi;
}

export interface WavSelftest {
  /** Первые 4 байта файла — должны быть «RIFF». */
  header: string;
  size: number;
  sampleRate: number;
  seconds: number;
  /** Проверка «сериализовали → прочитали»: данные не должны потеряться. */
  roundTrip: { ok: boolean; tracks: number; notes: number; steps: number };
  /** Регистрация и создание AudioWorklet-процессора VST-стриминга. */
  worklet?: boolean;
}

declare global {
  interface Window {
    /** Отсутствует, если страница открыта просто в браузере (не внутри Electron). */
    studio?: StudioBridge;
    /** Появляется только при запуске с ?selftest=1 — используется смоук-тестом. */
    __selftest?: () => Promise<WavSelftest>;
  }
}

export function bridge(): StudioBridge | null {
  return window.studio ?? null;
}
