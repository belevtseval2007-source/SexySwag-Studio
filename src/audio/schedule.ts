import type { Project, Pattern, Track, AutomationPoint, TrackEffects, Note } from "../types";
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
  groupTarget?: AudioNode
) {
  const gain = ctx.createGain();
  gain.gain.value = volume;
  let tail: AudioNode = gain;

  if (pan !== 0) {
    const panner = ctx.createStereoPanner();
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
    dispose() {
      gain.disconnect();
      if (tail !== gain) tail.disconnect();
    },
  };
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
  live?: LiveScheduleHooks
): number {
  const sd = stepDuration(project.bpm);
  const swingOffset = step % 2 === 1 ? project.swing * sd : 0;
  const at = time + swingOffset;

  if (metronome && step % STEPS_PER_BEAT === 0) {
    click(ctx, dest, at, step % (STEPS_PER_BEAT * 4) === 0, () => undefined);
  }

  for (const track of pattern.tracks) {
    if (!isAudible(track, pattern.tracks)) continue;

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
