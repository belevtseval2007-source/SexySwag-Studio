// Настоящий realtime-стриминг VST3 через IPC-блоки.
//
// Схема: AudioWorklet-процессор накапливает входной аудиоблок (512 сэмплов),
// отправляет его в renderer-поток, тот через IPC передаёт блок в главный процесс
// и дальше в постоянную сессию нативного VST-хоста. Обработанный блок
// возвращается и кладётся в кольцевой буфер вывода (jitter buffer), из которого
// worklet снова отдаёт непрерывный звук. Для VSTi-инструментов в блок
// подмешиваются MIDI-события с точным sampleOffset.
import { bridge } from "../bridge";
import type { VstStreamEvent } from "../bridge";
import type { VstSlot } from "../types";

/** Размер блока по умолчанию (сэмплов). 512 при 44.1 кГц ≈ 11.6 мс. */
export const VST_STREAM_BLOCK_SIZE = 512;
/** Число блоков упреждающего буфера (jitter buffer) по умолчанию. */
export const VST_STREAM_LATENCY_BLOCKS = 2;

/**
 * Исходник AudioWorklet-процессора. Хранится строкой, чтобы регистрировать его
 * через Blob URL — работает и из file:// в собранном Electron, и в dev-режиме,
 * без настройки путей к ассетам.
 */
const WORKLET_SOURCE = `
class VstStreamProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.mode = opts.mode === 'instrument' ? 'instrument' : 'effect';
    this.blockSize = Math.max(128, Math.min(2048, Math.round(Number(opts.blockSize)) || 512));
    this.latencyBlocks = Math.max(0, Math.min(24, Math.round(Number(opts.latencyBlocks)) || 0));
    this.active = false;
    this.gen = 0;
    this.seq = 0;
    this.nextSeq = 0;
    this.inFlight = 0;
    this.maxInFlight = Math.max(6, this.latencyBlocks + 4);
    this.inL = new Float32Array(this.blockSize);
    this.inR = new Float32Array(this.blockSize);
    this.inFill = 0;
    this.pending = new Map();
    this.queue = [];
    this.queueOffset = 0;
    this.underruns = 0;
    this.events = [];
    this.port.onmessage = (event) => this.onMessage(event.data);
  }

  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'active') {
      const next = !!msg.active;
      if (next === this.active) return;
      this.active = next;
      this.gen += 1;
      this.seq = 0;
      this.nextSeq = 0;
      this.inFlight = 0;
      this.inFill = 0;
      this.pending = new Map();
      this.queue = [];
      this.queueOffset = 0;
      this.underruns = 0;
      this.events = [];
      if (next) this.prefill();
      return;
    }
    if (msg.type === 'processed') {
      if (!this.active || msg.gen !== this.gen) return;
      if (this.inFlight > 0) this.inFlight -= 1;
      this.pending.set(msg.seq, { left: msg.left, right: msg.right });
      while (this.pending.has(this.nextSeq)) {
        const block = this.pending.get(this.nextSeq);
        this.pending.delete(this.nextSeq);
        this.queue.push(block);
        this.nextSeq += 1;
      }
      return;
    }
    if (msg.type === 'midi') {
      if (!this.active || !msg.event) return;
      this.events.push(msg.event);
      return;
    }
    if (msg.type === 'buffer') {
      this.setLatencyBlocks(msg.blocks);
      return;
    }
  }

  makeSilentBlock() {
    return {
      left: new Float32Array(this.blockSize),
      right: new Float32Array(this.blockSize),
    };
  }

  prefill() {
    for (let i = 0; i < this.latencyBlocks; i++) {
      this.queue.push(this.makeSilentBlock());
    }
  }

  setLatencyBlocks(value) {
    const raw = Math.round(Number(value));
    if (!Number.isFinite(raw)) return;
    const next = Math.max(0, Math.min(24, raw));
    if (next === this.latencyBlocks) return;
    const prev = this.latencyBlocks;
    this.latencyBlocks = next;
    this.maxInFlight = Math.max(6, next + 4);
    if (!this.active) return;
    const delta = next - prev;
    if (delta > 0) {
      // Увеличиваем задержку: добавляем тишину в начало очереди.
      for (let i = 0; i < delta; i++) this.queue.unshift(this.makeSilentBlock());
    } else {
      // Уменьшаем задержку: отбрасываем самые старые сэмплы из головы очереди.
      this.dropSamples(-delta * this.blockSize);
    }
  }

  dropSamples(count) {
    let remaining = count;
    while (remaining > 0 && this.queue.length > 0) {
      const available = this.blockSize - this.queueOffset;
      if (remaining >= available) {
        this.queue.shift();
        this.queueOffset = 0;
        remaining -= available;
      } else {
        this.queueOffset += remaining;
        remaining = 0;
      }
    }
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || output[0];
    const n = outL.length;

    if (!this.active) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      return true;
    }

    // 1. Отдаём готовый звук из кольцевого буфера.
    this.renderOutput(outL, outR, n);

    // 2. Накапливаем входной блок.
    const input = inputs[0];
    const inL = input && input[0] ? input[0] : null;
    const inR = input && input[1] ? input[1] : inL;
    const take = Math.min(this.blockSize - this.inFill, n);
    for (let i = 0; i < take; i++) {
      this.inL[this.inFill + i] = inL ? inL[i] || 0 : 0;
      this.inR[this.inFill + i] = inR ? inR[i] || 0 : 0;
    }
    this.inFill += take;
    if (this.inFill >= this.blockSize) {
      this.dispatchBlock(n);
    }
    return true;
  }

  renderOutput(outL, outR, n) {
    let written = 0;
    while (written < n) {
      const head = this.queue[0];
      if (!head) {
        for (let i = written; i < n; i++) {
          outL[i] = 0;
          if (outR !== outL) outR[i] = 0;
        }
        this.underruns += 1;
        return;
      }
      const off = this.queueOffset;
      const take = Math.min(n - written, this.blockSize - off);
      if (head.left) outL.set(head.left.subarray(off, off + take), written);
      else outL.fill(0, written, written + take);
      const right = head.right || head.left;
      if (outR !== outL) {
        if (right) outR.set(right.subarray(off, off + take), written);
        else outR.fill(0, written, written + take);
      }
      written += take;
      this.queueOffset += take;
      if (this.queueOffset >= this.blockSize) {
        this.queue.shift();
        this.queueOffset = 0;
      }
    }
  }

  takeEvents(startTime, endTime) {
    if (this.events.length === 0) return undefined;
    const due = [];
    const rest = [];
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev.time < endTime) {
        const sampleOffset = Math.max(
          0,
          Math.min(this.blockSize - 1, Math.round((ev.time - startTime) * sampleRate))
        );
        due.push({
          type: ev.type,
          note: ev.note,
          velocity: ev.velocity,
          channel: ev.channel,
          controllerNumber: ev.controllerNumber,
          controllerValue: ev.controllerValue,
          value: ev.value,
          sampleOffset,
        });
      } else {
        rest.push(ev);
      }
    }
    this.events = rest;
    if (due.length === 0) return undefined;
    due.sort((a, b) => a.sampleOffset - b.sampleOffset);
    return due;
  }

  dispatchBlock(quantum) {
    this.inFill = 0;
    const quantumSec = quantum / sampleRate;
    const blockEndTime = currentTime + quantumSec;
    const blockStartTime = blockEndTime - this.blockSize / sampleRate;
    const seq = this.seq;
    this.seq += 1;

    if (this.mode === 'instrument') {
      const events = this.takeEvents(blockStartTime, blockEndTime);
      this.inFlight += 1;
      this.port.postMessage({
        type: 'block',
        gen: this.gen,
        seq,
        numSamples: this.blockSize,
        events,
      });
      return;
    }

    const left = new Float32Array(this.inL);
    const right = new Float32Array(this.inR);
    this.inFlight += 1;
    this.port.postMessage(
      {
        type: 'block',
        gen: this.gen,
        seq,
        numSamples: this.blockSize,
        left,
        right,
      },
      [left.buffer, right.buffer]
    );
  }
}

registerProcessor('vst-stream-processor', VstStreamProcessor);
`;

const workletPromises = new WeakMap<AudioContext, Promise<void>>();

/** Регистрирует AudioWorklet-процессор (один раз на AudioContext). */
export function ensureVstStreamWorklet(ctx: AudioContext): Promise<void> {
  const existing = workletPromises.get(ctx);
  if (existing) return existing;
  const audioWorklet = ctx.audioWorklet;
  if (!audioWorklet || typeof audioWorklet.addModule !== "function") {
    return Promise.reject(new Error("AudioWorklet недоступен в этом окружении"));
  }
  const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  const promise = audioWorklet.addModule(url).finally(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ничего.
    }
  });
  workletPromises.set(ctx, promise);
  promise.catch(() => {
    if (workletPromises.get(ctx) === promise) workletPromises.delete(ctx);
  });
  return promise;
}

export type VstStreamMode = "effect" | "instrument";

export interface VstStreamMidiInput {
  type: "noteOn" | "noteOff";
  note: number;
  velocity?: number;
  channel?: number;
}

export interface VstStreamRuntime {
  readonly streamId: number;
  readonly mode: VstStreamMode;
  readonly blockSize: number;
  readonly latencySamples: number;
  /** Вход для сухого сигнала дорожки (режим effect). */
  readonly input: GainNode;
  /** Выход обработанного сигнала — подключается к мастеру/посылкам. */
  readonly output: GainNode;
  /** Включает/выключает обработку (при паузе worklet молчит и не грузит хост). */
  setActive(active: boolean): void;
  /** Меняет размер упреждающего буфера (в блоках) на лету, без перезапуска потока. */
  setBufferBlocks(blocks: number): void;
  /** Планирует MIDI-ноту (время — в секундах AudioContext) для VSTi. */
  scheduleMidi(time: number, event: VstStreamMidiInput): void;
  /** Обновляет параметры/пресет без перезагрузки плагина. */
  configure(slot: VstSlot): Promise<void>;
  /** Закрывает сессию и освобождает узлы. */
  dispose(): Promise<void>;
  /** Ключ для сравнения слота (путь, classId, режим). */
  readonly key: string;
}

export interface CreateVstStreamOptions {
  blockSize?: number;
  latencyBlocks?: number;
  bpm?: number;
  onError?: (message: string) => void;
}

export function vstSlotKey(slot: VstSlot): string {
  return `${slot.format}|${slot.path.toLowerCase()}|${slot.classId.toLowerCase()}`;
}

export async function createVstStream(
  ctx: AudioContext,
  slot: VstSlot,
  mode: VstStreamMode,
  options: CreateVstStreamOptions = {}
): Promise<VstStreamRuntime> {
  const api = bridge()?.vst;
  if (!api) throw new Error("VST-хостинг доступен только в Electron");

  const blockSize = options.blockSize ?? VST_STREAM_BLOCK_SIZE;
  const latencyBlocks = options.latencyBlocks ?? VST_STREAM_LATENCY_BLOCKS;
  const format = slot.format;

  await ensureVstStreamWorklet(ctx);

  const opened = await api.streamOpen({
    format,
    pluginPath: slot.path,
    classId: slot.classId,
    sampleRate: ctx.sampleRate,
    state: slot.state || undefined,
    params: slot.params,
    program: slot.program || undefined,
    mode,
    blockSize,
    bpm: options.bpm,
  });

  if (!opened.ok || typeof opened.streamId !== "number") {
    throw new Error(opened.error || `Не удалось открыть VST-поток для ${slot.name}`);
  }
  const streamId = opened.streamId;

  const node = new AudioWorkletNode(ctx, "vst-stream-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: "explicit",
    channelInterpretation: "speakers",
    processorOptions: { mode, blockSize, latencyBlocks },
  });

  const input = ctx.createGain();
  const output = ctx.createGain();
  input.connect(node);
  node.connect(output);

  let disposed = false;
  let lastProgramKey = slot.program ? `${slot.program.unitId}:${slot.program.programIndex}` : "";

  const replySilence = (msg: { gen: number; seq: number; numSamples: number }) => {
    if (disposed) return;
    const left = new Float32Array(msg.numSamples || 0);
    const right = new Float32Array(msg.numSamples || 0);
    try {
      node.port.postMessage({ type: "processed", gen: msg.gen, seq: msg.seq, left, right }, [
        left.buffer,
        right.buffer,
      ]);
    } catch {
      // Узел уже уничтожен.
    }
  };

  node.port.onmessage = (event) => {
    const msg = event.data;
    if (!msg || msg.type !== "block" || disposed) return;
    const apiNow = bridge()?.vst;
    if (!apiNow || typeof apiNow.streamProcess !== "function") {
      replySilence(msg);
      return;
    }

    const request = {
      streamId,
      format,
      numSamples: Number(msg.numSamples) || blockSize,
      channels: msg.left && msg.right ? ([msg.left, msg.right] as Float32Array[]) : undefined,
      events: Array.isArray(msg.events) ? (msg.events as VstStreamEvent[]) : undefined,
    };

    let pendingProcess: ReturnType<typeof apiNow.streamProcess>;
    try {
      pendingProcess = apiNow.streamProcess(request);
    } catch (error) {
      replySilence(msg);
      options.onError?.(String(error));
      return;
    }

    pendingProcess
      .then((result) => {
        if (disposed) return;
        if (result && result.ok && result.channels && result.channels.length > 0) {
          const lRaw = result.channels[0] as unknown;
          const rRaw = (result.channels[1] ?? result.channels[0]) as unknown;
          const left =
            lRaw instanceof Float32Array ? lRaw : Float32Array.from(lRaw as ArrayLike<number>);
          let right =
            rRaw instanceof Float32Array ? rRaw : Float32Array.from(rRaw as ArrayLike<number>);
          if (right === left || right.buffer === left.buffer) {
            right = new Float32Array(left);
          }
          try {
            node.port.postMessage({ type: "processed", gen: msg.gen, seq: msg.seq, left, right }, [
              left.buffer,
              right.buffer,
            ]);
          } catch {
            // Узел уже уничтожен.
          }
        } else {
          replySilence(msg);
          if (result && result.error) options.onError?.(result.error);
        }
      })
      .catch((error: unknown) => {
        if (disposed) return;
        replySilence(msg);
        options.onError?.(String(error));
      });
  };

  const runtime: VstStreamRuntime = {
    streamId,
    mode,
    blockSize: opened.blockSize ?? blockSize,
    latencySamples: opened.latencySamples ?? 0,
    input,
    output,
    key: `${vstSlotKey(slot)}|${mode}`,

    setActive(active: boolean): void {
      if (disposed) return;
      try {
        node.port.postMessage({ type: "active", active });
      } catch {
        // Ничего.
      }
    },

    setBufferBlocks(blocks: number): void {
      if (disposed) return;
      try {
        node.port.postMessage({ type: "buffer", blocks });
      } catch {
        // Ничего.
      }
    },

    scheduleMidi(time: number, event: VstStreamMidiInput): void {
      if (disposed) return;
      try {
        node.port.postMessage({ type: "midi", event: { ...event, time } });
      } catch {
        // Ничего.
      }
    },

    async configure(nextSlot: VstSlot): Promise<void> {
      const apiNow = bridge()?.vst;
      if (!apiNow || disposed) return;
      const programKey = nextSlot.program
        ? `${nextSlot.program.unitId}:${nextSlot.program.programIndex}`
        : "";
      const programChanged = programKey !== lastProgramKey;
      lastProgramKey = programKey;
      await apiNow.streamConfigure({
        streamId,
        format,
        params: nextSlot.params,
        program: programChanged ? nextSlot.program : undefined,
      });
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        node.port.postMessage({ type: "active", active: false });
      } catch {
        // Ничего.
      }
      try {
        node.port.onmessage = null;
      } catch {
        // Ничего.
      }
      try {
        input.disconnect();
      } catch {
        // Ничего.
      }
      try {
        node.disconnect();
      } catch {
        // Ничего.
      }
      try {
        output.disconnect();
      } catch {
        // Ничего.
      }
      try {
        await bridge()?.vst?.streamClose({ streamId, format });
      } catch {
        // Хост мог быть уже остановлен.
      }
    },
  };

  return runtime;
}
