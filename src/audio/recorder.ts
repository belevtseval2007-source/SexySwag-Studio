// Запись голоса с микрофона в AudioBuffer + WAV (Base64) для хранения в проекте.
// Захват идёт через MediaStreamAudioSourceNode → ScriptProcessorNode в общем AudioContext,
// чтобы частота дискретизации совпадала с движком и не требовалось перекодирование.
import { encodeWav } from "./wav";
import { arrayBufferToBase64 } from "../beat";

const CHUNK_SIZE = 4096;
const RECORD_CHANNELS = 1;

/** Минимальный пик, ниже которого запись считается тишиной. */
const ONSET_MIN_PEAK = 0.004;
/** Доля от пика записи, превышение которой считается началом звука. */
const ONSET_THRESHOLD_RATIO = 0.03;
/** Запас перед найденным звуком, чтобы не срезать атаку. */
const ONSET_PRE_ROLL_SECONDS = 0.012;

/**
 * Находит начало звука в записи (секунды от начала буфера) с небольшим
 * запасом перед атакой. Возвращает null, если запись практически тихая.
 */
export function detectSoundOnset(
  buffer: AudioBuffer,
  preRollSeconds = ONSET_PRE_ROLL_SECONDS
): number | null {
  if (buffer.length === 0 || buffer.numberOfChannels === 0) return null;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  let peak = 0;
  for (const data of channels) {
    for (let i = 0; i < data.length; i++) {
      const value = Math.abs(data[i] as number);
      if (value > peak) peak = value;
    }
  }
  if (peak < ONSET_MIN_PEAK) return null;

  const threshold = Math.max(ONSET_MIN_PEAK * 0.75, peak * ONSET_THRESHOLD_RATIO);
  let onset = -1;
  outer: for (let i = 0; i < buffer.length; i++) {
    for (const data of channels) {
      if (Math.abs(data[i] as number) >= threshold) {
        onset = i;
        break outer;
      }
    }
  }
  if (onset < 0) return null;

  const preRoll = Math.round(preRollSeconds * buffer.sampleRate);
  return Math.max(0, onset - preRoll) / buffer.sampleRate;
}

export interface VoiceRecording {
  buffer: AudioBuffer;
  /** WAV в Base64 — сохраняется в проект вместе с сэмплами. */
  base64: string;
}

export class VoiceRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silent: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private startedAtTime = 0;
  private lastLevel = 0;

  get active(): boolean {
    return this.stream !== null;
  }

  /** Время AudioContext, когда начался захват (для выравнивания клипа). */
  get startedAt(): number {
    return this.startedAtTime;
  }

  /** Текущий уровень входа 0..1 (RMS последнего блока). */
  get level(): number {
    return this.lastLevel;
  }

  async start(ctx: AudioContext): Promise<void> {
    if (this.stream) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("Микрофон недоступен в этой среде");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(CHUNK_SIZE, RECORD_CHANNELS, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;

    this.chunks = [];
    this.totalSamples = 0;
    this.lastLevel = 0;

    processor.onaudioprocess = (event: AudioProcessingEvent) => {
      const input = event.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(input));
      this.totalSamples += input.length;

      let sum = 0;
      for (let i = 0; i < input.length; i++) {
        const value = input[i] as number;
        sum += value * value;
      }
      this.lastLevel = Math.min(1, Math.sqrt(sum / input.length) * 4);
    };

    source.connect(processor);
    processor.connect(silent);
    // Узел должен быть подключён к выходу, иначе браузер не тянет его граф.
    silent.connect(ctx.destination);

    this.ctx = ctx;
    this.stream = stream;
    this.source = source;
    this.processor = processor;
    this.silent = silent;
    this.startedAtTime = ctx.currentTime;
  }

  /** Останавливает захват и возвращает готовую запись (или null, если данных нет). */
  stop(): VoiceRecording | null {
    const ctx = this.ctx;
    if (!this.stream || !ctx) return null;

    if (this.processor) {
      this.processor.onaudioprocess = null;
    }
    try {
      this.source?.disconnect();
    } catch {
      // Ничего.
    }
    try {
      this.processor?.disconnect();
    } catch {
      // Ничего.
    }
    try {
      this.silent?.disconnect();
    } catch {
      // Ничего.
    }
    for (const track of this.stream.getTracks()) track.stop();

    const chunks = this.chunks;
    const total = this.totalSamples;
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.silent = null;
    this.chunks = [];
    this.totalSamples = 0;
    this.lastLevel = 0;

    if (total === 0) return null;

    const buffer = ctx.createBuffer(1, total, ctx.sampleRate);
    const channel = buffer.getChannelData(0);
    let offset = 0;
    for (const chunk of chunks) {
      channel.set(chunk, offset);
      offset += chunk.length;
    }

    const wav = encodeWav(buffer);
    const base64 = arrayBufferToBase64(wav.buffer as ArrayBuffer);
    return { buffer, base64 };
  }
}
