import type {
  Project,
  Pattern,
  Track,
  AudioClip,
  AudioTrack,
  BeatTrack,
  AutomationPoint,
  TrackEffects,
  Note,
} from "../types";
import { triggerDrum, click } from "./drums";
import { playNote } from "./synth";
import { playSample, getBuffer } from "./sampler";

export const STEPS_PER_BEAT = 4;

export function stepDuration(bpm: number): number {
  return 60 / bpm / STEPS_PER_BEAT;
}

export function isAudible(track: Track, tracks: Track[]): boolean {
  const anySolo = tracks.some((item) => item.solo);
  return !track.mute && (!anySolo || track.solo);
}

export function getAutomatedValue(
  points: AutomationPoint[] | undefined,
  step: number,
  fallback: number
): number {
  if (!points || points.length === 0) return fallback;
  const sorted = [...points].sort((a, b) => a.step - b.step);
  if (step <= sorted[0].step) return sorted[0].value;
  if (step >= sorted[sorted.length - 1].step) return sorted[sorted.length - 1].value;

  for (let i = 0; i < sorted.length - 1; i++) {
    const p1 = sorted[i];
    const p2 = sorted[i + 1];
    if (step >= p1.step && step <= p2.step) {
      const t = (step - p1.step) / (p2.step - p1.step);
      return p1.value + (p2.value - p1.value) * t;
    }
  }
  return fallback;
}

/**
 * Хуки live-воспроизведения (не используются при офлайн-рендере).
 * Позволяют направить сухой сигнал дорожки в VST-поток и планировать MIDI
 * события VSTi-инструментов вместо встроенного синтезатора.
 */
export interface LiveScheduleHooks {
  /** trackId → вход VST-потока (эффект на дорожке). */
  vstTargets?: Map<string, AudioNode>;
  /** trackId → вход групповой шины (для дорожек без собственного VST-эффекта). */
  groupTargets?: Map<string, AudioNode>;
  /** Дорожки с активным VSTi-потоком (озвучиваются MIDI-событиями). */
  vstInstruments?: Set<string>;
  /** Планирование MIDI-ноты для VSTi: время at и длительность в секундах. */
  onVstNote?: (track: Track, note: Note, at: number, duration: number) => void;
  /** Обновление громкости/панорамы выходной шины VSTi-дорожки на шаге. */
  onVstInstrumentStep?: (track: Track, at: number, volume: number, pan: number) => void;
  /** Проверка слышимости дорожки с учётом одиночного прослушивания (по умолчанию isAudible). */
  isAudible?: (track: Track, tracks: Track[]) => boolean;
  /**
   * Регистрирует запущенный аудиоклип (live-режим) с ID его дорожки. Возвращает
   * функцию снятия с учёта; переданный stop() немедленно останавливает источник.
   */
  onAudioClipStarted?: (stop: () => void, trackId: string) => () => void;
}

/**
 * Создаёт цепочку узлов для дорожки.
 * Включает в себя: громкость, панораму и "посылы" (sends) на шины эффектов.
 * Если передан vstTarget — сухой сигнал уходит во вход VST-потока (посылки
 * тогда строятся уже после плагина, в движке).
 */
function voiceChain(
  ctx: BaseAudioContext,
  dest: AudioNode,
  volume: number,
  pan: number,
  trackEffects: TrackEffects,
  reverbBus?: AudioNode,
  delayBus?: AudioNode,
  vstTarget?: AudioNode,
  groupTarget?: AudioNode,
  forcePanner = false
) {
  const gain = ctx.createGain();
  gain.gain.value = volume;
  let tail: AudioNode = gain;
  let panner: StereoPannerNode | null = null;

  if (pan !== 0 || forcePanner) {
    panner = ctx.createStereoPanner();
    panner.pan.value = pan;
    gain.connect(panner);
    tail = panner;
  }

  if (vstTarget) {
    tail.connect(vstTarget);
  } else {
    // Сухой сигнал: в групповую шину, если назначена, иначе напрямую в мастер.
    tail.connect(groupTarget ?? dest);

    // Посылы на эффекты (параллельно)
    if (trackEffects?.reverb?.enabled && reverbBus && trackEffects.reverb.mix > 0) {
      const send = ctx.createGain();
      send.gain.value = trackEffects.reverb.mix;
      tail.connect(send);
      send.connect(reverbBus);
    }

    if (trackEffects?.delay?.enabled && delayBus && trackEffects.delay.mix > 0) {
      const send = ctx.createGain();
      send.gain.value = trackEffects.delay.mix;
      tail.connect(send);
      send.connect(delayBus);
    }
  }

  return {
    input: gain as AudioNode,
    gain,
    panner,
    dispose() {
      gain.disconnect();
      if (tail !== gain) tail.disconnect();
    },
  };
}

/**
 * Возвращает слышимые участки клипа (в шагах таймлайна): участки, перекрытые
 * более новыми клипами той же дорожки (запись поверх), из звучания исключаются.
 * Сами клипы при этом не изменяются — старый дубль остаётся в проекте.
 */
export function audibleClipSegments(
  clips: AudioClip[],
  index: number
): { start: number; end: number }[] {
  const clip = clips[index];
  if (!clip) return [];
  let segments = [{ start: clip.startStep, end: clip.startStep + clip.lengthSteps }];
  for (let newer = index + 1; newer < clips.length; newer++) {
    const other = clips[newer]!;
    const otherStart = other.startStep;
    const otherEnd = other.startStep + other.lengthSteps;
    if (otherEnd <= otherStart) continue;

    const next: { start: number; end: number }[] = [];
    for (const segment of segments) {
      if (otherEnd <= segment.start || otherStart >= segment.end) {
        next.push(segment);
        continue;
      }
      if (otherStart > segment.start) next.push({ start: segment.start, end: otherStart });
      if (otherEnd < segment.end) next.push({ start: otherEnd, end: segment.end });
    }
    segments = next;
    if (segments.length === 0) break;
  }
  return segments;
}

/** Управление уже запущенным готовым битом (live-режим и офлайн-рендер). */
export interface BeatPlayback {
  /** Останавливает источник и освобождает узлы. */
  stop(): void;
  /** Плавно меняет громкость дорожки (с учётом автоматизации/мьюта). */
  setVolume(value: number, at?: number): void;
  /** Плавно меняет панораму дорожки. */
  setPan(value: number, at?: number): void;
  /** Включает/выключает цикл на лету: при выключении бит доигрывает до конца файла. */
  setLoop(loop: boolean): void;
  /** true, если источник уже закончил звучание. */
  readonly ended: boolean;
}

/**
 * Запускает готовый бит: аудиофайл звучит целиком с начала воспроизведения,
 * при loop = true бесшовно повторяется, пока играет проект.
 */
export function startBeatTrack(
  ctx: BaseAudioContext,
  dest: AudioNode,
  buffer: AudioBuffer,
  track: BeatTrack,
  at: number,
  reverbBus?: AudioNode,
  delayBus?: AudioNode,
  vstTarget?: AudioNode,
  groupTarget?: AudioNode,
  offsetSeconds = 0
): BeatPlayback {
  const chain = voiceChain(
    ctx,
    dest,
    track.volume,
    track.pan,
    track.effects,
    reverbBus,
    delayBus,
    vstTarget,
    groupTarget,
    true
  );

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = track.loop;
  source.connect(chain.input);

  let disposed = false;
  let ended = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    ended = true;
    try {
      source.disconnect();
    } catch {
      // Источник уже мог быть отключён.
    }
    chain.dispose();
  };
  source.onended = dispose;
  if (offsetSeconds > 0) source.start(at, offsetSeconds);
  else source.start(at);

  return {
    stop() {
      try {
        source.stop();
      } catch {
        // Источник уже остановлен.
      }
      dispose();
    },
    setVolume(value, when) {
      const param = chain.gain.gain;
      const clamped = Math.min(1, Math.max(0, value));
      if (when === undefined) param.value = clamped;
      else param.setTargetAtTime(clamped, when, 0.015);
    },
    setPan(value, when) {
      if (!chain.panner) return;
      const clamped = Math.min(1, Math.max(-1, value));
      if (when === undefined) chain.panner.pan.value = clamped;
      else chain.panner.pan.setTargetAtTime(clamped, when, 0.015);
    },
    setLoop(loop) {
      source.loop = loop;
    },
    get ended() {
      return ended;
    },
  };
}

/**
 * Запускает слышимый участок аудиоклипа: создаёт цепочку дорожки и источник
 * AudioBufferSourceNode, который звучит с offset и определённую длительность.
 */
export function startAudioClipSegment(
  ctx: BaseAudioContext,
  dest: AudioNode,
  track: AudioTrack,
  clip: AudioClip,
  segment: { start: number; end: number },
  localStep: number,
  sd: number,
  startAt: number,
  reverbBus?: AudioNode,
  delayBus?: AudioNode,
  live?: LiveScheduleHooks,
  skipSeconds = 0
): void {
  const buffer = getBuffer(clip.sampleId);
  if (!buffer) return;

  const segmentOffsetSteps = segment.start - clip.startStep;
  const offsetSeconds = Math.max(0, (clip.offsetSteps + segmentOffsetSteps) * sd + skipSeconds);
  const available = buffer.duration - offsetSeconds;
  const lengthSeconds = Math.max(0, (segment.end - segment.start) * sd - skipSeconds);
  if (available <= 0 || lengthSeconds <= 0) return;
  const playSeconds = Math.min(lengthSeconds, available);

  const autoVol = getAutomatedValue(track.automation?.volume, localStep, track.volume);
  const currentPan = (track.pan + 1) / 2;
  const autoPanNorm = getAutomatedValue(track.automation?.pan, localStep, currentPan);
  const autoPan = autoPanNorm * 2 - 1;

  const chain = voiceChain(
    ctx,
    dest,
    autoVol,
    autoPan,
    track.effects,
    reverbBus,
    delayBus,
    live?.vstTargets?.get(track.id),
    live?.groupTargets?.get(track.id)
  );

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(chain.input);

  let unregister: (() => void) | null = null;
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister?.();
    chain.dispose();
  };
  if (live?.onAudioClipStarted) {
    unregister = live.onAudioClipStarted(() => {
      try {
        source.stop();
      } catch {
        // Источник уже остановлен.
      }
      try {
        source.disconnect();
      } catch {
        // Ничего.
      }
      dispose();
    }, track.id);
  }
  source.onended = dispose;
  source.start(startAt, offsetSeconds, playSeconds);
}

/**
 * Запускает аудиоклипы, которые при старте с позиции `seekStep` уже звучат
 * или начинаются в неполном первом шаге до следующей границы сетки.
 */
export function startAudioClipsAtSeek(
  ctx: BaseAudioContext,
  dest: AudioNode,
  project: Project,
  pattern: Pattern,
  seekStep: number,
  startTime: number,
  reverbBus?: AudioNode,
  delayBus?: AudioNode,
  live?: LiveScheduleHooks
): void {
  const sd = stepDuration(project.bpm);
  const seekSeconds = seekStep * sd;
  const seekEndSeconds = Math.ceil(seekStep - 1e-6) * sd;
  for (const track of pattern.tracks) {
    if (track.kind !== "audio") continue;
    const audible = live?.isAudible
      ? live.isAudible(track, pattern.tracks)
      : isAudible(track, pattern.tracks);
    if (!audible) continue;

    for (let index = 0; index < track.clips.length; index++) {
      const clip = track.clips[index] as AudioClip;
      for (const segment of audibleClipSegments(track.clips, index)) {
        const segStart = segment.start * sd;
        const segEnd = segment.end * sd;
        if (segEnd <= seekSeconds || segStart >= seekEndSeconds) continue;
        const skipSeconds = Math.max(0, seekSeconds - segStart);
        const startAt = startTime + Math.max(0, segStart - seekSeconds);
        const localStep = Math.floor(seekStep) % pattern.length;
        startAudioClipSegment(
          ctx,
          dest,
          track,
          clip,
          segment,
          localStep,
          sd,
          startAt,
          reverbBus,
          delayBus,
          live,
          skipSeconds
        );
      }
    }
  }
}

export function scheduleStep(
  ctx: BaseAudioContext,
  dest: AudioNode,
  project: Project,
  pattern: Pattern,
  step: number,
  time: number,
  metronome: boolean,
  reverbBus?: AudioNode,
  delayBus?: AudioNode,
  live?: LiveScheduleHooks,
  timelineStep?: number
): number {
  const sd = stepDuration(project.bpm);
  const swingOffset = step % 2 === 1 ? project.swing * sd : 0;
  const at = time + swingOffset;

  if (metronome && step % STEPS_PER_BEAT === 0) {
    click(ctx, dest, at, step % (STEPS_PER_BEAT * 4) === 0, () => undefined);
  }

  for (const track of pattern.tracks) {
    const audible = live?.isAudible
      ? live.isAudible(track, pattern.tracks)
      : isAudible(track, pattern.tracks);
    if (!audible) continue;

    const autoVol = getAutomatedValue(track.automation?.volume, step, track.volume);
    const currentPan = (track.pan + 1) / 2;
    const autoPanNorm = getAutomatedValue(track.automation?.pan, step, currentPan);
    const autoPan = autoPanNorm * 2 - 1;

    // VSTi-инструмент: ноты уходят в плагин как MIDI-события, без Web Audio-синтеза.
    if (live?.vstInstruments?.has(track.id) && "notes" in track) {
      live.onVstInstrumentStep?.(track, at, autoVol, autoPan);
      for (const note of track.notes) {
        if (note.step !== step) continue;
        live.onVstNote?.(track, note, at, note.length * sd);
      }
      continue;
    }

    const vstTarget = live?.vstTargets?.get(track.id);
    const groupTarget = live?.groupTargets?.get(track.id);

    if (track.kind === "drum") {
      if (!track.steps[step]) continue;
      const chain = voiceChain(
        ctx,
        dest,
        autoVol,
        autoPan,
        track.effects,
        reverbBus,
        delayBus,
        vstTarget,
        groupTarget
      );
      triggerDrum(ctx, chain.input, track.voice, at, 1, () => chain.dispose());
      continue;
    }

    if (track.kind === "sampler") {
      const buffer = getBuffer(track.sampleId);
      if (!buffer) continue;

      for (const note of track.notes) {
        if (note.step !== step) continue;
        const chain = voiceChain(
          ctx,
          dest,
          autoVol,
          autoPan,
          track.effects,
          reverbBus,
          delayBus,
          vstTarget,
          groupTarget
        );
        playSample(ctx, chain.input, buffer, at, note.pitch, note.velocity, () => chain.dispose());
      }
      continue;
    }

    // Готовый бит запускается целиком отдельно (см. startBeatTrack), не по шагам.
    if (track.kind === "beat") continue;

    if (track.kind === "audio") {
      // Аудиоклипы привязаны к абсолютному таймлайну транспорта: каждый слышимый
      // участок запускается один раз, когда транспорт доходит до его начала, и
      // звучит целиком, даже если длиннее паттерна или переходит через его границу.
      const clipStep = timelineStep ?? step;
      for (let index = 0; index < track.clips.length; index++) {
        const clip = track.clips[index] as AudioClip;
        for (const segment of audibleClipSegments(track.clips, index)) {
          if (Math.floor(segment.start + 1e-6) !== clipStep) continue;
          const fractional = Math.max(0, segment.start - clipStep);
          startAudioClipSegment(
            ctx,
            dest,
            track,
            clip,
            segment,
            step,
            sd,
            at + fractional * sd,
            reverbBus,
            delayBus,
            live
          );
        }
      }
      continue;
    }

    // Синтезатор
    const autoCutoff = getAutomatedValue(track.automation?.cutoff, step, track.params.cutoff);
    const modifiedParams = { ...track.params, cutoff: autoCutoff };

    for (const note of track.notes) {
      if (note.step !== step) continue;
      const chain = voiceChain(
        ctx,
        dest,
        autoVol,
        autoPan,
        track.effects,
        reverbBus,
        delayBus,
        vstTarget,
        groupTarget
      );
      playNote(
        ctx,
        chain.input,
        modifiedParams,
        note.pitch,
        at,
        note.length * sd,
        note.velocity,
        () => chain.dispose()
      );
    }
  }
  return swingOffset;
}
