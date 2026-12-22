// Вспомогательные функции для готового бита (аудиодорожки kind = "beat").

/** Поддерживаемые форматы готового бита — те же, что в диалоге выбора файла. */
const BEAT_FILE_PATTERN = /\.(wav|mp3|ogg)$/i;

/** Подходит ли имя файла для готового бита (WAV/MP3/OGG). */
export function isBeatFileName(fileName: string): boolean {
  return BEAT_FILE_PATTERN.test(fileName);
}

/** Кодирует ArrayBuffer в Base64 порциями, чтобы не переполнить стек на больших файлах. */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Название дорожки из имени файла: без пути и расширения. */
export function beatTitleFromFileName(fileName: string): string {
  const base = fileName
    .replace(/^.*[\\/]/, "")
    .replace(/\.[^.]+$/, "")
    .trim();
  return base || "Бит";
}

/**
 * Длительность рендера в секундах без учёта хвоста: если готовый бит
 * длиннее обычных повторов паттерна (с учётом его startStep), экспорт
 * не должен его обрезать. `beatEnds` — моменты окончания битов в секундах.
 */
export function calculateRenderSeconds(
  patternSeconds: number,
  loops: number,
  beatEnds: number[]
): number {
  const base = patternSeconds * loops;
  const longestBeat = beatEnds.reduce((max, end) => Math.max(max, end), 0);
  return Math.max(base, longestBeat);
}
