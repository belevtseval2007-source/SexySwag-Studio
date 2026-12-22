// Экспорт/импорт библиотеки пользовательских VST-пресетов проекта в JSON-файл.
import { VstPresetSchema } from "./schemas";
import { makeId, type VstPreset } from "./types";

export const VST_PRESETS_EXPORT_VERSION = 1;

export interface VstPresetParseResult {
  presets: VstPreset[];
  skipped: number;
  error?: string;
}

/** Сериализует библиотеку пресетов проекта для переноса в другой проект. */
export function exportVstPresetsJson(presets: readonly VstPreset[]): string {
  return JSON.stringify({ version: VST_PRESETS_EXPORT_VERSION, presets }, null, 2);
}

/**
 * Разбирает JSON-файл с пресетами VST (объект { version, presets } или массив).
 * Некорректные записи пропускаются; отсутствующий id генерируется.
 */
export function parseVstPresetsJson(raw: string): VstPresetParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { presets: [], skipped: 0, error: "Файл не является корректным JSON" };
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
      presets: [],
      skipped: 0,
      error: "Ожидается массив пресетов или объект с полем presets",
    };
  }

  const presets: VstPreset[] = [];
  let skipped = 0;
  for (const item of items) {
    let candidate = item;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const id = (candidate as { id?: unknown }).id;
      if (typeof id !== "string" || !id) {
        candidate = { ...(candidate as Record<string, unknown>), id: makeId() };
      }
    }
    const result = VstPresetSchema.safeParse(candidate);
    if (!result.success) {
      skipped++;
      continue;
    }
    presets.push(result.data);
  }

  return { presets, skipped };
}
