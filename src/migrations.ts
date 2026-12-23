// src/migrations.ts
// Здесь описаны функции, которые обновляют структуру проекта с одной версии на другую.

/** Текущая актуальная версия проекта. */
export const CURRENT_SCHEMA_VERSION = 13;

type RawRecord = Record<string, unknown>;

/** Миграция с версии 1 на версию 2: добавляем поле `samples` и фиксируем схему. */
function migrateFrom1To2(oldProject: RawRecord): RawRecord {
  const newProject = { ...oldProject };

  if (!newProject.samples) {
    newProject.samples = {};
  }

  newProject.schemaVersion = 2;
  return newProject;
}

/** Миграция с версии 2 на версию 3: у дорожек появляется поле `vst`. */
function migrateFrom2To3(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: unknown) => {
      if (!pattern || typeof pattern !== "object") return pattern;
      const record = pattern as RawRecord;
      if (!Array.isArray(record.tracks)) return pattern;
      return {
        ...record,
        tracks: record.tracks.map((track: unknown) =>
          track && typeof track === "object"
            ? { ...(track as RawRecord), vst: (track as RawRecord).vst ?? null }
            : track
        ),
      };
    });
  }

  project.schemaVersion = 3;
  return project;
}

/**
 * Миграция с версии 3 на версию 4: у VST-вставок появляются поля `kind` и `program`.
 */
function migrateFrom3To4(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: unknown) => {
      if (!pattern || typeof pattern !== "object") return pattern;
      const record = pattern as RawRecord;
      if (!Array.isArray(record.tracks)) return pattern;
      return {
        ...record,
        tracks: record.tracks.map((track: unknown) => {
          if (!track || typeof track !== "object") return track;
          const trackRecord = track as RawRecord;
          if (!trackRecord.vst || typeof trackRecord.vst !== "object") return track;
          const vst = trackRecord.vst as RawRecord;
          return {
            ...trackRecord,
            vst: {
              ...vst,
              // kind определяется автоматически при загрузке плагина.
              kind: vst.kind ?? undefined,
              program: vst.program ?? null,
            },
          };
        }),
      };
    });
  }

  project.schemaVersion = 4;
  return project;
}

/**
 * Миграция с версии 4 на версию 5: появляется VST3-слот на мастер-шине.
 */
function migrateFrom4To5(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (!project.masterVst || typeof project.masterVst !== "object") {
    project.masterVst = null;
  }

  project.schemaVersion = 5;
  return project;
}

/**
 * Миграция с версии 5 на версию 6: появляются групповые шины `groups`
 * и привязка дорожек к группе `groupId`.
 */
function migrateFrom5To6(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (!Array.isArray(project.groups)) {
    project.groups = [];
  }
  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: unknown) => {
      if (!pattern || typeof pattern !== "object") return pattern;
      const record = pattern as RawRecord;
      if (!Array.isArray(record.tracks)) return pattern;
      return {
        ...record,
        tracks: record.tracks.map((track: unknown) =>
          track && typeof track === "object"
            ? { ...(track as RawRecord), groupId: (track as RawRecord).groupId ?? null }
            : track
        ),
      };
    });
  }

  project.schemaVersion = 6;
  return project;
}

/**
 * Миграция с версии 6 на версию 7: у групп появляется родительская группа
 * `parentId` (вложенные группы; null — маршрут в мастер).
 */
function migrateFrom6To7(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (Array.isArray(project.groups)) {
    project.groups = project.groups.map((group: unknown) => {
      if (!group || typeof group !== "object") return group;
      const record = group as RawRecord;
      return { ...record, parentId: record.parentId ?? null };
    });
  } else {
    project.groups = [];
  }

  project.schemaVersion = 7;
  return project;
}

/**
 * Миграция с версии 7 на версию 8: появляется тип дорожки `beat` —
 * готовый бит (аудиофайл), который играет с начала воспроизведения.
 * Старые дорожки не меняются, достаточно поднять версию схемы.
 */
function migrateFrom7To8(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };
  project.schemaVersion = 8;
  return project;
}

/**
 * Миграция с версии 8 на версию 9: у дорожки готового бита появляется
 * позиция на таймлайне `startStep` (0 — начало воспроизведения).
 */
function migrateFrom8To9(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };

  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: unknown) => {
      if (!pattern || typeof pattern !== "object") return pattern;
      const record = pattern as RawRecord;
      if (!Array.isArray(record.tracks)) return pattern;
      return {
        ...record,
        tracks: record.tracks.map((track: unknown) => {
          if (!track || typeof track !== "object") return track;
          const trackRecord = track as RawRecord;
          if (trackRecord.kind !== "beat") return track;
          const startStep =
            typeof trackRecord.startStep === "number" && Number.isFinite(trackRecord.startStep)
              ? Math.max(0, Math.floor(trackRecord.startStep))
              : 0;
          return { ...trackRecord, startStep };
        }),
      };
    });
  }

  project.schemaVersion = 9;
  return project;
}

/**
 * Миграция с версии 9 на версию 10: появляется тип дорожки `audio` —
 * аудиодорожка с клипами (запись голоса, нарезка и перемещение).
 * Старые дорожки не меняются, достаточно поднять версию схемы.
 */
function migrateFrom9To10(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };
  project.schemaVersion = 10;
  return project;
}

/**
 * Миграция с версии 10 на версию 11: появляется библиотека пользовательских
 * VST-пресетов проекта `vstPresets`.
 */
function migrateFrom10To11(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };
  if (!Array.isArray(project.vstPresets)) {
    project.vstPresets = [];
  }
  project.schemaVersion = 11;
  return project;
}

/**
 * Миграция с версии 11 на версию 12: у VST-пресетов проекта появляется
 * пометка «избранное» `favorite`.
 */
function migrateFrom11To12(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };
  if (Array.isArray(project.vstPresets)) {
    project.vstPresets = project.vstPresets.map((preset: unknown) => {
      if (!preset || typeof preset !== "object") return preset;
      const record = preset as RawRecord;
      return { ...record, favorite: record.favorite === true };
    });
  } else {
    project.vstPresets = [];
  }
  project.schemaVersion = 12;
  return project;
}

function withDefaultVstFormat(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as RawRecord;
  return { ...record, format: record.format === "vst2" ? "vst2" : "vst3" };
}

/**
 * Миграция с версии 12 на версию 13: поддержка VST2. У всех VST-слотов
 * и пресетов появляется поле `format` (старые слоты — "vst3").
 */
function migrateFrom12To13(oldProject: RawRecord): RawRecord {
  const project = { ...oldProject };
  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: unknown) => {
      if (!pattern || typeof pattern !== "object") return pattern;
      const record = pattern as RawRecord;
      if (!Array.isArray(record.tracks)) return pattern;
      return {
        ...record,
        tracks: record.tracks.map((track: unknown) => {
          if (!track || typeof track !== "object") return track;
          const trackRecord = track as RawRecord;
          if (!trackRecord.vst || typeof trackRecord.vst !== "object") return track;
          return { ...trackRecord, vst: withDefaultVstFormat(trackRecord.vst) };
        }),
      };
    });
  }
  if (project.masterVst && typeof project.masterVst === "object") {
    project.masterVst = withDefaultVstFormat(project.masterVst);
  }
  if (Array.isArray(project.groups)) {
    project.groups = project.groups.map((group: unknown) => {
      if (!group || typeof group !== "object") return group;
      const record = group as RawRecord;
      if (!record.vst || typeof record.vst !== "object") return group;
      return { ...record, vst: withDefaultVstFormat(record.vst) };
    });
  }
  if (Array.isArray(project.vstPresets)) {
    project.vstPresets = project.vstPresets.map((preset: unknown) => {
      if (!preset || typeof preset !== "object") return preset;
      return withDefaultVstFormat(preset);
    });
  } else {
    project.vstPresets = [];
  }
  project.schemaVersion = 13;
  return project;
}

/**
 * Главная функция миграции.
 * Принимает любой объект (из JSON) и возвращает объект актуальной версии.
 */
export function migrateProject(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;

  let project = { ...(raw as RawRecord) };
  let version = typeof project.schemaVersion === "number" ? project.schemaVersion : 1;

  // Последовательно применяем миграции
  if (version === 1) {
    project = migrateFrom1To2(project);
    version = 2;
  }
  if (version === 2) {
    project = migrateFrom2To3(project);
    version = 3;
  }
  if (version === 3) {
    project = migrateFrom3To4(project);
    version = 4;
  }
  if (version === 4) {
    project = migrateFrom4To5(project);
    version = 5;
  }
  if (version === 5) {
    project = migrateFrom5To6(project);
    version = 6;
  }
  if (version === 6) {
    project = migrateFrom6To7(project);
    version = 7;
  }
  if (version === 7) {
    project = migrateFrom7To8(project);
    version = 8;
  }
  if (version === 8) {
    project = migrateFrom8To9(project);
    version = 9;
  }
  if (version === 9) {
    project = migrateFrom9To10(project);
    version = 10;
  }
  if (version === 10) {
    project = migrateFrom10To11(project);
    version = 11;
  }
  if (version === 11) {
    project = migrateFrom11To12(project);
    version = 12;
  }
  if (version === 12) {
    project = migrateFrom12To13(project);
  }

  return project;
}
