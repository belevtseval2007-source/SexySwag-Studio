// Кеш сэмплов и воспроизведение через Web Audio API.
import type { Project } from "../types";
import { loadPersistedSamples, persistSample } from "./sample-storage";

// В оперативной памяти храним декодированные AudioBuffer
const bufferCache = new Map<string, AudioBuffer>();
// Кэш исходных Base64-строк (нужен для сохранения в проект)
const base64Cache = new Map<string, string>();

/** ID всех сэмплов, на которые ссылаются дорожки проекта. */
export function collectProjectSampleIds(project: Project): string[] {
  const ids = new Set<string>();
  for (const pattern of project.patterns) {
    for (const track of pattern.tracks) {
      if ((track.kind === "sampler" || track.kind === "beat") && track.sampleId) {
        ids.add(track.sampleId);
      } else if (track.kind === "audio") {
        for (const clip of track.clips) {
          if (clip.sampleId) ids.add(clip.sampleId);
        }
      }
    }
  }
  return [...ids];
}

/**
 * Загружает base64 в AudioBuffer и кеширует его.
 * Если сэмпл уже загружен, возвращает его из кеша.
 */
export async function loadSample(
  ctx: BaseAudioContext,
  sampleId: string,
  base64: string
): Promise<AudioBuffer | null> {
  if (bufferCache.has(sampleId)) return bufferCache.get(sampleId)!;

  try {
    // Сохраняем исходную строку для будущего сохранения проекта
    base64Cache.set(sampleId, base64);

    // Декодируем base64 в ArrayBuffer
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    // Декодируем аудио
    const buffer = await ctx.decodeAudioData(bytes.buffer);
    bufferCache.set(sampleId, buffer);
    persistSample(sampleId, base64);
    return buffer;
  } catch (error) {
    console.error("Ошибка загрузки сэмпла:", error);
    return null;
  }
}

/**
 * Сохраняет уже декодированный буфер (например, свежую запись с микрофона)
 * в кеш вместе с его Base64-строкой, без повторного декодирования.
 */
export function registerSample(sampleId: string, buffer: AudioBuffer, base64: string): void {
  bufferCache.set(sampleId, buffer);
  base64Cache.set(sampleId, base64);
  persistSample(sampleId, base64);
}

/**
 * Восстанавливает сэмплы автосохранения из IndexedDB в кеш воспроизведения.
 * Возвращает число успешно загруженных сэмплов.
 */
export async function restorePersistedSamples(
  ctx: BaseAudioContext,
  sampleIds: readonly string[]
): Promise<number> {
  const missing = sampleIds.filter((id) => !bufferCache.has(id));
  if (missing.length === 0) return 0;

  const stored = await loadPersistedSamples(missing);
  const loaded = await Promise.all(
    missing.map(async (id) => {
      const base64 = stored[id];
      if (!base64) return false;
      const buffer = await loadSample(ctx, id, base64);
      return buffer !== null;
    })
  );
  return loaded.filter(Boolean).length;
}

/** Возвращает декодированный буфер по ID, если он загружен. */
export function getBuffer(sampleId: string): AudioBuffer | null {
  return bufferCache.get(sampleId) || null;
}

/** Возвращает исходную Base64-строку сэмпла (для сохранения в JSON). */
export function getSampleBase64(sampleId: string): string | null {
  return base64Cache.get(sampleId) || null;
}

/** Проверяет, загружен ли сэмпл в память. */
export function hasSample(sampleId: string): boolean {
  return bufferCache.has(sampleId);
}

/** Проигрывает сэмпл с учётом питча (midi-ноты). */
export function playSample(
  ctx: BaseAudioContext,
  dest: AudioNode,
  buffer: AudioBuffer,
  time: number,
  pitch: number,
  velocity: number,
  onDone: () => void
): void {
  const source = ctx.createBufferSource();
  source.buffer = buffer;

  // Расчёт скорости: нота 60 (C4) играет с оригинальной скоростью.
  // Каждые 12 полутонов — удвоение или деление скорости в 2 раза.
  const playbackRate = Math.pow(2, (pitch - 60) / 12);
  source.playbackRate.value = playbackRate;

  const gain = ctx.createGain();
  gain.gain.value = velocity;

  source.connect(gain);
  gain.connect(dest);

  source.onended = () => {
    source.disconnect();
    gain.disconnect();
    onDone();
  };

  source.start(time);
}
