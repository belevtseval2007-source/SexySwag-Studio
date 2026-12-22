// Пользовательские пресеты звука дорожек. Хранятся в localStorage (не в проекте).
import { z } from "zod";
import { DrumVoiceSchema, SynthParamsSchema, TrackEffectsSchema } from "./schemas";
import { makeId, type SynthParams, type Track, type TrackEffects } from "./types";

const STORAGE_KEY = "sexyswag:presets";

const PresetBaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  volume: z.number().min(0).max(1),
  pan: z.number().min(-1).max(1),
  effects: TrackEffectsSchema,
});

const TrackPresetSchema = z.discriminatedUnion("kind", [
  PresetBaseSchema.extend({
    kind: z.literal("drum"),
    voice: DrumVoiceSchema,
  }),
  PresetBaseSchema.extend({
    kind: z.literal("instrument"),
    params: SynthParamsSchema,
  }),
  PresetBaseSchema.extend({
    kind: z.literal("sampler"),
    sampleId: z.string(),
    sampleName: z.string(),
  }),
  PresetBaseSchema.extend({
    kind: z.literal("beat"),
    sampleId: z.string(),
    sampleName: z.string(),
    loop: z.boolean(),
    startStep: z.number().int().min(0).max(4096).default(0),
  }),
]);

export type TrackPreset = z.infer<typeof TrackPresetSchema>;

type Listener = (presets: TrackPreset[]) => void;
const listeners = new Set<Listener>();

function readStorage(): TrackPreset[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: TrackPreset[] = [];
    for (const item of parsed) {
      const result = TrackPresetSchema.safeParse(item);
      if (result.success) valid.push(result.data);
    }
    return valid;
  } catch {
    return [];
  }
}

let presets: TrackPreset[] = readStorage();

function writeStorage(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // localStorage может быть недоступен — пресеты остаются в памяти.
  }
  for (const listener of listeners) listener(presets);
}

function cloneEffects(effects: TrackEffects): TrackEffects {
  return JSON.parse(JSON.stringify(effects)) as TrackEffects;
}

/** Собирает пресет из текущих настроек дорожки. */
export function presetFromTrack(track: Track, name: string): TrackPreset | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const base = {
    id: makeId(),
    name: trimmed,
    volume: track.volume,
    pan: track.pan,
    effects: cloneEffects(track.effects),
  };

  if (track.kind === "drum") {
    return { ...base, kind: "drum", voice: track.voice };
  }
  if (track.kind === "instrument") {
    return {
      ...base,
      kind: "instrument",
      params: JSON.parse(JSON.stringify(track.params)) as SynthParams,
    };
  }
  if (track.kind === "beat") {
    return {
      ...base,
      kind: "beat",
      sampleId: track.sampleId,
      sampleName: track.sampleName,
      loop: track.loop,
      startStep: track.startStep,
    };
  }
  if (track.kind === "audio") return null;
  return {
    ...base,
    kind: "sampler",
    sampleId: track.sampleId,
    sampleName: track.sampleName,
  };
}

/** Возвращает все пресеты или только для указанного типа дорожки. */
export function getPresets(kind?: Track["kind"]): TrackPreset[] {
  return kind ? presets.filter((preset) => preset.kind === kind) : presets.slice();
}

export function savePreset(preset: TrackPreset): TrackPreset {
  presets = [...presets, preset];
  writeStorage();
  return preset;
}

export function deletePreset(id: string): void {
  const next = presets.filter((preset) => preset.id !== id);
  if (next.length === presets.length) return;
  presets = next;
  writeStorage();
}

export function subscribePresets(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const PRESETS_EXPORT_VERSION = 1;

export interface PresetImportResult {
  imported: number;
  skipped: number;
  error?: string;
}

/** Сериализует все пользовательские пресеты в JSON для экспорта. */
export function exportPresetsJson(): string {
  return JSON.stringify({ version: PRESETS_EXPORT_VERSION, presets }, null, 2);
}

/**
 * Импортирует пресеты из JSON (массив или объект { version, presets }).
 * Некорректные записи и пресеты с уже существующим id пропускаются.
 */
export function importPresetsJson(raw: string): PresetImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { imported: 0, skipped: 0, error: "Файл не является корректным JSON" };
  }

  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { presets?: unknown }).presets)
  ) {
    items = (parsed as { presets: unknown[] }).presets;
  } else {
    return {
      imported: 0,
      skipped: 0,
      error: "Ожидается массив пресетов или объект с полем presets",
    };
  }

  let imported = 0;
  let skipped = 0;
  const existingIds = new Set(presets.map((preset) => preset.id));
  const next = presets.slice();

  for (const item of items) {
    let candidate = item;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const id = (candidate as { id?: unknown }).id;
      if (typeof id !== "string" || !id) {
        candidate = { ...(candidate as Record<string, unknown>), id: makeId() };
      }
    }
    const result = TrackPresetSchema.safeParse(candidate);
    if (!result.success || existingIds.has(result.data.id)) {
      skipped++;
      continue;
    }
    existingIds.add(result.data.id);
    next.push(result.data);
    imported++;
  }

  if (imported > 0) {
    presets = next;
    writeStorage();
  }
  return { imported, skipped };
}
