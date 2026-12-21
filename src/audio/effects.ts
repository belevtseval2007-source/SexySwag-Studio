// src/audio/effects.ts
// Аудио-эффекты на чистом Web Audio API: Reverb, Delay, Compressor.

/**
 * Генерирует импульсный отклик (Impulse Response) для реверба.
 * Вместо загрузки внешних WAV-файлов, мы программно создаём шум с экспоненциальным затуханием.
 * @param duration Длительность хвоста реверба в секундах
 * @param decay Скорость затухания (чем больше, тем быстрее стихает)
 */
export function createReverbImpulse(
  ctx: BaseAudioContext,
  duration = 2.5,
  decay = 2.0
): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = sampleRate * duration;
  const impulse = ctx.createBuffer(2, length, sampleRate);

  const left = impulse.getChannelData(0);
  const right = impulse.getChannelData(1);

  // Детерминированный шум: одинаковый импульс для всех стемов при экспорте,
  // иначе сумма обработанных дорожек звучала бы иначе, чем живой микс.
  let seed = 0x9e3779b9;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < length; i++) {
    // Белый шум, затухающий по экспоненте
    const n = i / length;
    const envelope = Math.pow(1 - n, decay);
    left[i] = (random() * 2 - 1) * envelope;
    right[i] = (random() * 2 - 1) * envelope;
  }

  return impulse;
}

/**
 * Обёртка над ConvolverNode для управления реверберацией.
 */
export class ReverbEffect {
  public input: GainNode;
  public output: GainNode;
  private convolver: ConvolverNode;
  private dryGain: GainNode;
  private wetGain: GainNode;

  constructor(ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.convolver = ctx.createConvolver();
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();

    // Загружаем сгенерированный импульс
    this.convolver.buffer = createReverbImpulse(ctx);

    // Сухой сигнал идёт напрямую
    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);

    // Мокрый сигнал идёт через convolver
    this.input.connect(this.convolver);
    this.convolver.connect(this.wetGain);
    this.wetGain.connect(this.output);

    // По умолчанию реверб выключен (mix = 0)
    this.setMix(0);
  }

  /** Установить баланс между сухим и мокрым сигналом (0..1) */
  setMix(mix: number): void {
    const m = Math.max(0, Math.min(1, mix));
    // Используем equal power crossfade для плавности
    this.dryGain.gain.value = Math.cos(m * 0.5 * Math.PI);
    this.wetGain.gain.value = Math.sin(m * 0.5 * Math.PI);
  }

  /** Изменить длину хвоста (пересоздаёт импульс) */
  setDecay(ctx: BaseAudioContext, duration: number, decay: number): void {
    this.convolver.buffer = createReverbImpulse(ctx, duration, decay);
  }
}

/**
 * Обёртка над DelayNode для создания эха.
 */
export class DelayEffect {
  public input: GainNode;
  public output: GainNode;
  private delay: DelayNode;
  private feedback: GainNode;
  private filter: BiquadFilterNode;
  private dryGain: GainNode;
  private wetGain: GainNode;

  constructor(ctx: BaseAudioContext, initialTime = 0.3, initialFeedback = 0.3) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.delay = ctx.createDelay(2.0); // Максимум 2 секунды задержки
    this.feedback = ctx.createGain();
    this.filter = ctx.createBiquadFilter();
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();

    // Настройки фильтра для эффекта "затухающего эха" (обрезаем высокие частоты в петле)
    this.filter.type = "lowpass";
    this.filter.frequency.value = 3000;

    this.delay.delayTime.value = initialTime;
    this.feedback.gain.value = initialFeedback;

    // Сухой сигнал
    this.input.connect(this.dryGain);
    this.dryGain.connect(this.output);

    // Мокрый сигнал (вход -> delay -> filter -> feedback -> delay)
    this.input.connect(this.delay);
    this.delay.connect(this.filter);
    this.filter.connect(this.wetGain);
    this.wetGain.connect(this.output);

    // Петля обратной связи
    this.filter.connect(this.feedback);
    this.feedback.connect(this.delay);

    // По умолчанию дилей выключен
    this.setMix(0);
  }

  setMix(mix: number): void {
    const m = Math.max(0, Math.min(1, mix));
    this.dryGain.gain.value = Math.cos(m * 0.5 * Math.PI);
    this.wetGain.gain.value = Math.sin(m * 0.5 * Math.PI);
  }

  setTime(time: number): void {
    // Ограничиваем время задержки от 0.01 до 1.9 сек
    this.delay.delayTime.value = Math.max(0.01, Math.min(1.9, time));
  }

  setFeedback(amount: number): void {
    // Ограничиваем обратную связь, чтобы избежать бесконечного нарастания
    this.feedback.gain.value = Math.max(0, Math.min(0.95, amount));
  }
}

/**
 * Обёртка над DynamicsCompressorNode для сжатия динамики.
 */
export class CompressorEffect {
  public input: GainNode;
  public output: GainNode;
  private compressor: DynamicsCompressorNode;

  constructor(ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.compressor = ctx.createDynamicsCompressor();

    this.input.connect(this.compressor);
    this.compressor.connect(this.output);

    // Дефолтные настройки для мягкой компрессии
    this.setThreshold(-24);
    this.setRatio(4);
  }

  setThreshold(db: number): void {
    this.compressor.threshold.value = Math.max(-100, Math.min(0, db));
  }

  setRatio(ratio: number): void {
    this.compressor.ratio.value = Math.max(1, Math.min(20, ratio));
  }
}
