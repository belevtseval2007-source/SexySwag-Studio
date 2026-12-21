// Транспорт и планировщик. Классическая схема «двух часов»: таймер с маленьким шагом планирует события
// вперёд по часам AudioContext, а визуализация следует за очередью через requestAnimationFrame.
// VST3-плагины работают в реальном времени через постоянные потоки (AudioWorklet ↔ IPC ↔ нативный хост).
import type { DrumVoice, Project, SynthParams, Track, VstSlot } from "../types";
import { scheduleStep, stepDuration, STEPS_PER_BEAT, type LiveScheduleHooks } from "./schedule";
import { triggerDrum } from "./drums";
import { playNote } from "./synth";
import { ReverbEffect, DelayEffect } from "./effects";
import {
  createVstStream,
  vstSlotKey,
  type VstStreamMode,
  type VstStreamRuntime,
} from "./vst-stream";
import { bridge } from "../bridge";
import { clampVstBufferBlocks, getSettings } from "../settings";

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

/** Открытый VST-поток одной дорожки и его выходная шина. */
interface LiveVstEntry {
  trackId: string;
  /** path|classId|mode — неизменность идентичности плагина и режима. */
  key: string;
  /** Состояние плагина (Base64) на момент открытия: смена требует переоткрытия. */
  stateSig: string;
  /** Подпись параметров/пресета для живого configure. */
  slotSig: string;
  /** Подпись send-эффектов дорожки. */
  effectsSig: string;
  /** Число блоков буфера, с которым открыт поток. */
  bufferBlocks: number;
  runtime: VstStreamRuntime;
  gain: GainNode;
  panner: StereoPannerNode;
  sends: GainNode[];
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

  // Realtime VST3: постоянные потоки дорожек и сериализация синхронизации.
  private startToken = 0;
  private vstEntries = new Map<string, LiveVstEntry>();
  private vstSyncPromise: Promise<void> | null = null;
  private vstSyncQueued = false;
  private vstForceOpen = false;
  private vstFailed = new Map<string, { sig: string; at: number }>();
  /** Размер упреждающего буфера VST-потоков (блоков), из настроек. */
  private vstBufferBlocks: number;

  constructor(getProject: () => Project) {
    this.getProject = getProject;
    this.vstBufferBlocks = getSettings().vstBufferBlocks;
  }

  /**
   * Применяет новый размер буфера VST-потоков (в блоках) на лету:
   * существующие потоки подстраивают очередь внутри AudioWorklet без переоткрытия.
   */
  setVstBufferBlocks(blocks: number): void {
    const next = clampVstBufferBlocks(blocks);
    if (next === this.vstBufferBlocks) return;
    this.vstBufferBlocks = next;
    for (const entry of this.vstEntries.values()) {
      entry.bufferBlocks = next;
      entry.runtime.setBufferBlocks(next);
    }
  }

  /** Лениво создаёт AudioContext и все шины. */
  private ensure(): {
    ctx: AudioContext;
    master: GainNode;
    reverbBus: GainNode;
    delayBus: GainNode;
  } {
    if (!this.ctx || !this.master || !this.reverbBus || !this.delayBus) {
      const ctx = new AudioContext({ latencyHint: "interactive" });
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
      delayBus: this.delayBus,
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
    if (ctx.state === "suspended") await ctx.resume();

    const token = ++this.startToken;
    // Открываем/пересобираем VST-потоки до старта часов, чтобы первые ноты не пропали.
    await this.syncVstStreams(true);
    if (token !== this.startToken) return;

    this.step = 0;
    this.queue = [];
    this.drawnStep = -1;
    this.nextTime = ctx.currentTime + 0.08;
    this.playing = true;
    this.setVstActive(true);

    this.timer = setInterval(() => this.tick(), LOOKAHEAD_MS);
    const loop = () => {
      this.follow();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    this.startToken += 1;
    this.playing = false;
    this.setVstActive(false);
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

  // -------------------------------------------------------------------------
  // Realtime VST-потоки
  // -------------------------------------------------------------------------

  private setVstActive(active: boolean): void {
    for (const entry of this.vstEntries.values()) entry.runtime.setActive(active);
  }

  /**
   * Синхронизирует открытые VST-потоки с текущим проектом:
   * открывает новые, переоткрывает сменившиеся, шлёт живые параметры и закрывает лишние.
   */
  syncVstStreams(forceOpen = false): Promise<void> {
    if (forceOpen) this.vstForceOpen = true;
    if (this.vstSyncPromise) {
      this.vstSyncQueued = true;
      return this.vstSyncPromise;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          this.vstSyncQueued = false;
          await this.doSyncVstStreams();
        } while (this.vstSyncQueued);
      } catch (error) {
        console.warn("[vst-stream] ошибка синхронизации:", error);
      } finally {
        this.vstForceOpen = false;
        this.vstSyncPromise = null;
      }
    };
    this.vstSyncPromise = run();
    return this.vstSyncPromise;
  }

  /** Закрывает все VST-потоки (например, при смене проекта). */
  async disposeVstStreams(): Promise<void> {
    this.startToken += 1;
    if (this.vstSyncPromise) {
      try {
        await this.vstSyncPromise;
      } catch {
        // Ничего.
      }
    }
    for (const trackId of [...this.vstEntries.keys()]) this.removeVstEntry(trackId);
    this.vstFailed.clear();
  }

  private collectLiveVstTracks(project: Project): Map<string, { track: Track; slot: VstSlot }> {
    const result = new Map<string, { track: Track; slot: VstSlot }>();
    const patternIds = new Set<string>([project.activePatternId]);
    const scene =
      project.scenes.find((sceneItem) => sceneItem.id === project.activeSceneId) ||
      project.scenes[0];
    if (scene) for (const id of scene.sequence) patternIds.add(id);

    for (const pattern of project.patterns) {
      if (!patternIds.has(pattern.id)) continue;
      for (const track of pattern.tracks) {
        if (track.vst && track.vst.enabled && track.vst.path) {
          result.set(track.id, { track, slot: track.vst });
        }
      }
    }
    return result;
  }

  private slotSignature(slot: VstSlot): string {
    return JSON.stringify({ params: slot.params, program: slot.program ?? null });
  }

  private async doSyncVstStreams(): Promise<void> {
    const project = this.getProject();
    const desired = this.collectLiveVstTracks(project);
    const api = bridge()?.vst;

    if (!api) {
      for (const trackId of [...this.vstEntries.keys()]) this.removeVstEntry(trackId);
      return;
    }

    // 1. Закрываем устаревшие/отключённые и изменившиеся по плагину или состоянию.
    for (const [trackId, entry] of [...this.vstEntries]) {
      const target = desired.get(trackId);
      if (!target) {
        this.removeVstEntry(trackId);
        continue;
      }
      const slot = target.slot;
      const mode: VstStreamMode = slot.kind === "instrument" ? "instrument" : "effect";
      const key = `${vstSlotKey(slot)}|${mode}`;
      if (
        entry.key !== key ||
        entry.stateSig !== (slot.state || "") ||
        entry.bufferBlocks !== this.vstBufferBlocks
      ) {
        this.removeVstEntry(trackId);
      }
    }

    // 2. Обновляем существующие потоки и открываем недостающие.
    // Открываем плагины только во время воспроизведения или по forceOpen из start().
    const allowCreate = this.playing || this.vstForceOpen;
    for (const [trackId, target] of desired) {
      const { track, slot } = target;
      const mode: VstStreamMode = slot.kind === "instrument" ? "instrument" : "effect";
      const key = `${vstSlotKey(slot)}|${mode}`;
      const stateSig = slot.state || "";
      const slotSig = this.slotSignature(slot);
      const effectsSig = JSON.stringify(track.effects);

      const existing = this.vstEntries.get(trackId);
      if (existing) {
        if (existing.slotSig !== slotSig) {
          existing.slotSig = slotSig;
          void existing.runtime.configure(slot).catch((error) => {
            console.warn("[vst-stream] configure:", error);
          });
        }
        if (existing.effectsSig !== effectsSig) {
          this.reattachSends(existing, track);
          existing.effectsSig = effectsSig;
        }
        continue;
      }

      if (!allowCreate) continue;

      const failSig = `${key}|${stateSig}`;
      const failed = this.vstFailed.get(trackId);
      if (failed && failed.sig === failSig && Date.now() - failed.at < 5000) continue;

      const bufferBlocks = this.vstBufferBlocks;
      try {
        const { ctx } = this.ensure();
        const runtime = await createVstStream(ctx, slot, mode, {
          latencyBlocks: bufferBlocks,
          onError: (message) => console.warn(`[vst-stream] ${slot.name}: ${message}`),
        });

        // Пока плагин открывался, проект или настройки могли измениться.
        const currentTarget = this.collectLiveVstTracks(this.getProject()).get(trackId);
        if (!currentTarget) {
          void runtime.dispose();
          continue;
        }
        const currentSlot = currentTarget.slot;
        const currentMode: VstStreamMode =
          currentSlot.kind === "instrument" ? "instrument" : "effect";
        if (
          `${vstSlotKey(currentSlot)}|${currentMode}` !== key ||
          (currentSlot.state || "") !== stateSig ||
          bufferBlocks !== this.vstBufferBlocks
        ) {
          void runtime.dispose();
          this.vstSyncQueued = true;
          continue;
        }

        const entry = this.createVstEntry(
          trackId,
          currentTarget.track,
          runtime,
          key,
          stateSig,
          slotSig,
          effectsSig,
          bufferBlocks
        );
        this.vstEntries.set(trackId, entry);
        this.vstFailed.delete(trackId);
        runtime.setActive(this.playing);
      } catch (error) {
        console.warn(`[vst-stream] не удалось открыть ${slot.name}:`, error);
        this.vstFailed.set(trackId, { sig: failSig, at: Date.now() });
      }
    }
  }

  private createVstEntry(
    trackId: string,
    track: Track,
    runtime: VstStreamRuntime,
    key: string,
    stateSig: string,
    slotSig: string,
    effectsSig: string,
    bufferBlocks: number
  ): LiveVstEntry {
    const { ctx, master } = this.ensure();
    const gain = ctx.createGain();
    const panner = ctx.createStereoPanner();
    const isInstrument = runtime.mode === "instrument";
    // Для эффектов громкость/панораму уже применили голоса (voiceChain).
    // Для VSTi голосов нет — громкость/панораму задаём на выходной шине.
    gain.gain.value = isInstrument ? track.volume : 1;
    panner.pan.value = isInstrument ? track.pan : 0;
    runtime.output.connect(gain);
    gain.connect(panner);
    panner.connect(master);
    const sends = this.buildSends(track, panner);
    return {
      trackId,
      key,
      stateSig,
      slotSig,
      effectsSig,
      bufferBlocks,
      runtime,
      gain,
      panner,
      sends,
    };
  }

  private buildSends(track: Track, source: AudioNode): GainNode[] {
    if (!this.ctx || !this.reverbBus || !this.delayBus) return [];
    const ctx = this.ctx;
    const sends: GainNode[] = [];
    const effects = track.effects;
    if (effects?.reverb?.enabled && effects.reverb.mix > 0) {
      const send = ctx.createGain();
      send.gain.value = effects.reverb.mix;
      source.connect(send);
      send.connect(this.reverbBus);
      sends.push(send);
    }
    if (effects?.delay?.enabled && effects.delay.mix > 0) {
      const send = ctx.createGain();
      send.gain.value = effects.delay.mix;
      source.connect(send);
      send.connect(this.delayBus);
      sends.push(send);
    }
    return sends;
  }

  private reattachSends(entry: LiveVstEntry, track: Track): void {
    for (const send of entry.sends) {
      try {
        send.disconnect();
      } catch {
        // Ничего.
      }
    }
    entry.sends = this.buildSends(track, entry.panner);
  }

  private removeVstEntry(trackId: string): void {
    const entry = this.vstEntries.get(trackId);
    if (!entry) return;
    this.vstEntries.delete(trackId);
    entry.runtime.setActive(false);
    void entry.runtime.dispose();
    try {
      entry.gain.disconnect();
    } catch {
      // Ничего.
    }
    try {
      entry.panner.disconnect();
    } catch {
      // Ничего.
    }
    for (const send of entry.sends) {
      try {
        send.disconnect();
      } catch {
        // Ничего.
      }
    }
  }

  private buildLiveHooks(): LiveScheduleHooks | undefined {
    if (this.vstEntries.size === 0) return undefined;
    const vstTargets = new Map<string, AudioNode>();
    const vstInstruments = new Set<string>();
    for (const [trackId, entry] of this.vstEntries) {
      if (entry.runtime.mode === "instrument") vstInstruments.add(trackId);
      else vstTargets.set(trackId, entry.runtime.input);
    }
    const hooks: LiveScheduleHooks = { vstTargets, vstInstruments };
    hooks.onVstNote = (track, note, at, duration) => {
      const entry = this.vstEntries.get(track.id);
      if (!entry || entry.runtime.mode !== "instrument") return;
      entry.runtime.scheduleMidi(at, {
        type: "noteOn",
        note: note.pitch,
        velocity: note.velocity,
        channel: 0,
      });
      entry.runtime.scheduleMidi(at + Math.max(0.01, duration), {
        type: "noteOff",
        note: note.pitch,
        velocity: 0,
        channel: 0,
      });
    };
    hooks.onVstInstrumentStep = (track, at, volume, pan) => {
      const entry = this.vstEntries.get(track.id);
      if (!entry || entry.runtime.mode !== "instrument") return;
      try {
        entry.gain.gain.setValueAtTime(Math.min(1, Math.max(0, volume)), at);
        entry.panner.pan.setValueAtTime(Math.min(1, Math.max(-1, pan)), at);
      } catch {
        // Узел уже мог быть отключён.
      }
    };
    return hooks;
  }

  private tick(): void {
    if (!this.ctx || !this.master || !this.playing) return;

    const buses = this.ensure();
    const project = this.getProject();

    const scene = project.scenes.find((s) => s.id === project.activeSceneId) || project.scenes[0];
    const sequence =
      scene && scene.sequence.length > 0 ? scene.sequence : [project.activePatternId];

    const firstPatternLength = project.patterns.find((p) => p.id === sequence[0])?.length || 16;

    const sd = stepDuration(project.bpm);
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD;
    const live = this.buildLiveHooks();

    while (this.nextTime < horizon) {
      const currentSeqIndex = Math.floor(this.step / firstPatternLength) % sequence.length;
      const currentPatternId = sequence[currentSeqIndex];
      const currentPattern =
        project.patterns.find((p) => p.id === currentPatternId) || project.patterns[0]!;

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
        buses.delayBus,
        live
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
    playNote(ctx, gain, params, midi, ctx.currentTime + 0.01, duration, 0.9, () =>
      gain.disconnect()
    );
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 44100;
  }
}

export { STEPS_PER_BEAT };
