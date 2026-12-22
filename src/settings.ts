// Пользовательские настройки приложения (не проекта). Хранятся в localStorage.
export interface AppSettings {
  /** Размер упреждающего буфера VST-стрима в блоках (jitter buffer). */
  vstBufferBlocks: number;
  /** Предзапуск записи голоса в тактах (0 — без предзапуска). */
  recordCountInBars: number;
}

export const VST_BUFFER_MIN_BLOCKS = 1;
export const VST_BUFFER_MAX_BLOCKS = 8;
export const VST_BUFFER_DEFAULT_BLOCKS = 2;

export const RECORD_COUNT_IN_MAX_BARS = 2;
export const RECORD_COUNT_IN_DEFAULT_BARS = 1;

const STORAGE_KEY = "sexyswag:settings";

const DEFAULT_SETTINGS: AppSettings = {
  vstBufferBlocks: VST_BUFFER_DEFAULT_BLOCKS,
  recordCountInBars: RECORD_COUNT_IN_DEFAULT_BARS,
};

type Listener = (settings: AppSettings) => void;
const listeners = new Set<Listener>();

export function clampVstBufferBlocks(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return VST_BUFFER_DEFAULT_BLOCKS;
  return Math.max(VST_BUFFER_MIN_BLOCKS, Math.min(VST_BUFFER_MAX_BLOCKS, Math.round(n)));
}

export function clampRecordCountInBars(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return RECORD_COUNT_IN_DEFAULT_BARS;
  return Math.max(0, Math.min(RECORD_COUNT_IN_MAX_BARS, Math.round(n)));
}

function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      vstBufferBlocks: clampVstBufferBlocks(parsed.vstBufferBlocks ?? VST_BUFFER_DEFAULT_BLOCKS),
      recordCountInBars: clampRecordCountInBars(
        parsed.recordCountInBars ?? RECORD_COUNT_IN_DEFAULT_BARS
      ),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let current: AppSettings = loadSettings();

export function getSettings(): AppSettings {
  return current;
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  current = {
    ...current,
    ...patch,
    vstBufferBlocks: clampVstBufferBlocks(patch.vstBufferBlocks ?? current.vstBufferBlocks),
    recordCountInBars: clampRecordCountInBars(patch.recordCountInBars ?? current.recordCountInBars),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // localStorage может быть недоступен — настройки остаются в памяти.
  }
  for (const listener of listeners) listener(current);
  return current;
}

export function subscribeSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
