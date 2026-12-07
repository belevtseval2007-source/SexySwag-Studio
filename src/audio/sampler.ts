// Кеш сэмплов и воспроизведение через Web Audio API.

// В оперативной памяти храним декодированные AudioBuffer
const bufferCache = new Map<string, AudioBuffer>();

/**
 * Загружает base64 в AudioBuffer и кеширует его.
 * Если сэмпл уже загружен, возвращает его из кеша.
 */
export async function loadSample(ctx: BaseAudioContext, sampleId: string, base64: string): Promise<AudioBuffer | null> {
  if (bufferCache.has(sampleId)) return bufferCache.get(sampleId)!;
  
  try {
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
    return buffer;
  } catch (error) {
    console.error('Ошибка загрузки сэмпла:', error);
    return null;
  }
}

/** Возвращает декодированный буфер по ID, если он загружен. */
export function getBuffer(sampleId: string): AudioBuffer | null {
  return bufferCache.get(sampleId) || null;
}

/** Проигрывает сэмпл. */
/** Проигрывает сэмпл с учётом питча (midi-ноты). */
export function playSample(
  ctx: BaseAudioContext,
  dest: AudioNode,
  buffer: AudioBuffer,
  time: number,
  pitch: number, // <-- ДОБАВЛЕНО: высота ноты (MIDI)
  velocity: number,
  onDone: () => void,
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