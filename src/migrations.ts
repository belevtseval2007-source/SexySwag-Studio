// src/migrations.ts
// Здесь описаны функции, которые обновляют структуру проекта с одной версии на другую.

/** Текущая актуальная версия проекта. */
export const CURRENT_SCHEMA_VERSION = 7;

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
  }

  return project;
}
