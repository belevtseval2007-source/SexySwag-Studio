// Офлайн-рендер проекта в WAV.
// Обычный проект рендерится одним OfflineAudioContext. Если на дорожках есть
// VST3-вставки, дорожки с ними рендерятся отдельными стемами и прогоняются
// через нативный хост в главном процессе, после чего стемы суммируются.
import type { AudioTrack, BeatTrack, GroupBus, Pattern, Project, Track, VstSlot } from "../types";
import {
  audibleClipSegments,
  scheduleStep,
  stepDuration,
  isAudible,
  startAudioClipSegment,
  startBeatTrack,
} from "./schedule";
import { getBuffer } from "./sampler";
import { ReverbEffect, DelayEffect } from "./effects";
import { processWithVst, renderVstInstrument } from "./vst";
import { calculateRenderSeconds } from "../beat";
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
  const beatEnds = pattern.tracks
    .filter(
      (track): track is BeatTrack => track.kind === "beat" && isAudible(track, pattern.tracks)
    )
    .map((track) => {
      const duration = getBuffer(track.sampleId)?.duration ?? 0;
      return track.startStep * sd + duration;
    });

  // Аудиоклипы (вокал), выходящие за границу паттерна, тоже удлиняют рендер.
  const clipEnds = pattern.tracks
    .filter(
      (track): track is AudioTrack => track.kind === "audio" && isAudible(track, pattern.tracks)
    )
    .flatMap((track) => track.clips.map((clip) => (clip.startStep + clip.lengthSteps) * sd));
  beatEnds.push(...clipEnds);
  // Хвост в 2 секунды нужен, чтобы релиз последних нот и эффекты не обрезались.
  const totalSeconds = calculateRenderSeconds(patternSeconds, loops, beatEnds) + 2;
  const frames = Math.ceil(SAMPLE_RATE * totalSeconds);
  const audible = pattern.tracks.filter((track) => isAudible(track, pattern.tracks));
  const vstTracks = audible.filter((track) => track.vst?.enabled);
  const masterSlot = activeMasterSlot(project);
  const groupsById = new Map(project.groups.map((group) => [group.id, group]));
  const usesGroups = audible.some((track) => track.groupId && groupsById.has(track.groupId));

  if (vstTracks.length === 0 && !usesGroups) {
    const buffer = await renderDirect(project, pattern, loops, audible, frames, !masterSlot);
    if (!masterSlot) return encodeWav(buffer);
    return encodeWav(await applyMasterVst(buffer, masterSlot, frames, project.bpm));
  }

  // Несгруппированные дорожки идут напрямую в мастер, остальные — в корневые группы.
  const ungrouped = audible.filter((track) => !track.groupId || !groupsById.has(track.groupId));
  const stems: Float32Array[][] = [];
  await appendTrackStems(stems, project, pattern, loops, ungrouped, frames);

  for (const group of project.groups) {
    if (group.mute) continue;
    if (resolveGroupParentId(group, groupsById) !== null) continue;
    const stem = await renderGroupOutput(
      project,
      pattern,
      loops,
      group,
      audible,
      frames,
      new Set()
    );
    if (stem) stems.push(stem);
  }

  // Мастер-шина: при мастер-VST рендерим микс без лимитера → плагин → лимитер.
  const mixed = await mixStems(stems, project.master, frames, !masterSlot);
  if (!masterSlot) return encodeWav(mixed);
  return encodeWav(await applyMasterVst(mixed, masterSlot, frames, project.bpm));
}

/** Рендерит сухие/VST-эффекты/VSTi дорожки и добавляет их стемы в список. */
async function appendTrackStems(
  stems: Float32Array[][],
  project: Project,
  pattern: Pattern,
  loops: number,
  tracks: Track[],
  frames: number
): Promise<void> {
  const dryTracks = tracks.filter((track) => !track.vst?.enabled);
  const vstEffectTracks = tracks.filter((track) => isVstEffectTrack(track));
  const vstInstrumentTracks = tracks.filter((track) => isVstInstrumentTrack(track));

  if (dryTracks.length > 0) {
    stems.push(await renderTracks(project, pattern, loops, dryTracks, frames));
  }

  for (const track of vstEffectTracks) {
    if (!track.vst) continue;
    const stem = await renderTracks(project, pattern, loops, [track], frames);
    const processed = await processWithVst(track.vst, stem, SAMPLE_RATE, project.bpm);
    stems.push(processed.map((channel) => fitChannel(channel, frames)));
  }

  for (const track of vstInstrumentTracks) {
    if (!track.vst || !("notes" in track)) continue;
    const events = collectMidiEvents(track, project, pattern, loops);
    const rendered = await renderVstInstrument(track.vst, events, frames, SAMPLE_RATE);
    if (!rendered.ok || !rendered.channels) {
      throw new Error(rendered.error || `Не удалось отрендерить инструмент ${track.vst.name}`);
    }
    stems.push(rendered.channels.map((channel) => fitChannel(channel, frames)));
  }
}

/** Проверяет родительскую группу для офлайн-рендера (null — корень/мастер). */
function resolveGroupParentId(group: GroupBus, groupsById: Map<string, GroupBus>): string | null {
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

/**
 * Рекурсивно рендерит группу: сумма своих дорожек и дочерних групп →
 * громкость/панорама → VST группы. Возвращает null, если группа пуста/замьючена.
 */
async function renderGroupOutput(
  project: Project,
  pattern: Pattern,
  loops: number,
  group: GroupBus,
  audible: Track[],
  frames: number,
  visited: Set<string>
): Promise<Float32Array[] | null> {
  if (group.mute) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(group.id);

  const parts: Float32Array[][] = [];
  const tracks = audible.filter((track) => track.groupId === group.id);
  await appendTrackStems(parts, project, pattern, loops, tracks, frames);

  for (const child of project.groups) {
    if (child.id === group.id || child.parentId !== group.id) continue;
    if (nextVisited.has(child.id)) continue;
    const childStem = await renderGroupOutput(
      project,
      pattern,
      loops,
      child,
      audible,
      frames,
      nextVisited
    );
    if (childStem) parts.push(childStem);
  }

  if (parts.length === 0) return null;

  let mix = sumChannelSets(parts, frames);
  mix = await applyGroupControls(mix, group, frames);

  const groupVst = activeBusSlot(group.vst);
  if (groupVst) {
    const processed = await processWithVst(groupVst, mix, SAMPLE_RATE, project.bpm);
    mix = processed.map((channel) => fitChannel(channel, frames));
  }
  return mix;
}

function sumChannelSets(parts: Float32Array[][], frames: number): Float32Array[] {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (const part of parts) {
    const l = fitChannel(part[0] ?? new Float32Array(frames), frames);
    const r = fitChannel(part[1] ?? part[0] ?? new Float32Array(frames), frames);
    for (let i = 0; i < frames; i++) {
      left[i] += l[i] ?? 0;
      right[i] += r[i] ?? 0;
    }
  }
  return [left, right];
}

async function applyGroupControls(
  channels: Float32Array[],
  group: GroupBus,
  frames: number
): Promise<Float32Array[]> {
  if (group.volume === 1 && group.pan === 0) return channels;
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const gain = ctx.createGain();
  gain.gain.value = group.volume;
  const panner = ctx.createStereoPanner();
  panner.pan.value = group.pan;
  gain.connect(panner);
  panner.connect(ctx.destination);

  const buffer = ctx.createBuffer(2, frames, SAMPLE_RATE);
  buffer.getChannelData(0).set(fitChannel(channels[0] ?? new Float32Array(frames), frames));
  buffer
    .getChannelData(1)
    .set(fitChannel(channels[1] ?? channels[0] ?? new Float32Array(frames), frames));

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  source.start(0);

  const rendered = await ctx.startRendering();
  return [
    new Float32Array(rendered.getChannelData(0)),
    new Float32Array(rendered.getChannelData(1)),
  ];
}

/** Активный VST3-эффект шины (инструменты на шинах не используются). */
function activeBusSlot(slot: VstSlot | null | undefined): VstSlot | null {
  if (!slot || !slot.enabled || !slot.path) return null;
  if (slot.kind === "instrument") return null;
  return slot;
}

/** Активный VST3-эффект мастер-шины (инструменты на мастере не используются). */
function activeMasterSlot(project: Project): VstSlot | null {
  return activeBusSlot(project.masterVst);
}

/** Прогоняет готовый микс через мастер-VST и применяет лимитер. */
async function applyMasterVst(
  buffer: AudioBuffer,
  slot: VstSlot,
  frames: number,
  bpm: number
): Promise<AudioBuffer> {
  const channels = [
    new Float32Array(buffer.getChannelData(0)),
    new Float32Array(buffer.getChannelData(1)),
  ];
  const processed = await processWithVst(slot, channels, SAMPLE_RATE, bpm);
  const left = fitChannel(processed[0] ?? new Float32Array(frames), frames);
  const right = fitChannel(processed[1] ?? processed[0] ?? new Float32Array(frames), frames);
  return renderWithLimiter(left, right, frames);
}

/** Применяет мастер-лимитер к стерео-буферу через OfflineAudioContext. */
async function renderWithLimiter(
  left: Float32Array,
  right: Float32Array,
  frames: number
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const limiter = createLimiter(ctx);
  limiter.connect(ctx.destination);

  const buffer = ctx.createBuffer(2, frames, SAMPLE_RATE);
  buffer.getChannelData(0).set(left);
  buffer.getChannelData(1).set(right);

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(limiter);
  source.start(0);
  return ctx.startRendering();
}

/** true, если дорожка несёт VST3-инструмент (VSTi). */
function isVstInstrumentTrack(track: Track): boolean {
  if (track.kind !== "instrument" && track.kind !== "sampler") return false;
  return track.vst?.kind === "instrument";
}

/** true, если дорожка несёт VST3-эффект. */
function isVstEffectTrack(track: Track): boolean {
  if (!track.vst?.enabled) return false;
  if (track.kind === "drum" || track.kind === "beat" || track.kind === "audio") return true;
  return track.vst.kind !== "instrument";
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
  frames: number,
  applyLimiter = true
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);

  const master = ctx.createGain();
  master.gain.value = project.master;
  if (applyLimiter) {
    const limiter = createLimiter(ctx);
    master.connect(limiter);
    limiter.connect(ctx.destination);
  } else {
    master.connect(ctx.destination);
  }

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

  const baseSteps = loops * pattern.length;
  for (let loop = 0; loop < loops; loop++) {
    for (let step = 0; step < pattern.length; step++) {
      const timelineStep = loop * pattern.length + step;
      const time = 0.05 + timelineStep * sd;
      scheduleStep(
        ctx,
        dest,
        project,
        trackPattern,
        step,
        time,
        false,
        reverbBus,
        delayBus,
        undefined,
        timelineStep
      );
    }
  }

  // Аудиоклипы, начинающиеся за пределами отрендеренных повторов, всё равно
  // звучат: рендер удлинён под их конец (см. clipEnds в renderProjectToWav).
  for (const track of tracks) {
    if (track.kind !== "audio") continue;
    for (let index = 0; index < track.clips.length; index++) {
      const clip = track.clips[index]!;
      for (const segment of audibleClipSegments(track.clips, index)) {
        if (Math.floor(segment.start + 1e-6) < baseSteps) continue;
        const localStep = Math.floor(segment.start) % pattern.length;
        startAudioClipSegment(
          ctx,
          dest,
          track,
          clip,
          segment,
          localStep,
          sd,
          0.05 + segment.start * sd,
          reverbBus,
          delayBus
        );
      }
    }
  }

  // Готовый бит стартует с позиции startStep (и зацикливается при loop).
  for (const track of tracks) {
    if (track.kind !== "beat") continue;
    const buffer = getBuffer(track.sampleId);
    if (!buffer) continue;
    const startTime = 0.05 + track.startStep * sd;
    startBeatTrack(ctx, dest, buffer, track, startTime, reverbBus, delayBus);
  }
}

/** Суммирует стемы и применяет мастер-громкость и (опционально) лимитер. */
async function mixStems(
  stems: Float32Array[][],
  masterVolume: number,
  frames: number,
  applyLimiter = true
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);

  const master = ctx.createGain();
  master.gain.value = masterVolume;
  if (applyLimiter) {
    const limiter = createLimiter(ctx);
    master.connect(limiter);
    limiter.connect(ctx.destination);
  } else {
    master.connect(ctx.destination);
  }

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

/** Мастер-лимитер (одинаковые настройки для live- и офлайн-тракта). */
function createLimiter(ctx: BaseAudioContext): DynamicsCompressorNode {
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -8;
  limiter.knee.value = 20;
  limiter.ratio.value = 6;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.18;
  return limiter;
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
