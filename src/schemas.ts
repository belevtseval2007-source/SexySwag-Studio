// src/schemas.ts
import { z } from "zod";
import { migrateProject, CURRENT_SCHEMA_VERSION } from "./migrations";

export const SynthParamsSchema = z.object({
  osc: z.enum(["sine", "square", "sawtooth", "triangle"]).default("sawtooth"),
  osc2: z.enum(["sine", "square", "sawtooth", "triangle"]).default("square"),
  detune: z.number().min(-100).max(100).default(8),
  attack: z.number().min(0.001).max(10).default(0.01),
  decay: z.number().min(0.001).max(10).default(0.18),
  sustain: z.number().min(0).max(1).default(0.6),
  release: z.number().min(0.02).max(10).default(0.25),
  cutoff: z.number().min(20).max(20000).default(3200),
  resonance: z.number().min(0.1).max(30).default(4),
  octave: z.number().int().min(-4).max(4).default(0),
});

export const NoteSchema = z.object({
  step: z.number().int().min(0),
  pitch: z.number().int().min(0).max(127),
  length: z.number().int().min(1),
  velocity: z.number().min(0).max(1).default(0.9),
});

export const AutomationPointSchema = z.object({
  step: z.number().int().min(0),
  value: z.number().min(0).max(1),
});

export const AutomationSchema = z
  .object({
    volume: z.array(AutomationPointSchema).optional(),
    pan: z.array(AutomationPointSchema).optional(),
    cutoff: z.array(AutomationPointSchema).optional(),
  })
  .default({});

export const VstSlotSchema = z.object({
  /** Формат плагина: VST3 или VST2 (старый формат, DLL/VST-бандл). */
  format: z.enum(["vst3", "vst2"]).default("vst3"),
  /** Путь к .vst3-бандлу или VST2-библиотеке. */
  path: z.string().min(1),
  /** TUID класса VST3 или стабильный идентификатор VST2 — защищает от подмены плагина. */
  classId: z.string().default(""),
  name: z.string().default("VST"),
  vendor: z.string().default(""),
  category: z.string().default(""),
  subCategories: z.string().default(""),
  enabled: z.boolean().default(true),
  /**
   * Тип плагина: 'effect' (вставка на сигнал дорожки) или 'instrument'
   * (VSTi: дорожка играется из MIDI, без аудио-входа). Поле необязательное —
   * определяется автоматически при загрузке, если не задано.
   */
  kind: z.enum(["effect", "instrument"]).optional(),
  /** Выбранный пресет/программа плагина (IUnitInfo), если плагин их имеет. */
  program: z
    .object({
      unitId: z.number().int(),
      programIndex: z.number().int().min(0),
    })
    .nullable()
    .default(null),
  /** Нормализованные значения параметров: ID → 0..1. */
  params: z.record(z.string(), z.number().min(0).max(1)).default({}),
  /** Сохранённое состояние плагина в Base64 (необязательно). */
  state: z.string().default(""),
});

/** Сохранённый пользователем пресет VST3/VST2-плагина в библиотеке проекта. */
export const VstPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Формат плагина, для которого сохранён пресет. */
  format: z.enum(["vst3", "vst2"]).default("vst3"),
  /** Идентификатор плагина, для которого сохранён пресет. */
  path: z.string().min(1),
  classId: z.string().default(""),
  pluginName: z.string().default("VST3"),
  /** Выбранная программа плагина на момент сохранения (если была). */
  program: z
    .object({
      unitId: z.number().int(),
      programIndex: z.number().int().min(0),
    })
    .nullable()
    .default(null),
  params: z.record(z.string(), z.number().min(0).max(1)).default({}),
  state: z.string().default(""),
  /** Пометка «избранное» в браузере пресетов проекта. */
  favorite: z.boolean().default(false),
});

export const TrackEffectsSchema = z
  .object({
    reverb: z
      .object({
        enabled: z.boolean().default(false),
        mix: z.number().min(0).max(1).default(0.2),
      })
      .default({ enabled: false, mix: 0.2 }),
    delay: z
      .object({
        enabled: z.boolean().default(false),
        mix: z.number().min(0).max(1).default(0.2),
        time: z.number().min(0.01).max(2).default(0.3),
        feedback: z.number().min(0).max(0.95).default(0.3),
      })
      .default({ enabled: false, mix: 0.2, time: 0.3, feedback: 0.3 }),
    compressor: z
      .object({
        enabled: z.boolean().default(false),
      })
      .default({ enabled: false }),
  })
  .default({
    reverb: { enabled: false, mix: 0.2 },
    delay: { enabled: false, mix: 0.2, time: 0.3, feedback: 0.3 },
    compressor: { enabled: false },
  });

// --- Схемы дорожек (Discriminated Union) ---

const TrackBaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).default("Дорожка"),
  volume: z.number().min(0).max(1).default(0.8),
  pan: z.number().min(-1).max(1).default(0),
  mute: z.boolean().default(false),
  solo: z.boolean().default(false),
  color: z.string().default("#7c5cff"),
  automation: AutomationSchema,
  effects: TrackEffectsSchema,
  /** ID групповой шины, в которую маршрутизируется дорожка (null — сразу в мастер). */
  groupId: z.string().nullable().default(null),
  /** VST3-эффект в разрыве дорожки; применяется при экспорте WAV. */
  vst: VstSlotSchema.nullable().default(null),
});

export const DrumVoiceSchema = z.enum([
  "kick",
  "snare",
  "clap",
  "hihat",
  "openhat",
  "tom",
  "rim",
  "cowbell",
]);

export const DrumTrackSchema = TrackBaseSchema.extend({
  kind: z.literal("drum"),
  voice: DrumVoiceSchema.default("kick"),
  steps: z.array(z.boolean()).default([]),
});

export const InstrumentTrackSchema = TrackBaseSchema.extend({
  kind: z.literal("instrument"),
  params: SynthParamsSchema,
  notes: z.array(NoteSchema).default([]),
});

export const SamplerTrackSchema = TrackBaseSchema.extend({
  kind: z.literal("sampler"),
  sampleId: z.string().default(""),
  sampleName: z.string().default("Unknown"),
  notes: z.array(NoteSchema).default([]),
});

export const BeatTrackSchema = TrackBaseSchema.extend({
  kind: z.literal("beat"),
  sampleId: z.string().default(""),
  sampleName: z.string().default("Unknown"),
  /** Зацикливать готовый бит на всю длительность воспроизведения. */
  loop: z.boolean().default(true),
  /** Шаг таймлайна, с которого начинается воспроизведение бита (0 — начало). */
  startStep: z.number().int().min(0).max(4096).default(0),
});

/** Клип аудиодорожки (запись голоса или другого аудио) на таймлайне. */
export const AudioClipSchema = z.object({
  id: z.string().min(1),
  sampleId: z.string().min(1),
  sampleName: z.string().default("Аудио"),
  /** Позиция начала клипа на таймлайне в шагах (может быть дробной). */
  startStep: z.number().min(0).max(4096).default(0),
  /** Смещение начала воспроизведения внутри сэмпла в шагах. */
  offsetSteps: z.number().min(0).default(0),
  /** Длительность звучащей части клипа в шагах. */
  lengthSteps: z.number().min(0.01).max(4096).default(16),
});

export const AudioTrackSchema = TrackBaseSchema.extend({
  kind: z.literal("audio"),
  clips: z.array(AudioClipSchema).default([]),
});

export const TrackSchema = z.discriminatedUnion("kind", [
  DrumTrackSchema,
  InstrumentTrackSchema,
  SamplerTrackSchema,
  BeatTrackSchema,
  AudioTrackSchema,
]);

// --- Схемы Паттернов и Сцен ---

export const PatternSchema = z.object({
  id: z.string().min(1),
  name: z.string().default("Паттерн"),
  length: z.number().int().min(1).default(16),
  tracks: z.array(TrackSchema).default([]),
});

export const SceneSchema = z.object({
  id: z.string().min(1),
  name: z.string().default("Сцена"),
  sequence: z.array(z.string()).default([]),
});

// --- Групповые шины (группы) ---

export const GroupBusSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).default("Группа"),
  color: z.string().default("#4dc9ff"),
  /** Родительская группа (ID) или null — группа идёт напрямую в мастер. */
  parentId: z.string().nullable().default(null),
  volume: z.number().min(0).max(1).default(0.8),
  pan: z.number().min(-1).max(1).default(0),
  mute: z.boolean().default(false),
  /** VST3-эффект на групповой шине (обрабатывает сумму дорожек группы). */
  vst: VstSlotSchema.nullable().default(null),
});

// --- Главная схема проекта ---

export const ProjectSchema = z.object({
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  name: z.string().default("Без названия"),
  bpm: z.number().min(40).max(240).default(120),
  swing: z.number().min(0).max(0.5).default(0),
  master: z.number().min(0).max(1).default(0.9),
  /** VST3-эффект на мастер-шине (обрабатывает итоговый микс). */
  masterVst: VstSlotSchema.nullable().default(null),
  /** Групповые шины: дорожки могут маршрутизироваться в группу, у группы свой VST3-слот. */
  groups: z.array(GroupBusSchema).default([]),
  /** Библиотека пользовательских VST-пресетов проекта. */
  vstPresets: z.array(VstPresetSchema).default([]),
  patterns: z.array(PatternSchema).min(1),
  scenes: z.array(SceneSchema).min(1),
  activePatternId: z.string().min(1),
  activeSceneId: z.string().min(1),

  // Хранилище сэмплов внутри JSON (Base64)
  samples: z.record(z.string(), z.string()).default({}),
});

export type ParsedProject = z.infer<typeof ProjectSchema>;

// --- Функция для безопасного парсинга с миграциями ---

export function parseProject(
  raw: unknown
): { success: true; data: z.infer<typeof ProjectSchema> } | { success: false; error: string } {
  if (typeof raw !== "object" || raw === null) {
    return { success: false, error: "Данные не являются объектом JSON" };
  }

  // 1. Применяем миграции (приводим старый формат к новому)
  const migrated = migrateProject(raw);

  // 2. Валидируем через Zod
  const result = ProjectSchema.safeParse(migrated);

  if (result.success) {
    return { success: true, data: result.data };
  } else {
    const errorMsg = result.error.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ");
    return { success: false, error: `Ошибка валидации: ${errorMsg}` };
  }
}
