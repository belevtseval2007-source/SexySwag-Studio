// Транспорт и планировщик. Классическая схема «двух часов»: таймер с маленьким шагом планирует события
// вперёд по часам AudioContext, а визуализация следует за очередью через requestAnimationFrame.
// VST3-плагины работают в реальном времени через постоянные потоки (AudioWorklet ↔ IPC ↔ нативный хост).
import type {
  BeatTrack,
  DrumVoice,
  GroupBus,
  Project,
  SynthParams,
  Track,
  VstSlot,
} from "../types";
import {
  scheduleStep,
  stepDuration,
  STEPS_PER_BEAT,
  startBeatTrack,
  startAudioClipsAtSeek,
  isAudible,
  getAutomatedValue,
  type BeatPlayback,
  type LiveScheduleHooks,
} from "./schedule";
import { getBuffer } from "./sampler";
import { triggerDrum, click } from "./drums";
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
import { clampTimelineStep } from "../timeline";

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
  /** Группа, в которую идёт выход потока (null — напрямую в мастер). */
  outputGroupId: string | null;
  runtime: VstStreamRuntime;
  gain: GainNode;
  panner: StereoPannerNode;
  sends: GainNode[];
}

/** Открытый VST-поток на мастер-шине. */
interface MasterVstEntry {
  key: string;
  stateSig: string;
  slotSig: string;
  bufferBlocks: number;
  runtime: VstStreamRuntime;
}

/** VST-поток групповой шины. */
interface LiveGroupVstEntry {
  key: string;
  stateSig: string;
  slotSig: string;
  bufferBlocks: number;
  runtime: VstStreamRuntime;
}

/** Групповая шина: вход → громкость → панорама → (VST) → родительская группа или мастер. */
interface LiveGroupEntry {
  groupId: string;
  /** Действующая родительская группа (null — мастер). */
  parentId: string | null;
  input: GainNode;
  gain: GainNode;
  panner: StereoPannerNode;
  vst: LiveGroupVstEntry | null;
  vstFailed: { sig: string; at: number } | null;
}

/** Запущенный готовый бит в live-режиме. */
interface LiveBeatEntry {
  key: string;
  handle: BeatPlayback;
  volume: number;
  pan: number;
  loop: boolean;
}

/** Управление предзапуском записи (count-in). */
export interface CountInHandle {
  /** true — предзапуск доиграл до конца, false — отменён. */
  promise: Promise<boolean>;
  cancel(): void;
}

export class AudioEngine {
  playing = false;
  metronome = false;
  /**
   * Вызывается при смене шага для подсветки; -1 означает «остановка».
   * step — абсолютная позиция таймлайна, patternStep — шаг внутри паттерна.
   */
  onStep: ((step: number, patternStep?: number) => void) | null = null;
  /** Вызывается после остановки транспорта (в т.ч. кнопкой «Стоп»/пробелом). */
  onStop: (() => void) | null = null;

  private getProject: () => Project;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;

  // Шины эффектов
  private reverbEffect: ReverbEffect | null = null;
  private delayEffect: DelayEffect | null = null;
  private reverbBus: GainNode | null = null;
  private delayBus: GainNode | null = null;

  private timer: ReturnType<typeof setInterval> | null = null;
  private raf = 0;
  private queue: { step: number; patternStep: number; time: number }[] = [];
  private step = 0;
  private nextTime = 0;
  /** Последняя отрисованная позиция таймлайна (абсолютный шаг). */
  private drawnStep = -1;
  /** Последняя отрисованная позиция внутри паттерна. */
  private drawnPatternStep = -1;

  // Realtime VST3: постоянные потоки дорожек и сериализация синхронизации.
  private startToken = 0;
  private vstEntries = new Map<string, LiveVstEntry>();
  private vstSyncPromise: Promise<void> | null = null;
  private vstSyncQueued = false;
  private vstForceOpen = false;
  private vstFailed = new Map<string, { sig: string; at: number }>();
  /** Размер упреждающего буфера VST-потоков (блоков), из настроек. */
  private vstBufferBlocks: number;
  /** VST3-поток на мастер-шине (между мастер-громкостью и лимитером). */
  private masterVst: MasterVstEntry | null = null;
  private masterVstFailed: { sig: string; at: number } | null = null;
  /** Групповые шины и их VST-потоки. */
  private groupEntries = new Map<string, LiveGroupEntry>();
  /** Запущенные дорожки готового бита. */
  private beatEntries = new Map<string, LiveBeatEntry>();
  /** Активные источники аудиоклипов (вокал) и их дорожки — останавливаются с транспортом. */
  private liveClipStops = new Map<() => void, string>();
  /** Время AudioContext, соответствующее нулевому шагу таймлайна. */
  private timelineOrigin = 0;
  /** Время AudioContext, когда транспорт реально стартовал (для записи). */
  private playbackStartTime = 0;
  /** Позиция на таймлайне (в шагах), с которой стартует воспроизведение. */
  private seekStep = 0;
  /** Позиция на таймлайне в момент последней остановки. */
  private lastStopStep = 0;
  /** Биты, которые уже закончились до добавления/изменения в live-режиме. */
  private skippedBeats = new Set<string>();
  /** Дорожка, которую сейчас слушают отдельно (null — обычное воспроизведение микса). */
  private auditionTrackId: string | null = null;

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
    if (this.masterVst) {
      this.masterVst.bufferBlocks = next;
      this.masterVst.runtime.setBufferBlocks(next);
    }
    for (const group of this.groupEntries.values()) {
      if (!group.vst) continue;
      group.vst.bufferBlocks = next;
      group.vst.runtime.setBufferBlocks(next);
    }
  }

  /** Лениво создаёт AudioContext и все шины. */
  private ensure(): {
    ctx: AudioContext;
    master: GainNode;
    reverbBus: GainNode;
    delayBus: GainNode;
  } {
    if (!this.ctx || !this.master || !this.reverbBus || !this.delayBus || !this.limiter) {
      // Переиспользуем уже созданный контекст (например, для записи или сэмплов),
      // чтобы у транспорта и микрофона была одна временная шкала.
      const ctx = globalCtx ?? new AudioContext({ latencyHint: "interactive" });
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
      this.limiter = limiter;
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

    const project = this.getProject();
    const sd = stepDuration(project.bpm);
    const seek = clampTimelineStep(this.seekStep);
    const startTime = ctx.currentTime + 0.08;
    const firstStep = Math.ceil(seek - 1e-6);
    const delay = Math.max(0, (firstStep - seek) * sd);

    this.step = firstStep;
    this.queue = [];
    this.drawnStep = -1;
    this.drawnPatternStep = -1;
    this.nextTime = startTime + delay;
    this.playbackStartTime = startTime;
    this.timelineOrigin = startTime - seek * sd;
    this.skippedBeats.clear();
    this.playing = true;
    this.setVstActive(true);
    this.updateMasterRouting();
    this.startBeatEntries(project, startTime);
    this.launchAudioClipsAtSeek(project, seek, startTime);

    this.timer = setInterval(() => this.tick(), LOOKAHEAD_MS);
    const loop = () => {
      this.follow();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.playing && this.ctx) this.lastStopStep = this.positionStep;
    this.startToken += 1;
    this.playing = false;
    this.stopLiveClips();
    this.stopBeatEntries();
    this.setVstActive(false);
    this.updateMasterRouting();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    cancelAnimationFrame(this.raf);
    this.queue = [];
    this.drawnStep = -1;
    this.drawnPatternStep = -1;
    this.skippedBeats.clear();
    this.onStep?.(-1);
    this.onStop?.();
  }

  /** Время AudioContext, когда транспорт реально стартовал (для записи). */
  get transportStartTime(): number {
    return this.playbackStartTime;
  }

  /** Стартовая позиция таймлайна в шагах (ползунок перемотки). */
  get startPositionStep(): number {
    return this.seekStep;
  }

  /** Текущая позиция таймлайна в шагах (во время игры — по часам AudioContext). */
  get positionStep(): number {
    if (!this.playing || !this.ctx) return this.seekStep;
    const sd = stepDuration(this.getProject().bpm);
    return Math.max(0, (this.ctx.currentTime - this.timelineOrigin) / sd);
  }

  /** Позиция таймлайна в момент последней остановки. */
  get stoppedAtStep(): number {
    return this.lastStopStep;
  }

  /** Задаёт стартовую позицию (без перезапуска; для перемотки во время игры — seek). */
  setStartPositionStep(step: number): void {
    this.seekStep = clampTimelineStep(step);
  }

  /** Перематывает транспорт: если играет — перезапускает с новой позиции. */
  async seek(step: number): Promise<void> {
    this.seekStep = clampTimelineStep(step);
    if (!this.playing) return;

    this.startToken += 1;
    this.playing = false;
    this.stopLiveClips();
    this.stopBeatEntries();
    this.setVstActive(false);
    this.updateMasterRouting();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    cancelAnimationFrame(this.raf);
    this.queue = [];
    this.drawnStep = -1;
    this.drawnPatternStep = -1;
    await this.start();
  }

  toggle(): void {
    if (this.playing) this.stop();
    else void this.start();
  }

  /** Включает/выключает одиночное прослушивание дорожки (слышна только она). */
  setAudition(trackId: string | null): void {
    if (this.auditionTrackId === trackId) return;
    this.auditionTrackId = trackId;
    // Уже звучащие клипы других дорожек (например, запись голоса) глушим сразу,
    // не дожидаясь их естественного конца.
    this.stopLiveClips(trackId);
  }

  /** Слышимость с учётом одиночного прослушивания; если дорожки нет в паттерне — обычная. */
  private isTrackAudible(track: Track, tracks: Track[]): boolean {
    if (this.auditionTrackId && tracks.some((item) => item.id === this.auditionTrackId)) {
      return track.id === this.auditionTrackId;
    }
    return isAudible(track, tracks);
  }

  // -------------------------------------------------------------------------
  // Realtime VST-потоки
  // -------------------------------------------------------------------------

  private setVstActive(active: boolean): void {
    for (const entry of this.vstEntries.values()) entry.runtime.setActive(active);
    this.masterVst?.runtime.setActive(active);
    for (const group of this.groupEntries.values()) group.vst?.runtime.setActive(active);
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

  private stopLiveClips(keepTrackId: string | null = null): void {
    if (this.liveClipStops.size === 0) return;
    for (const [stop, trackId] of [...this.liveClipStops]) {
      if (keepTrackId && trackId === keepTrackId) continue;
      this.liveClipStops.delete(stop);
      try {
        stop();
      } catch {
        // Ничего.
      }
    }
  }

  /** Закрывает все VST-потоки (например, при смене проекта). */
  async disposeVstStreams(): Promise<void> {
    this.startToken += 1;
    this.stopLiveClips();
    this.stopBeatEntries();
    if (this.vstSyncPromise) {
      try {
        await this.vstSyncPromise;
      } catch {
        // Ничего.
      }
    }
    for (const trackId of [...this.vstEntries.keys()]) this.removeVstEntry(trackId);
    this.removeMasterVst();
    for (const groupId of [...this.groupEntries.keys()]) this.removeGroupEntry(groupId);
    this.vstFailed.clear();
    this.masterVstFailed = null;
  }

  private collectLiveVstTracks(project: Project): Map<string, { track: Track; slot: VstSlot }> {
    const result = new Map<string, { track: Track; slot: VstSlot }>();
    // Живой VST-поток держать у всех дорожек всех паттернов проекта,
    // а не только у активного паттерна и сцены — звук плагинов должен
    // появляться и при написании трека, а не только при прогоне.
    for (const pattern of project.patterns) {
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

  /** Режим VST-потока: инструментом может быть только дорожка с нотами. */
  private vstModeForTrack(track: Track, slot: VstSlot): VstStreamMode {
    if (slot.kind !== "instrument") return "effect";
    return track.kind === "instrument" || track.kind === "sampler" ? "instrument" : "effect";
  }

  private async doSyncVstStreams(): Promise<void> {
    const project = this.getProject();
    const desired = this.collectLiveVstTracks(project);
    const api = bridge()?.vst;
    const allowCreate = this.playing || this.vstForceOpen;

    // 0. Групповые узлы (без VST) должны существовать до маршрутизации треков.
    this.syncGroupGraph(project, allowCreate);

    if (!api) {
      for (const trackId of [...this.vstEntries.keys()]) this.removeVstEntry(trackId);
      this.removeMasterVst();
      for (const groupId of [...this.groupEntries.keys()]) this.removeGroupEntry(groupId);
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
      const mode: VstStreamMode = this.vstModeForTrack(target.track, slot);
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
    for (const [trackId, target] of desired) {
      const { track, slot } = target;
      const mode: VstStreamMode = this.vstModeForTrack(track, slot);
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
        const outputGroupId = this.resolveTrackGroupId(track, project);
        if (existing.outputGroupId !== outputGroupId) {
          existing.outputGroupId = outputGroupId;
          this.rewireTrackEntryOutput(existing, track, outputGroupId);
          existing.effectsSig = effectsSig;
        } else if (existing.effectsSig !== effectsSig) {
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
          bpm: project.bpm,
          onError: (message) => console.warn(`[vst-stream] ${slot.name}: ${message}`),
        });

        // Пока плагин открывался, проект или настройки могли измениться.
        const liveProject = this.getProject();
        const currentTarget = this.collectLiveVstTracks(liveProject).get(trackId);
        if (!currentTarget) {
          void runtime.dispose();
          continue;
        }
        const currentSlot = currentTarget.slot;
        const currentMode: VstStreamMode = this.vstModeForTrack(currentTarget.track, currentSlot);
        if (
          `${vstSlotKey(currentSlot)}|${currentMode}` !== key ||
          (currentSlot.state || "") !== stateSig ||
          bufferBlocks !== this.vstBufferBlocks
        ) {
          void runtime.dispose();
          this.vstSyncQueued = true;
          continue;
        }

        const outputGroupId = this.resolveTrackGroupId(currentTarget.track, liveProject);
        const entry = this.createVstEntry(
          trackId,
          currentTarget.track,
          runtime,
          key,
          stateSig,
          slotSig,
          effectsSig,
          bufferBlocks,
          outputGroupId
        );
        this.vstEntries.set(trackId, entry);
        this.vstFailed.delete(trackId);
        runtime.setActive(this.playing);
      } catch (error) {
        console.warn(`[vst-stream] не удалось открыть ${slot.name}:`, error);
        this.vstFailed.set(trackId, { sig: failSig, at: Date.now() });
      }
    }

    await this.syncMasterVst(project, allowCreate);
    await this.syncGroupVsts(project, allowCreate);
  }

  /** Возвращает активный мастер-слот VST3 (только эффект). */
  private resolveMasterSlot(project: Project): VstSlot | null {
    const slot = project.masterVst;
    if (!slot || !slot.enabled || !slot.path) return null;
    if (slot.kind === "instrument") return null;
    return slot;
  }

  /** Синхронизирует VST-поток мастер-шины. */
  private async syncMasterVst(project: Project, allowCreate: boolean): Promise<void> {
    const slot = this.resolveMasterSlot(project);
    const key = slot ? `${vstSlotKey(slot)}|effect` : "";
    const stateSig = slot ? slot.state || "" : "";

    if (this.masterVst) {
      if (
        !slot ||
        this.masterVst.key !== key ||
        this.masterVst.stateSig !== stateSig ||
        this.masterVst.bufferBlocks !== this.vstBufferBlocks
      ) {
        this.removeMasterVst();
      }
    }
    if (!slot) return;

    const slotSig = this.slotSignature(slot);
    if (this.masterVst) {
      if (this.masterVst.slotSig !== slotSig) {
        this.masterVst.slotSig = slotSig;
        void this.masterVst.runtime.configure(slot).catch((error) => {
          console.warn("[vst-stream] master configure:", error);
        });
      }
      return;
    }

    if (!allowCreate) return;

    const failSig = `${key}|${stateSig}`;
    if (
      this.masterVstFailed &&
      this.masterVstFailed.sig === failSig &&
      Date.now() - this.masterVstFailed.at < 5000
    ) {
      return;
    }

    const bufferBlocks = this.vstBufferBlocks;
    try {
      const { ctx } = this.ensure();
      const runtime = await createVstStream(ctx, slot, "effect", {
        latencyBlocks: bufferBlocks,
        bpm: this.getProject().bpm,
        onError: (message) => console.warn(`[vst-stream] master: ${message}`),
      });

      const currentSlot = this.resolveMasterSlot(this.getProject());
      if (
        !currentSlot ||
        `${vstSlotKey(currentSlot)}|effect` !== key ||
        (currentSlot.state || "") !== stateSig ||
        bufferBlocks !== this.vstBufferBlocks
      ) {
        void runtime.dispose();
        this.vstSyncQueued = true;
        return;
      }

      this.masterVst = {
        key,
        stateSig,
        slotSig: this.slotSignature(currentSlot),
        bufferBlocks,
        runtime,
      };
      this.masterVstFailed = null;
      runtime.setActive(this.playing);
      this.updateMasterRouting();
    } catch (error) {
      console.warn(`[vst-stream] не удалось открыть мастер-${slot.name}:`, error);
      this.masterVstFailed = { sig: failSig, at: Date.now() };
    }
  }

  private removeMasterVst(): void {
    const entry = this.masterVst;
    if (!entry) return;
    this.masterVst = null;
    entry.runtime.setActive(false);
    try {
      entry.runtime.output.disconnect();
    } catch {
      // Ничего.
    }
    void entry.runtime.dispose();
    this.updateMasterRouting();
  }

  /**
   * Пересобирает маршрутизацию мастер-шины:
   * с плагином — master → VST-поток → limiter; без него (или на паузе) — master → limiter.
   */
  private updateMasterRouting(): void {
    if (!this.ctx || !this.master || !this.limiter) return;
    try {
      this.master.disconnect();
    } catch {
      // Ничего.
    }
    const entry = this.masterVst;
    if (entry && this.playing) {
      try {
        entry.runtime.output.disconnect();
      } catch {
        // Ничего.
      }
      this.master.connect(entry.runtime.input);
      entry.runtime.output.connect(this.limiter);
    } else {
      if (entry) {
        try {
          entry.runtime.output.disconnect();
        } catch {
          // Ничего.
        }
      }
      this.master.connect(this.limiter);
    }
  }

  // -------------------------------------------------------------------------
  // Групповые шины
  // -------------------------------------------------------------------------

  /** Активный VST3-эффект шины (мастер/группа): только включённые эффекты. */
  private resolveBusVstSlot(slot: VstSlot | null | undefined): VstSlot | null {
    if (!slot || !slot.enabled || !slot.path) return null;
    if (slot.kind === "instrument") return null;
    return slot;
  }

  private resolveTrackGroupId(track: Track, project: Project): string | null {
    const groupId = track.groupId;
    if (!groupId) return null;
    return project.groups.some((group) => group.id === groupId) ? groupId : null;
  }

  /** Проверяет, что группа может идти в parentId без цикла и «висячих» ссылок. */
  private resolveGroupParentId(group: GroupBus, groupsById: Map<string, GroupBus>): string | null {
    const parentId = group.parentId;
    if (!parentId || parentId === group.id || !groupsById.has(parentId)) return null;
    const seen = new Set<string>();
    let cursor: string | null = parentId;
    while (cursor) {
      if (cursor === group.id) return null;
      if (seen.has(cursor)) return null;
      seen.add(cursor);
      const parent = groupsById.get(cursor);
      if (!parent) break;
      cursor = parent.parentId;
    }
    return parentId;
  }

  /** Создаёт/обновляет/удаляет узлы групповых шин (без VST-потоков). */
  private syncGroupGraph(project: Project, allowEnsure = false): void {
    const groupsById = new Map(project.groups.map((group) => [group.id, group]));
    for (const groupId of [...this.groupEntries.keys()]) {
      if (!groupsById.has(groupId)) this.removeGroupEntry(groupId);
    }
    if (!this.ctx || !this.master) {
      if (!allowEnsure || project.groups.length === 0) return;
      this.ensure();
    }
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;

    // Сначала создаём все узлы, чтобы дочерние группы могли подключиться к родителям.
    for (const group of project.groups) {
      let entry = this.groupEntries.get(group.id);
      if (!entry) {
        const input = ctx.createGain();
        const gain = ctx.createGain();
        const panner = ctx.createStereoPanner();
        input.connect(gain);
        gain.connect(panner);
        panner.connect(master);
        entry = {
          groupId: group.id,
          parentId: null,
          input,
          gain,
          panner,
          vst: null,
          vstFailed: null,
        };
        this.groupEntries.set(group.id, entry);
      }
      entry.gain.gain.value = group.mute ? 0 : group.volume;
      entry.panner.pan.value = group.pan;
    }

    // Затем перестраиваем маршрутизацию только у групп, у которых изменился родитель.
    for (const group of project.groups) {
      const entry = this.groupEntries.get(group.id);
      if (!entry) continue;
      const desiredParentId = this.resolveGroupParentId(group, groupsById);
      if (entry.parentId !== desiredParentId) {
        entry.parentId = desiredParentId;
        this.updateGroupRouting(entry);
      }
    }
  }

  /** Переподключает выход VST-потока дорожки к группе или мастеру. */
  private rewireTrackEntryOutput(
    entry: LiveVstEntry,
    track: Track,
    outputGroupId: string | null
  ): void {
    for (const send of entry.sends) {
      try {
        send.disconnect();
      } catch {
        // Ничего.
      }
    }
    try {
      entry.panner.disconnect();
    } catch {
      // Ничего.
    }
    const groupEntry = outputGroupId ? this.groupEntries.get(outputGroupId) : null;
    const target = groupEntry ? groupEntry.input : this.master;
    if (target) {
      try {
        entry.panner.connect(target);
      } catch {
        // Ничего.
      }
    }
    entry.sends = this.buildSends(track, entry.panner);
  }

  /** Маршрутизация выхода группы: panner → VST-поток → родительская группа или мастер. */
  private updateGroupRouting(entry: LiveGroupEntry): void {
    const parentEntry = entry.parentId ? this.groupEntries.get(entry.parentId) : null;
    const destination = parentEntry ? parentEntry.input : this.master;
    try {
      entry.panner.disconnect();
    } catch {
      // Ничего.
    }
    if (entry.vst) {
      try {
        entry.vst.runtime.output.disconnect();
      } catch {
        // Ничего.
      }
      entry.panner.connect(entry.vst.runtime.input);
      if (destination) entry.vst.runtime.output.connect(destination);
    } else if (destination) {
      entry.panner.connect(destination);
    }
  }

  private removeGroupVst(entry: LiveGroupEntry): void {
    const vst = entry.vst;
    if (!vst) return;
    entry.vst = null;
    vst.runtime.setActive(false);
    try {
      vst.runtime.output.disconnect();
    } catch {
      // Ничего.
    }
    void vst.runtime.dispose();
    this.updateGroupRouting(entry);
  }

  private removeGroupEntry(groupId: string): void {
    const entry = this.groupEntries.get(groupId);
    if (!entry) return;
    this.groupEntries.delete(groupId);
    if (entry.vst) {
      entry.vst.runtime.setActive(false);
      try {
        entry.vst.runtime.output.disconnect();
      } catch {
        // Ничего.
      }
      void entry.vst.runtime.dispose();
      entry.vst = null;
    }
    try {
      entry.input.disconnect();
    } catch {
      // Ничего.
    }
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
  }

  /** Синхронизирует VST-потоки групповых шин. */
  private async syncGroupVsts(project: Project, allowCreate: boolean): Promise<void> {
    for (const group of project.groups) {
      const entry = this.groupEntries.get(group.id);
      if (!entry) continue;

      const slot = this.resolveBusVstSlot(group.vst);
      const key = slot ? `${vstSlotKey(slot)}|effect` : "";
      const stateSig = slot ? slot.state || "" : "";

      if (entry.vst) {
        if (
          !slot ||
          entry.vst.key !== key ||
          entry.vst.stateSig !== stateSig ||
          entry.vst.bufferBlocks !== this.vstBufferBlocks
        ) {
          this.removeGroupVst(entry);
        }
      }
      if (!slot) continue;

      const slotSig = this.slotSignature(slot);
      if (entry.vst) {
        if (entry.vst.slotSig !== slotSig) {
          entry.vst.slotSig = slotSig;
          void entry.vst.runtime.configure(slot).catch((error) => {
            console.warn("[vst-stream] group configure:", error);
          });
        }
        continue;
      }

      if (!allowCreate) continue;

      const failSig = `${key}|${stateSig}`;
      if (
        entry.vstFailed &&
        entry.vstFailed.sig === failSig &&
        Date.now() - entry.vstFailed.at < 5000
      ) {
        continue;
      }

      const bufferBlocks = this.vstBufferBlocks;
      try {
        const { ctx } = this.ensure();
        const runtime = await createVstStream(ctx, slot, "effect", {
          latencyBlocks: bufferBlocks,
          bpm: this.getProject().bpm,
          onError: (message) => console.warn(`[vst-stream] group ${group.name}: ${message}`),
        });

        const currentGroup = this.getProject().groups.find((item) => item.id === group.id);
        const currentEntry = this.groupEntries.get(group.id);
        if (!currentGroup || !currentEntry) {
          void runtime.dispose();
          continue;
        }
        const currentSlot = this.resolveBusVstSlot(currentGroup.vst);
        if (
          !currentSlot ||
          `${vstSlotKey(currentSlot)}|effect` !== key ||
          (currentSlot.state || "") !== stateSig ||
          bufferBlocks !== this.vstBufferBlocks
        ) {
          void runtime.dispose();
          this.vstSyncQueued = true;
          continue;
        }

        currentEntry.vst = {
          key,
          stateSig,
          slotSig: this.slotSignature(currentSlot),
          bufferBlocks,
          runtime,
        };
        currentEntry.vstFailed = null;
        runtime.setActive(this.playing);
        this.updateGroupRouting(currentEntry);
      } catch (error) {
        console.warn(`[vst-stream] не удалось открыть группу ${group.name}:`, error);
        entry.vstFailed = { sig: failSig, at: Date.now() };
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
    bufferBlocks: number,
    outputGroupId: string | null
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
    const groupEntry = outputGroupId ? this.groupEntries.get(outputGroupId) : null;
    panner.connect(groupEntry ? groupEntry.input : master);
    const sends = this.buildSends(track, panner);
    return {
      trackId,
      key,
      stateSig,
      slotSig,
      effectsSig,
      bufferBlocks,
      outputGroupId,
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

  private buildLiveHooks(project: Project): LiveScheduleHooks | undefined {
    const vstTargets = new Map<string, AudioNode>();
    const groupTargets = new Map<string, AudioNode>();
    const vstInstruments = new Set<string>();
    for (const [trackId, entry] of this.vstEntries) {
      if (entry.runtime.mode === "instrument") vstInstruments.add(trackId);
      else vstTargets.set(trackId, entry.runtime.input);
    }
    for (const pattern of project.patterns) {
      for (const track of pattern.tracks) {
        if (!track.groupId) continue;
        const groupEntry = this.groupEntries.get(track.groupId);
        if (groupEntry) groupTargets.set(track.id, groupEntry.input);
      }
    }
    const hooks: LiveScheduleHooks = { vstTargets, groupTargets, vstInstruments };
    hooks.isAudible = (track, tracks) => this.isTrackAudible(track, tracks);
    hooks.onAudioClipStarted = (stop, trackId) => {
      if (this.auditionTrackId && trackId !== this.auditionTrackId) {
        stop();
        return () => undefined;
      }
      this.liveClipStops.set(stop, trackId);
      return () => {
        this.liveClipStops.delete(stop);
      };
    };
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

  // -------------------------------------------------------------------------
  // Готовый бит (дорожка kind = "beat")
  // -------------------------------------------------------------------------

  private activeBeatTracks(project: Project): { tracks: Track[]; beats: BeatTrack[] } {
    const pattern =
      project.patterns.find((item) => item.id === project.activePatternId) || project.patterns[0];
    const tracks = pattern?.tracks ?? [];
    return {
      tracks,
      beats: tracks.filter((track): track is BeatTrack => track.kind === "beat"),
    };
  }

  /** Подпись структуры бита: её изменение требует перезапуска источника. */
  private beatKey(track: BeatTrack): string {
    const vst =
      track.vst && track.vst.enabled && track.vst.path
        ? `${vstSlotKey(track.vst)}|${track.vst.kind ?? "effect"}|${track.vst.state || ""}`
        : "";
    return `${track.sampleId}|${track.startStep}|${track.groupId ?? ""}|${vst}`;
  }

  private automationStep(): number {
    if (this.drawnPatternStep >= 0) return this.drawnPatternStep;
    const project = this.getProject();
    const pattern =
      project.patterns.find((item) => item.id === project.activePatternId) || project.patterns[0];
    const length = pattern?.length || 16;
    return Math.floor(this.positionStep) % length;
  }

  private applyBeatControls(
    entry: LiveBeatEntry,
    track: BeatTrack,
    audible: boolean,
    at: number,
    immediate = false
  ): void {
    const step = this.automationStep();
    const autoVol = getAutomatedValue(track.automation?.volume, step, track.volume);
    const panNorm = getAutomatedValue(track.automation?.pan, step, (track.pan + 1) / 2);
    const targetVol = audible ? Math.min(1, Math.max(0, autoVol)) : 0;
    const targetPan = Math.min(1, Math.max(-1, panNorm * 2 - 1));
    if (Math.abs(entry.volume - targetVol) > 0.0005) {
      entry.volume = targetVol;
      if (immediate) entry.handle.setVolume(targetVol);
      else entry.handle.setVolume(targetVol, at);
    }
    if (Math.abs(entry.pan - targetPan) > 0.0005) {
      entry.pan = targetPan;
      if (immediate) entry.handle.setPan(targetPan);
      else entry.handle.setPan(targetPan, at);
    }
  }

  private createBeatEntry(
    track: BeatTrack,
    audible: boolean,
    at: number,
    live: LiveScheduleHooks | undefined,
    buses: { reverbBus: AudioNode; delayBus: AudioNode },
    offsetSeconds = 0
  ): LiveBeatEntry | null {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return null;
    const buffer = getBuffer(track.sampleId);
    if (!buffer) return null;
    const handle = startBeatTrack(
      ctx,
      master,
      buffer,
      track,
      at,
      buses.reverbBus,
      buses.delayBus,
      live?.vstTargets?.get(track.id),
      live?.groupTargets?.get(track.id),
      offsetSeconds
    );
    const entry: LiveBeatEntry = {
      key: this.beatKey(track),
      handle,
      volume: track.mute ? 0 : track.volume,
      pan: track.pan,
      loop: track.loop,
    };
    this.applyBeatControls(entry, track, audible, ctx.currentTime, true);
    return entry;
  }

  /**
   * Определяет момент старта и смещение внутри сэмпла бита относительно
   * текущей позиции таймлайна. null — нецикличный бит уже закончился.
   */
  private resolveBeatStart(
    track: BeatTrack,
    now: number
  ): { at: number; offsetSeconds: number } | null {
    const sd = stepDuration(this.getProject().bpm);
    const timelineStart = this.timelineOrigin + track.startStep * sd;
    if (timelineStart >= now) return { at: timelineStart, offsetSeconds: 0 };
    const buffer = getBuffer(track.sampleId);
    const elapsed = now - timelineStart;
    if (track.loop && buffer && buffer.duration > 0) {
      return { at: now, offsetSeconds: elapsed % buffer.duration };
    }
    if (buffer && elapsed < buffer.duration) {
      return { at: now, offsetSeconds: elapsed };
    }
    return null;
  }

  /** Запускает все биты активного паттерна на старте воспроизведения. */
  private startBeatEntries(project: Project, at: number): void {
    this.stopBeatEntries();
    const { tracks, beats } = this.activeBeatTracks(project);
    if (beats.length === 0) return;
    const buses = { reverbBus: this.reverbBus!, delayBus: this.delayBus! };
    const live = this.buildLiveHooks(project);
    for (const track of beats) {
      const resolved = this.resolveBeatStart(track, at);
      if (!resolved) {
        this.skippedBeats.add(`${track.id}|${this.beatKey(track)}|0`);
        continue;
      }
      const entry = this.createBeatEntry(
        track,
        this.isTrackAudible(track, tracks),
        resolved.at,
        live,
        buses,
        resolved.offsetSeconds
      );
      if (entry) this.beatEntries.set(track.id, entry);
    }
  }

  /** Запускает аудиоклипы, звучащие в точке перемотки. */
  private launchAudioClipsAtSeek(project: Project, seekStep: number, startTime: number): void {
    const pattern =
      project.patterns.find((item) => item.id === project.activePatternId) || project.patterns[0];
    if (!pattern || !this.ctx || !this.master || !this.reverbBus || !this.delayBus) return;
    const live = this.buildLiveHooks(project);
    startAudioClipsAtSeek(
      this.ctx,
      this.master,
      project,
      pattern,
      seekStep,
      startTime,
      this.reverbBus,
      this.delayBus,
      live
    );
  }

  private stopBeatEntries(): void {
    for (const entry of this.beatEntries.values()) entry.handle.stop();
    this.beatEntries.clear();
  }

  /** Синхронизирует звучащие биты с проектом: громкость, мьют, соло, правки дорожки. */
  private syncBeatEntries(project: Project, ctx: AudioContext): void {
    const { tracks, beats } = this.activeBeatTracks(project);
    if (beats.length === 0 && this.beatEntries.size === 0) return;

    const desired = new Map<string, BeatTrack>();
    for (const track of beats) {
      if (getBuffer(track.sampleId)) desired.set(track.id, track);
    }

    for (const [trackId, entry] of [...this.beatEntries]) {
      const track = desired.get(trackId);
      if (!track || entry.key !== this.beatKey(track)) {
        entry.handle.stop();
        this.beatEntries.delete(trackId);
      }
    }
    if (desired.size === 0) return;

    const buses = { reverbBus: this.reverbBus!, delayBus: this.delayBus! };
    const live = this.buildLiveHooks(project);
    const now = ctx.currentTime;
    for (const [trackId, track] of desired) {
      let entry = this.beatEntries.get(trackId);
      if (entry) {
        // Дорожка могла сменить цикл на лету: выключение цикла даёт биту
        // доиграть текущий проход до конца файла и остановиться.
        if (entry.loop !== track.loop) {
          entry.handle.setLoop(track.loop);
          entry.loop = track.loop;
        }
        if (entry.handle.ended) {
          this.beatEntries.delete(trackId);
          if (!track.loop) this.skippedBeats.add(`${trackId}|${entry.key}|0`);
          entry = undefined;
        }
      }
      if (!entry) {
        const key = this.beatKey(track);
        const skippedKey = `${trackId}|${key}|${track.loop ? 1 : 0}`;
        if (this.skippedBeats.has(skippedKey)) continue;

        const resolved = this.resolveBeatStart(track, now + 0.02);
        if (!resolved) {
          this.skippedBeats.add(skippedKey);
          continue;
        }

        const created = this.createBeatEntry(
          track,
          this.isTrackAudible(track, tracks),
          resolved.at,
          live,
          buses,
          resolved.offsetSeconds
        );
        if (!created) continue;
        entry = created;
        this.beatEntries.set(trackId, entry);
      }
      this.applyBeatControls(entry, track, this.isTrackAudible(track, tracks), now);
    }
  }

  private tick(): void {
    if (!this.ctx || !this.master || !this.playing) return;

    const buses = this.ensure();
    const project = this.getProject();
    // Живое обновление групповых шин (громкость/панорама/мьют, новые/удалённые группы).
    this.syncGroupGraph(project);
    this.syncBeatEntries(project, this.ctx);

    const scene = project.scenes.find((s) => s.id === project.activeSceneId) || project.scenes[0];
    const sequence =
      scene && scene.sequence.length > 0 ? scene.sequence : [project.activePatternId];

    const firstPatternLength = project.patterns.find((p) => p.id === sequence[0])?.length || 16;

    const sd = stepDuration(project.bpm);
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD;
    const live = this.buildLiveHooks(project);

    while (this.nextTime < horizon) {
      // Шагаем по позиции таймлайна от начала (с учётом перемотки и длины сцены).
      const position = this.step >= 0 ? this.step : 0;
      const currentSeqIndex = Math.floor(position / firstPatternLength) % sequence.length;
      const currentPatternId = sequence[currentSeqIndex];
      const currentPattern =
        project.patterns.find((p) => p.id === currentPatternId) || project.patterns[0]!;

      const scheduledStep = position % currentPattern.length;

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
        live,
        position
      );

      this.queue.push({
        step: position,
        patternStep: scheduledStep,
        time: this.nextTime + swing,
      });
      this.nextTime += sd;
      this.step += 1;
    }

    if (this.queue.length > 64) this.queue.splice(0, this.queue.length - 64);
  }

  private follow(): void {
    if (!this.ctx || this.queue.length === 0) return;
    const now = this.ctx.currentTime;
    let current = -1;
    let patternStep = -1;
    while (this.queue.length > 0 && (this.queue[0] as { time: number }).time <= now) {
      const item = this.queue.shift() as { step: number; patternStep: number; time: number };
      current = item.step;
      patternStep = item.patternStep;
    }
    if (current === -1 || current === this.drawnStep) return;
    this.drawnStep = current;
    this.drawnPatternStep = patternStep;
    // Наружу отдаём абсолютную позицию таймлайна: ползунок и воспроизведение
    // используют одну систему координат.
    this.onStep?.(current, patternStep);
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

  /**
   * Предзапуск записи как в FL Studio: отбивает метрономом заданное число
   * долей до старта транспорта. onBeat получает число оставшихся долей.
   */
  startCountIn(bpm: number, beats: number, onBeat?: (remaining: number) => void): CountInHandle {
    const count = Math.max(0, Math.round(beats));
    if (count === 0) {
      return { promise: Promise.resolve(true), cancel: () => undefined };
    }
    const { ctx, master } = this.ensure();
    void ctx.resume();

    const bus = ctx.createGain();
    bus.gain.value = 0.9;
    bus.connect(master);

    const beatSeconds = 60 / Math.max(40, bpm);
    const startAt = ctx.currentTime + 0.12;
    for (let i = 0; i < count; i++) {
      click(ctx, bus, startAt + i * beatSeconds, i % 4 === 0, () => undefined);
    }

    const timers: ReturnType<typeof setTimeout>[] = [];
    let settled = false;
    let resolvePromise: (completed: boolean) => void = () => undefined;
    const promise = new Promise<boolean>((resolve) => {
      resolvePromise = resolve;
    });

    const cleanup = (): void => {
      for (const timer of timers) clearTimeout(timer);
      try {
        bus.disconnect();
      } catch {
        // Ничего.
      }
    };

    if (onBeat) {
      for (let i = 0; i < count; i++) {
        const delay = Math.max(0, (startAt - ctx.currentTime + i * beatSeconds) * 1000);
        timers.push(
          setTimeout(() => {
            if (!settled) onBeat(count - i);
          }, delay)
        );
      }
    }

    const endDelay = Math.max(0, (startAt - ctx.currentTime + count * beatSeconds) * 1000);
    timers.push(
      setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(true);
      }, endDelay)
    );

    return {
      promise,
      cancel() {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(false);
      },
    };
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
