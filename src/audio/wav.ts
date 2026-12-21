// Офлайн-рендер проекта в WAV.
// Обычный проект рендерится одним OfflineAudioContext. Если на дорожках есть
// VST3-вставки, дорожки с ними рендерятся отдельными стемами и прогоняются
// через нативный хост в главном процессе, после чего стемы суммируются.
import type { Pattern, Project, Track } from "../types";
import { scheduleStep, stepDuration, isAudible } from "./schedule";
import { ReverbEffect, DelayEffect } from "./effects";
import { processWithVst, renderVstInstrument } from "./vst";
import type { VstMidiEvent } from "../types";

const SAMPLE_RATE = 44100;

/**
 * Рендерит проект целиком (несколько повторов подряд) в 16-битный WAV.
 * @param loops сколько раз пройти паттерн — так из одного такта получается аранжировка
 */
export async function renderProjectToWav(
  project: Project,
  loops = 4
): Promise<Uint8Array<ArrayBuffer>> {
  const pattern =
    project.patterns.find((p) => p.id === project.activePatternId) || project.patterns[0]!;

  const sd = stepDuration(project.bpm);
  const patternSeconds = pattern.length * sd;
  // Хвост в 2 секунды нужен, чтобы релиз последних нот и эффекты не обрезались.
  const totalSeconds = patternSeconds * loops + 2;
  const frames = Math.ceil(SAMPLE_RATE * totalSeconds);
  const audible = pattern.tracks.filter((track) => isAudible(track, pattern.tracks));
  const vstTracks = audible.filter((track) => track.vst?.enabled);

  if (vstTracks.length === 0) {
    const buffer = await renderDirect(project, pattern, loops, audible, frames);
    return encodeWav(buffer);
  }

  // Категоризируем дорожки.
  const dryTracks = audible.filter((t) => !t.vst?.enabled); // без VST — Web Audio
  const vstEffectTracks = vstTracks.filter((t) => isVstEffectTrack(t)); // эффекты
  const vstInstrumentTracks = vstTracks.filter((t) => isVstInstrumentTrack(t)); // VSTi

  const stems: Float32Array[][] = [];

  // 1. Сухие дорожки (без VST) — общий микс одного контекста.
  if (dryTracks.length > 0) {
    stems.push(await renderTracks(project, pattern, loops, dryTracks, frames));
  }

  // 2. VST-эффекты: отдельный стем → обработка плагином.
  for (const track of vstEffectTracks) {
    if (!track.vst) continue;
    const stem = await renderTracks(project, pattern, loops, [track], frames);
    const processed = await processWithVst(track.vst, stem, SAMPLE_RATE, project.bpm);
    stems.push(processed.map((channel) => fitChannel(channel, frames)));
  }

  // 3. VSTi-инструменты: MIDI-события → аудио через плагин.
  for (const track of vstInstrumentTracks) {
    if (!track.vst || !("notes" in track)) continue;
    const events = collectMidiEvents(track, project, pattern, loops);
    const rendered = await renderVstInstrument(track.vst, events, frames, SAMPLE_RATE);
    if (!rendered.ok || !rendered.channels) {
      throw new Error(rendered.error || `Не удалось отрендерить инструмент ${track.vst.name}`);
    }
    stems.push(rendered.channels.map((channel) => fitChannel(channel, frames)));
  }

  const mixed = await mixStems(stems, project.master, frames);
  return encodeWav(mixed);
}

/** true, если дорожка несёт VST3-инструмент (VSTi). */
function isVstInstrumentTrack(track: Track): boolean {
  return track.vst?.kind === "instrument";
}

/** true, если дорожка несёт VST3-эффект. */
function isVstEffectTrack(track: Track): boolean {
  return !!track.vst?.enabled && track.vst.kind !== "instrument";
}

/**
 * Собирает MIDI-события инструментальной дорожки на всю длительность рендера.
 * Нота на шаге N длиной L занимает сэмплы от (loop*len+N)*sd .. до ((loop*len+N)+L)*sd.
 */
export function collectMidiEvents(
  track: { notes: Array<{ step: number; pitch: number; length: number; velocity: number }> },
  project: Project,
  pattern: Pattern,
  loops = 1
): VstMidiEvent[] {
  const sd = stepDuration(project.bpm);
  const events: VstMidiEvent[] = [];

  for (let loop = 0; loop < loops; loop++) {
    for (const note of track.notes) {
      const start = (loop * pattern.length + note.step) * sd;
      const end = (loop * pattern.length + note.step + note.length) * sd;
      const channel = 0;
      events.push({
        type: "noteOn",
        // Барабаны GM: канал 10 оставляем; VSTi синтезаторы — 0. Для дорожек
        // синтеза/сэмпла используем обычный канал.
        note: note.pitch,
        velocity: note.velocity,
        channel,
        offset: Math.round(start * SAMPLE_RATE),
      });
      events.push({
        type: "noteOff",
        note: note.pitch,
        channel,
        offset: Math.round(end * SAMPLE_RATE),
      });
    }
  }

  return events.sort((a, b) => a.offset - b.offset);
}

/** Быстрый путь: весь микс в одном контексте, как в предыдущих версиях. */
async function renderDirect(
  project: Project,
  pattern: Pattern,
  loops: number,
  tracks: Track[],
  frames: number
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -8;
  limiter.knee.value = 20;
  limiter.ratio.value = 6;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.18;

  const master = ctx.createGain();
  master.gain.value = project.master;
  master.connect(limiter);
  limiter.connect(ctx.destination);

  const { reverbBus, delayBus } = createEffectBuses(ctx, master);
  scheduleTracks(ctx, master, project, pattern, loops, tracks, reverbBus, delayBus);

  return ctx.startRendering();
}

/** Рендерит только выбранные дорожки, без мастер-громкости и лимитера. */
async function renderTracks(
  project: Project,
  pattern: Pattern,
  loops: number,
  tracks: Track[],
  frames: number
): Promise<Float32Array[]> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const master = ctx.createGain();
  master.gain.value = 1;
  master.connect(ctx.destination);

  const { reverbBus, delayBus } = createEffectBuses(ctx, master);
  scheduleTracks(ctx, master, project, pattern, loops, tracks, reverbBus, delayBus);

  const buffer = await ctx.startRendering();
  return [new Float32Array(buffer.getChannelData(0)), new Float32Array(buffer.getChannelData(1))];
}

function createEffectBuses(
  ctx: BaseAudioContext,
  master: AudioNode
): { reverbBus: GainNode; delayBus: GainNode } {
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

  return { reverbBus, delayBus };
}

function scheduleTracks(
  ctx: BaseAudioContext,
  dest: AudioNode,
  project: Project,
  pattern: Pattern,
  loops: number,
  tracks: Track[],
  reverbBus: AudioNode,
  delayBus: AudioNode
): void {
  const sd = stepDuration(project.bpm);
  const trackPattern: Pattern = { ...pattern, tracks };

  for (let loop = 0; loop < loops; loop++) {
    for (let step = 0; step < pattern.length; step++) {
      const time = 0.05 + (loop * pattern.length + step) * sd;
      scheduleStep(ctx, dest, project, trackPattern, step, time, false, reverbBus, delayBus);
    }
  }
}

/** Суммирует стемы и применяет мастер-громкость и лимитер. */
async function mixStems(
  stems: Float32Array[][],
  masterVolume: number,
  frames: number
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -8;
  limiter.knee.value = 20;
  limiter.ratio.value = 6;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.18;

  const master = ctx.createGain();
  master.gain.value = masterVolume;
  master.connect(limiter);
  limiter.connect(ctx.destination);

  for (const stem of stems) {
    const buffer = ctx.createBuffer(2, frames, SAMPLE_RATE);
    buffer.getChannelData(0).set(fitChannel(stem[0] ?? new Float32Array(frames), frames));
    buffer
      .getChannelData(1)
      .set(fitChannel(stem[1] ?? stem[0] ?? new Float32Array(frames), frames));

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(master);
    source.start(0);
  }

  return ctx.startRendering();
}

function fitChannel(channel: Float32Array, frames: number): Float32Array {
  if (channel.length === frames) return channel;
  const result = new Float32Array(frames);
  result.set(channel.subarray(0, Math.min(channel.length, frames)));
  return result;
}

/** Упаковка AudioBuffer в стандартный WAV (PCM 16 бит, стерео). */
export function encodeWav(buffer: AudioBuffer): Uint8Array<ArrayBuffer> {
  const channels = Math.min(2, buffer.numberOfChannels);
  const frames = buffer.length;
  const bytesPerSample = 2;
  const dataSize = frames * channels * bytesPerSample;

  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);

  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataSize, true);

  // Каналы кодируются подряд: сначала все сэмплы L, затем (для стерео) R.
  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < channels; ch++) channelData.push(buffer.getChannelData(ch));

  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < channels; ch++) {
      view.setInt16(offset, clampSample((channelData[ch] as Float32Array)[i] ?? 0), true);
      offset += bytesPerSample;
    }
  }

  return out;
}

function clampSample(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return Math.round(clamped * 32767);
}
