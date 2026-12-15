// Live-превью VST через пересчёт.
// Воспроизведение VST в реальном времени через изолированный Node-процесс и IPC
// в этой архитектуре ненадёжно (задержка десятков мс/блок). Поэтому применяется
// прагматичный подход: при запуске и при изменении параметров плагина паттерн
// быстро рендерится через VST-хост и проигрывается из буфера. Задержка на
// старте ~0.3–1 с, но параметры и изменения слышны сразу.
import type { Pattern, Project, Track } from '../types';
import { scheduleStep, stepDuration, isAudible } from './schedule';
import { ReverbEffect, DelayEffect } from './effects';
import { processWithVst, renderVstInstrument } from './vst';
import { collectMidiEvents } from './wav';

const SAMPLE_RATE = 44100;

/**
 * Рендерит стерео-микс VST-дорожек активного паттерна (один проход, без лупов)
 * для live-превью. Возвращает Float32Array[] [L, R] или null, если VST нет.
 *
 * VST-инструменты и дорожки с VST-эффектами рендерятся через нативный хост;
 * сухие дорожки в превью не входят (они уже звучат живым Web Audio в движке).
 */
export async function renderVstPreview(project: Project): Promise<Float32Array[] | null> {
  const pattern = project.patterns.find((p) => p.id === project.activePatternId) || project.patterns[0];
  if (!pattern) return null;

  const sd = stepDuration(project.bpm);
  const totalSeconds = pattern.length * sd + 2; // +2 с хвост
  const frames = Math.ceil(SAMPLE_RATE * totalSeconds);
  const audible = pattern.tracks.filter((track) => isAudible(track, pattern.tracks));
  const vstTracks = audible.filter((track) => track.vst?.enabled);

  if (vstTracks.length === 0) return null;

  const stems: Float32Array[][] = [];

  for (const track of vstTracks) {
    const vst = track.vst;
    if (!vst) continue;
    if (vst.kind === 'instrument' && 'notes' in track) {
      // VSTi: MIDI-события → аудио через плагин.
      const events = collectMidiEvents(track, project, pattern, 1);
      const rendered = await renderVstInstrument(vst, events, frames, SAMPLE_RATE);
      if (!rendered.ok || !rendered.channels) continue;
      stems.push(rendered.channels.map((channel) => fitChannel(channel, frames)));
    } else if (vst.kind !== 'instrument') {
      // VST-эффект: дорожка рендерится сухим Web Audio стемом и прогоняется через плагин.
      const stem = await renderTracks(project, pattern, [track], frames);
      const processed = await processWithVst(vst, stem, SAMPLE_RATE, project.bpm);
      stems.push(processed.map((channel) => fitChannel(channel, frames)));
    }
  }

  if (stems.length === 0) return null;

  // Суммируем стемы без мастер-громкости и лимитера (их добавит движок).
  const mixL = new Float32Array(frames);
  const mixR = new Float32Array(frames);
  for (const stem of stems) {
    const l = stem[0] ?? new Float32Array(frames);
    const r = stem[1] ?? l;
    for (let i = 0; i < frames; i++) {
      mixL[i] += l[i] ?? 0;
      mixR[i] += r[i] ?? 0;
    }
  }
  return [mixL, mixR];
}

/** Рендерит выбранные дорожки сухим Web Audio в стерео-буфер (без VST-хука). */
async function renderTracks(
  project: Project,
  pattern: Pattern,
  tracks: Track[],
  frames: number,
): Promise<Float32Array[]> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const master = ctx.createGain();
  master.gain.value = 1;
  master.connect(ctx.destination);

  const reverbBus = ctx.createGain();
  const reverbEffect = new ReverbEffect(ctx);
  reverbBus.connect(reverbEffect.input);
  reverbEffect.output.connect(master);
  reverbEffect.setMix(1);

  const delayBus = ctx.createGain();
  const delayEffect = new DelayEffect(ctx);
  delayBus.connect(delayEffect.input);
  delayEffect.output.connect(master);
  delayEffect.setMix(1);

  const sd = stepDuration(project.bpm);
  const trackPattern: Pattern = { ...pattern, tracks };

  for (let step = 0; step < pattern.length; step++) {
    const time = 0.05 + step * sd;
    scheduleStep(ctx, master, project, trackPattern, step, time, false, reverbBus, delayBus);
  }

  const buffer = await ctx.startRendering();
  return [
    new Float32Array(buffer.getChannelData(0)),
    new Float32Array(buffer.getChannelData(1)),
  ];
}

function fitChannel(channel: Float32Array, frames: number): Float32Array {
  if (channel.length === frames) return channel;
  const result = new Float32Array(frames);
  result.set(channel.subarray(0, Math.min(channel.length, frames)));
  return result;
}