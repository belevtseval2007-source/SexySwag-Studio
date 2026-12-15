// Транспорт и планировщик. Классическая схема «двух часов»: таймер с маленьким шагом планирует события
// вперёд по часам AudioContext, а визуализация следует за очередью через requestAnimationFrame.
import type { DrumVoice, Project, SynthParams } from '../types';
import { scheduleStep, stepDuration, STEPS_PER_BEAT } from './schedule';
import { triggerDrum } from './drums';
import { playNote } from './synth';
import { ReverbEffect, DelayEffect } from './effects';
import { renderVstPreview } from './vst-preview';

/** Интервал таймера планирования, мс. */
const LOOKAHEAD_MS = 25;
/** На сколько секунд вперёд планировать события. */
const SCHEDULE_AHEAD = 0.12;

// Глобальный контекст, чтобы state.ts мог восстанавливать сэмплы
let globalCtx: AudioContext | null = null;

export function getProjectAudioContext(): AudioContext {
  if (!globalCtx) {
    globalCtx = new AudioContext();
  }
  return globalCtx;
}

export class AudioEngine {
  playing = false;
  metronome = false;
  /** Вызывается при смене шага для подсветки; -1 означает «остановка». */
  onStep: ((step: number) => void) | null = null;

  private getProject: () => Project;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  
  // Шины эффектов
  private reverbEffect: ReverbEffect | null = null;
  private delayEffect: DelayEffect | null = null;
  private reverbBus: GainNode | null = null;
  private delayBus: GainNode | null = null;

  private timer: ReturnType<typeof setInterval> | null = null;
  private raf = 0;
  private queue: { step: number; time: number }[] = [];
  private step = 0;
  private nextTime = 0;
  private drawnStep = -1;

  // VST live-превью: буфер отрендеренного микса и его источник.
  private vstSource: AudioBufferSourceNode | null = null;
  private vstGain: GainNode | null = null;
  private vstPreviewToken = 0;
  /** true, пока VST-превью активно: VST-дорожки молчат в живой сетке (их озвучивает превью). */
  private vstActive = false;

  constructor(getProject: () => Project) {
    this.getProject = getProject;
  }

  /** Лениво создаёт AudioContext и все шины. */
  private ensure(): { ctx: AudioContext; master: GainNode; reverbBus: GainNode; delayBus: GainNode } {
    if (!this.ctx || !this.master || !this.reverbBus || !this.delayBus) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      globalCtx = ctx; // Сохраняем для state.ts
      
      // 1. Лимитер и Мастер
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -8;
      limiter.knee.value = 20;
      limiter.ratio.value = 6;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.18;
      
      const master = ctx.createGain();
      master.gain.value = this.getProject().master;
      master.connect(limiter);
      limiter.connect(ctx.destination);

      // 2. Шина Реверба
      const reverbBus = ctx.createGain();
      const reverbEffect = new ReverbEffect(ctx);
      reverbBus.connect(reverbEffect.input);
      reverbEffect.output.connect(master);
      reverbEffect.setMix(1.0); 

      // 3. Шина Дилея
      const delayBus = ctx.createGain();
      const delayEffect = new DelayEffect(ctx);
      delayBus.connect(delayEffect.input);
      delayEffect.output.connect(master);
      delayEffect.setMix(1.0);

      this.ctx = ctx;
      this.master = master;
      this.reverbBus = reverbBus;
      this.delayBus = delayBus;
      this.reverbEffect = reverbEffect;
      this.delayEffect = delayEffect;
    }
    return { 
      ctx: this.ctx, 
      master: this.master, 
      reverbBus: this.reverbBus, 
      delayBus: this.delayBus 
    };
  }

  /** Получить шины для schedule.ts */
  getBuses(): { reverbBus: AudioNode; delayBus: AudioNode } | null {
    if (!this.ctx) return null;
    return { reverbBus: this.reverbBus!, delayBus: this.delayBus! };
  }

  setMasterVolume(value: number): void {
    if (this.master) this.master.gain.value = value;
  }

  setReverbDecay(duration: number, decay: number): void {
    if (this.reverbEffect && this.ctx) {
      this.reverbEffect.setDecay(this.ctx, duration, decay);
    }
  }

  setDelayTime(time: number): void {
    if (this.delayEffect) {
      this.delayEffect.setTime(time);
    }
  }

  setDelayFeedback(amount: number): void {
    if (this.delayEffect) {
      this.delayEffect.setFeedback(amount);
    }
  }

  async start(): Promise<void> {
    const { ctx } = this.ensure();
    if (ctx.state === 'suspended') await ctx.resume();

    this.step = 0;
    this.queue = [];
    this.drawnStep = -1;
    this.nextTime = ctx.currentTime + 0.08;
    this.playing = true;

    // VST live-превью: рендерим буфер паттерна и запускаем его с тем же стартом.
    this.vstPreviewToken += 1;
    void this.refreshVstPreview();

    this.timer = setInterval(() => this.tick(), LOOKAHEAD_MS);
    const loop = () => {
      this.follow();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    this.playing = false;
    this.stopVstPreview();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    cancelAnimationFrame(this.raf);
    this.queue = [];
    this.drawnStep = -1;
    this.onStep?.(-1);
  }

  toggle(): void {
    if (this.playing) this.stop();
    else void this.start();
  }

  /**
   * Пересчитывает и запускает VST live-превью текущего паттерна.
   * При воспроизведении буфер зацикливается и подаётся в мастер.
   */
  async refreshVstPreview(): Promise<void> {
    const project = this.getProject();
    const token = ++this.vstPreviewToken;
    let channels: Float32Array[] | null;
    try {
      channels = await renderVstPreview(project);
    } catch {
      channels = null;
    }
    if (token !== this.vstPreviewToken) return; // пришёл устаревший результат
    if (!this.playing || !channels) {
      this.stopVstPreview();
      return;
    }
    const { ctx, master } = this.ensure();
    this.stopVstPreview();

    const buffer = ctx.createBuffer(2, channels[0]!.length, ctx.sampleRate);
    (buffer.getChannelData(0) as Float32Array).set(channels[0] as Float32Array);
    (buffer.getChannelData(1) as Float32Array).set(
      (channels[1] ?? channels[0]) as Float32Array,
    );

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 1;
    source.connect(gain);
    gain.connect(master);

    const startAt = Math.max(ctx.currentTime + 0.05, this.nextTime);
    source.start(startAt);
    this.vstSource = source;
    this.vstGain = gain;
    this.vstActive = channels.length > 0;
  }

  private stopVstPreview(): void {
    try {
      this.vstSource?.stop();
    } catch {
      // Источник ещё не запущен или уже остановлен.
    }
    try {
      this.vstSource?.disconnect();
      this.vstGain?.disconnect();
    } catch {
      // Ничего.
    }
    this.vstSource = null;
    this.vstGain = null;
    this.vstActive = false;
  }

  /** Останавливает только VST-превью, сохраняя живой Web Audio. */
  stopVst(): void {
    this.stopVstPreview();
  }

  private tick(): void {
    if (!this.ctx || !this.master || !this.playing) return;
    
    const buses = this.ensure();
    const project = this.getProject();
    
    const scene = project.scenes.find((s) => s.id === project.activeSceneId) || project.scenes[0];
    const sequence = scene && scene.sequence.length > 0 ? scene.sequence : [project.activePatternId];
    
    const firstPatternLength = project.patterns.find(p => p.id === sequence[0])?.length || 16;
    
    const sd = stepDuration(project.bpm);
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD;

    // При активном VST-превью дорожки с VST3 не озвучиваются живой сеткой Web Audio:
    // их (уже с плагином) играет превью-буфер. Иначе был бы двойной звук.
    const livePatterns = project.patterns.map((p) =>
      this.vstActive ? { ...p, tracks: p.tracks.filter((t) => !t.vst?.enabled) } : p,
    );

    while (this.nextTime < horizon) {
      const currentSeqIndex = Math.floor(this.step / firstPatternLength) % sequence.length;
      const currentPatternId = sequence[currentSeqIndex];
      const currentPattern = livePatterns.find((p) => p.id === currentPatternId) || livePatterns[0]!;
      
      const scheduledStep = this.step % currentPattern.length;
      
      const swing = scheduleStep(
        this.ctx, 
        this.master, 
        project, 
        currentPattern, 
        scheduledStep, 
        this.nextTime, 
        this.metronome,
        buses.reverbBus,
        buses.delayBus
      );
      
      this.queue.push({ step: scheduledStep, time: this.nextTime + swing });
      this.nextTime += sd;
      this.step += 1;
    }

    if (this.queue.length > 64) this.queue.splice(0, this.queue.length - 64);
  }

  private follow(): void {
    if (!this.ctx || this.queue.length === 0) return;
    const now = this.ctx.currentTime;
    let current = -1;
    while (this.queue.length > 0 && (this.queue[0] as { time: number }).time <= now) {
      current = (this.queue[0] as { step: number }).step;
      this.queue.shift();
    }
    if (current !== -1 && current !== this.drawnStep) {
      this.drawnStep = current;
      this.onStep?.(current);
    }
  }

  previewDrum(voice: DrumVoice): void {
    const { ctx, master } = this.ensure();
    void ctx.resume();
    const project = this.getProject();
    const gain = ctx.createGain();
    gain.gain.value = project.master;
    gain.connect(master);
    triggerDrum(ctx, gain, voice, ctx.currentTime + 0.01, 1, () => gain.disconnect());
  }

  previewNote(params: SynthParams, midi: number, duration = 0.28): void {
    const { ctx, master } = this.ensure();
    void ctx.resume();
    const gain = ctx.createGain();
    gain.gain.value = this.getProject().master;
    gain.connect(master);
    playNote(ctx, gain, params, midi, ctx.currentTime + 0.01, duration, 0.9, () => gain.disconnect());
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 44100;
  }
}

export { STEPS_PER_BEAT };