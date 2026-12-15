// src/migrations.ts
// Здесь описаны функции, которые обновляют структуру проекта с одной версии на другую.

/** Текущая актуальная версия проекта. */
export const CURRENT_SCHEMA_VERSION = 4;

/**
 * Миграция с версии 1 на версию 2.
 * В версии 2 мы добавили поле `samples` (для хранения сэмплов в Base64)
 * и зафиксировали структуру эффектов.
 */
function migrateFrom1To2(oldProject: any): any {
  const newProject = { ...oldProject };

  // 1. Добавляем пустое поле samples, если его нет
  if (!newProject.samples) {
    newProject.samples = {};
  }

  // 2. Обновляем схемуVersion
  newProject.schemaVersion = 2;

  return newProject;
}

/**
 * Миграция с версии 2 на версию 3.
 * В версии 3 у каждой дорожки появилось необязательное поле `vst`
 * (VST3-вставка). Старые проекты получают `vst: null`.
 */
function migrateFrom2To3(oldProject: any): any {
  const project = { ...oldProject };

  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: any) => {
      if (!pattern || !Array.isArray(pattern.tracks)) return pattern;
      return {
        ...pattern,
        tracks: pattern.tracks.map((track: any) =>
          track && typeof track === 'object' ? { ...track, vst: track.vst ?? null } : track,
        ),
      };
    });
  }

  project.schemaVersion = 3;
  return project;
}

/**
 * Миграция с версии 3 на версию 4.
 * В версии 4 у VST-вставок появились поля `kind` (effect/instrument) и
 * `program` (выбранный пресет). Старые проекты получают эти поля по умолчанию.
 */
function migrateFrom3To4(oldProject: any): any {
  const project = { ...oldProject };

  if (Array.isArray(project.patterns)) {
    project.patterns = project.patterns.map((pattern: any) => {
      if (!pattern || !Array.isArray(pattern.tracks)) return pattern;
      return {
        ...pattern,
        tracks: pattern.tracks.map((track: any) => {
          if (!track || typeof track !== 'object' || !track.vst) return track;
          return {
            ...track,
            vst: {
              ...track.vst,
              // kind определяется автоматически при загрузке плагина.
              kind: track.vst.kind ?? undefined,
              program: track.vst.program ?? null,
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
 * Главная функция миграции.
 * Принимает любой объект (из JSON) и возвращает объект актуальной версии.
 */
export function migrateProject(raw: any): any {
  if (!raw || typeof raw !== 'object') return raw;

  let project = { ...raw };
  let version = typeof project.schemaVersion === 'number' ? project.schemaVersion : 1;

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

  return project;
}