// Транспорт и планировщик. Классическая схема «двух часов»: таймер с маленьким шагом планирует события
// вперёд по часам AudioContext, а визуализация следует за очередью через requestAnimationFrame.
import type { DrumVoice, Project, SynthParams } from '../types';
import { scheduleStep, stepDuration, STEPS_PER_BEAT } from './schedule';
import { triggerDrum } from './drums';
import { playNote } from './synth';
import { ReverbEffect, DelayEffect } from './effects';

/** Интервал таймера планирования, мс. */
const LOOKAHEAD_MS = 25;
/** На сколько секунд вперёд планировать события. */
const SCHEDULE_AHEAD = 0.12;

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

  constructor(getProject: () => Project) {
    this.getProject = getProject;
  }

  /** Лениво создаёт AudioContext и все шины. */
  private ensure(): { ctx: AudioContext; master: GainNode; reverbBus: GainNode; delayBus: GainNode } {
    if (!this.ctx || !this.master || !this.reverbBus || !this.delayBus) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      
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
      // Дефолтный микс для шины (но фактически регулируется на дорожках)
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

  // Методы для управления глобальными эффектами (если понадобятся)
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

    this.timer = setInterval(() => this.tick(), LOOKAHEAD_MS);
    const loop = () => {
      this.follow();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    this.playing = false;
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

  private tick(): void {
    if (!this.ctx || !this.master || !this.playing) return;
    
    // Убеждаемся, что шины созданы
    const buses = this.ensure();
    const project = this.getProject();
    
    const scene = project.scenes.find((s) => s.id === project.activeSceneId) || project.scenes[0];
    const sequence = scene && scene.sequence.length > 0 ? scene.sequence : [project.activePatternId];
    
    const firstPatternLength = project.patterns.find(p => p.id === sequence[0])?.length || 16;
    const sequenceIndex = Math.floor(this.step / firstPatternLength) % sequence.length;
    const patternId = sequence[sequenceIndex];
    
    const pattern = project.patterns.find((p) => p.id === patternId) || project.patterns[0]!;
    
    const sd = stepDuration(project.bpm);
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD;

    while (this.nextTime < horizon) {
      const currentSeqIndex = Math.floor(this.step / firstPatternLength) % sequence.length;
      const currentPatternId = sequence[currentSeqIndex];
      const currentPattern = project.patterns.find((p) => p.id === currentPatternId) || project.patterns[0]!;
      
      const scheduledStep = this.step % currentPattern.length;
      
      // Передаём шины в scheduleStep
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