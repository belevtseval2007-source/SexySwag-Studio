// src/migrations.ts
// Здесь описаны функции, которые обновляют структуру проекта с одной версии на другую.

/** Текущая актуальная версия проекта. */
export const CURRENT_SCHEMA_VERSION = 2;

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

  // В будущем здесь будут новые миграции:
  // if (version === 2) {
  //   project = migrateFrom2To3(project);
  //   version = 3;
  // }

  return project;
}