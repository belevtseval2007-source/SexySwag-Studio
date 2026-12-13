// Офлайн-рендер проекта в WAV: тот же планировщик, но вместо реального устройства — OfflineAudioContext.
import type { Project } from '../types';
import { scheduleStep, stepDuration } from './schedule';
import { ReverbEffect, DelayEffect } from './effects';

/**
 * Рендерит проект целиком (несколько повторов подряд) в 16-битный WAV.
 * @param loops сколько раз пройти паттерн — так из одного такта получается аранжировка
 */
export async function renderProjectToWav(project: Project, loops = 4): Promise<Uint8Array<ArrayBuffer>> {
  const sampleRate = 44100;
  const pattern = project.patterns.find((p) => p.id === project.activePatternId) || project.patterns[0]!;
  
  const sd = stepDuration(project.bpm);
  const patternSeconds = pattern.length * sd;
  // Хвост в 2 секунды нужен, чтобы релиз последних нот не обрезался.
  const totalSeconds = patternSeconds * loops + 2;

  const ctx = new OfflineAudioContext(2, Math.ceil(sampleRate * totalSeconds), sampleRate);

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

  // Шины эффектов: без них реверб и дилей попадали в живой звук, но не в файл.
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

  for (let loop = 0; loop < loops; loop++) {
    for (let step = 0; step < pattern.length; step++) {
      const time = 0.05 + (loop * pattern.length + step) * sd;
      // Передаём pattern в scheduleStep
      scheduleStep(ctx, master, project, pattern, step, time, false, reverbBus, delayBus);
    }
  }

  const buffer = await ctx.startRendering();
  return encodeWav(buffer);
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

  writeText(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, dataSize, true);

  // Каналы кодируются подряд: сначала все сэмплы L, затем (для стерео) R.
  // Раньше цикл всегда писал пару сэмплов, и на моно-буфере выходил за границы DataView.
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