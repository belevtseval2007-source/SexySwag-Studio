// Общие константы и расчёты позиции на таймлайне арранжера.

/** Длина сетки таймлайна в шагах (отрисовывается целиком). */
export const TIMELINE_STEPS = 8192;

/** Сколько секунд откатывается старт после остановки записи пробелом. */
export const RECORD_REWIND_SECONDS = 3;

/** Длительность одного шага при заданном BPM (без импорта аудиомодулей). */
export function timelineStepSeconds(bpm: number): number {
  return 60 / Math.max(1, bpm) / 4;
}

/** Ограничивает позицию таймлайна допустимыми шагами. */
export function clampTimelineStep(step: number): number {
  if (!Number.isFinite(step)) return 0;
  return Math.max(0, Math.min(TIMELINE_STEPS - 1, step));
}

/** Переводит X курсора в позицию таймлайна (шаг, с округлением до 0.01). */
export function timelineStepAtX(clientX: number, gridLeft: number, stepWidth: number): number {
  const raw = (clientX - gridLeft) / stepWidth;
  return clampTimelineStep(Math.round(raw * 100) / 100);
}

/**
 * Позиция, с которой нужно продолжить после остановки записи:
 * на `seconds` секунд раньше момента остановки (не раньше начала).
 */
export function rewindStartStep(
  stopStep: number,
  bpm: number,
  seconds = RECORD_REWIND_SECONDS
): number {
  const sd = timelineStepSeconds(bpm);
  return clampTimelineStep(Math.max(0, stopStep - seconds / sd));
}
