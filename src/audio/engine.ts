// Транспорт и планировщик. Классическая схема «двух часов»: таймер с маленьким шагом планирует события
// вперёд по часам AudioContext, а визуализация следует за очередью через requestAnimationFrame.
import type { DrumVoice, Project, SynthParams } from '../types';
import { scheduleStep, stepDuration, STEPS_PER_BEAT } from './schedule';
import { triggerDrum } from './drums';
import { playNote } from './synth';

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
  private timer: ReturnType<typeof setInterval> | null = null;
  private raf = 0;
  private queue: { step: number; time: number }[] = [];
  private step = 0;
  private nextTime = 0;
  private drawnStep = -1;

  constructor(getProject: () => Project) {
    this.getProject = getProject;
  }

  /** Лениво создаёт AudioContext: до жеста пользователя браузер его блокирует. */
  private ensure(): { ctx: AudioContext; master: GainNode } {
    if (!this.ctx || !this.master) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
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
      this.ctx = ctx;
      this.master = master;
    }
    return { ctx: this.ctx, master: this.master };
  }

  setMasterVolume(value: number): void {
    if (this.master) this.master.gain.value = value;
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

  /** Планирует все события, которые попадают в окно упреждения. */
  private tick(): void {
    if (!this.ctx || !this.master || !this.playing) return;
    const project = this.getProject();
    
    // Получаем активную сцену и её цепочку
    const scene = project.scenes.find((s) => s.id === project.activeSceneId) || project.scenes[0];
    const sequence = scene && scene.sequence.length > 0 ? scene.sequence : [project.activePatternId];
    
    // Определяем, какой паттерн сейчас должен играть, исходя из текущего шага
    // Для простоты считаем, что все паттерны в цепочке имеют одинаковую длину
    const currentPatternLength = project.patterns.find(p => p.id === sequence[0])?.length || 16;
    const sequenceIndex = Math.floor(this.step / currentPatternLength) % sequence.length;
    const patternId = sequence[sequenceIndex];
    
    // Получаем сам паттерн
    const pattern = project.patterns.find((p) => p.id === patternId) || project.patterns[0]!;
    
    const sd = stepDuration(project.bpm);
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD;

    while (this.nextTime < horizon) {
      const scheduledStep = this.step % pattern.length;
      
      const swing = scheduleStep(this.ctx, this.master, project, pattern, scheduledStep, this.nextTime, this.metronome);
      
      this.queue.push({ step: scheduledStep, time: this.nextTime + swing });
      this.nextTime += sd;
      this.step += 1;
    }

    if (this.queue.length > 64) this.queue.splice(0, this.queue.length - 64);
  }

  /** Переводит подсветку на шаг, время которого уже наступило. */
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

  /** Короткий прослушивающий удар — для клика по кнопке дорожки. */
  previewDrum(voice: DrumVoice): void {
    const { ctx, master } = this.ensure();
    void ctx.resume();
    const project = this.getProject();
    const gain = ctx.createGain();
    gain.gain.value = project.master;
    gain.connect(master);
    triggerDrum(ctx, gain, voice, ctx.currentTime + 0.01, 1, () => gain.disconnect());
  }

  /** Прослушивающая нота для piano roll. */
  previewNote(params: SynthParams, midi: number, duration = 0.28): void {
    const { ctx, master } = this.ensure();
    void ctx.resume();
    const gain = ctx.createGain();
    gain.gain.value = this.getProject().master;
    gain.connect(master);
    playNote(ctx, gain, params, midi, ctx.currentTime + 0.01, duration, 0.9, () => gain.disconnect());
  }

  /** Общая громкость проекта, если контекст уже создан. */
  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 44100;
  }
}

export { STEPS_PER_BEAT };