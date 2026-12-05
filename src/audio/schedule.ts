// Планирование одного шага секвенсора. Используется и живым движком, и офлайн-экспортёром,
// поэтому здесь нет обращений к AudioContext конкретного типа — только BaseAudioContext.
import type { Project, Track } from '../types';
import { triggerDrum, click } from './drums';
import { playNote } from './synth';

export const STEPS_PER_BEAT = 4;

/** Длительность одного шага (16-й ноты) в секундах. */
export function stepDuration(bpm: number): number {
  return 60 / bpm / STEPS_PER_BEAT;
}

/** Соло работает как фильтр: если есть хотя бы одна дорожка в соло, слышны только они. */
export function isAudible(track: Track, tracks: Track[]): boolean {
  const anySolo = tracks.some((item) => item.solo);
  return !track.mute && (!anySolo || track.solo);
}

/** Создаёт цепочку «громкость + панорама» для одного голоса и возвращает узел-приёмник. */
function voiceChain(ctx: BaseAudioContext, dest: AudioNode, volume: number, pan: number) {
  const gain = ctx.createGain();
  gain.gain.value = volume;
  let tail: AudioNode = gain;
  if (pan !== 0) {
    const panner = ctx.createStereoPanner();
    panner.pan.value = pan;
    gain.connect(panner);
    tail = panner;
  }
  tail.connect(dest);
  return {
    input: gain as AudioNode,
    dispose() {
      gain.disconnect();
      if (tail !== gain) tail.disconnect();
    },
  };
}

/**
 * Ставит в очередь все события шага. Свинг применяется здесь, чтобы live-режим и экспорт звучали одинаково.
 * @returns смещение свинга в секундах (нужно визуализации, чтобы не считать заново)
 */
export function scheduleStep(
  ctx: BaseAudioContext,
  dest: AudioNode,
  project: Project,
  step: number,
  time: number,
  metronome: boolean,
): number {
  const sd = stepDuration(project.bpm);
  const swingOffset = step % 2 === 1 ? project.swing * sd : 0;
  const at = time + swingOffset;

  if (metronome && step % STEPS_PER_BEAT === 0) {
    click(ctx, dest, at, step % (STEPS_PER_BEAT * 4) === 0, () => undefined);
  }

  for (const track of project.tracks) {
    if (!isAudible(track, project.tracks)) continue;

    if (track.kind === 'drum') {
      if (!track.steps[step]) continue;
      const chain = voiceChain(ctx, dest, track.volume, track.pan);
      triggerDrum(ctx, chain.input, track.voice, at, 1, () => chain.dispose());
      continue;
    }

    for (const note of track.notes) {
      if (note.step !== step) continue;
      const chain = voiceChain(ctx, dest, track.volume, track.pan);
      playNote(ctx, chain.input, track.params, note.pitch, at, note.length * sd, note.velocity, () => chain.dispose());
    }
  }

  return swingOffset;
}
