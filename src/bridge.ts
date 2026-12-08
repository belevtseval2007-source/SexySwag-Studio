// Типы для моста Electron, который preload.cjs кладёт в window.studio.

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

export type MenuCommand = 'new' | 'open' | 'save' | 'saveAs' | 'export' | 'togglePlay' | 'exportMidi' | 'importMidi';

export interface StudioBridge {
  /** Сохранить проект (принимает Uint8Array ZIP-архива). */
  saveProject(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  /** Открыть проект через системный диалог (возвращает ArrayBuffer ZIP-архива). */
  openProject(): Promise<OpenResult>;
  exportWav(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  openSample(): Promise<SampleResult>;
  exportMidi(bytes: Uint8Array, suggestedName?: string): Promise<SaveResult>;
  importMidi(): Promise<MidiImportResult>;
  onMenu(callback: (command: MenuCommand) => void): void;
}

export interface WavSelftest {
  /** Первые 4 байта файла — должны быть «RIFF». */
  header: string;
  size: number;
  sampleRate: number;
  seconds: number;
  /** Проверка «сериализовали → прочитали»: данные не должны потеряться. */
  roundTrip: { ok: boolean; tracks: number; notes: number; steps: number };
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