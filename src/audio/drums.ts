// Синтез ударных на чистом Web Audio API: никаких сэмплов, всё генерируется на лету.
import type { DrumVoice } from "../types";

const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();

/** Общий буфер белого шума (2 секунды) создаётся один раз на контекст. */
function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const cached = noiseCache.get(ctx);
  if (cached) return cached;
  const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  noiseCache.set(ctx, buffer);
  return buffer;
}

/**
 * Запускает удар в указанный момент времени.
 * @param input узел, куда подключается голос (громкость и панорама дорожки)
 * @param onDone вызывается, когда голос полностью завершился и узлы можно убрать
 */
export function triggerDrum(
  ctx: BaseAudioContext,
  input: AudioNode,
  voice: DrumVoice,
  time: number,
  velocity: number,
  onDone: () => void
): void {
  switch (voice) {
    case "kick":
      kick(ctx, input, time, velocity, onDone);
      break;
    case "snare":
      snare(ctx, input, time, velocity, onDone);
      break;
    case "clap":
      clap(ctx, input, time, velocity, onDone);
      break;
    case "hihat":
      hat(ctx, input, time, velocity, 0.05, onDone);
      break;
    case "openhat":
      hat(ctx, input, time, velocity, 0.35, onDone);
      break;
    case "tom":
      tom(ctx, input, time, velocity, onDone);
      break;
    case "rim":
      rim(ctx, input, time, velocity, onDone);
      break;
    case "cowbell":
      cowbell(ctx, input, time, velocity, onDone);
      break;
  }
}

/** Осциллятор с огибающей по высоте тона (классический «бумкающий» кик). */
function pitchDrop(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  type: OscillatorType,
  from: number,
  to: number,
  dropTime: number,
  peak: number,
  decay: number,
  onDone: () => void
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, time);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), time + dropTime);
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), time + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + decay);
  osc.connect(gain);
  gain.connect(input);
  osc.onended = onDone;
  osc.start(time);
  osc.stop(time + decay + 0.02);
}

function kick(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  pitchDrop(ctx, input, time, "sine", 160, 45, 0.09, 1.1 * vel, 0.42, onDone);
  // Короткий щелчок для атаки.
  noise(ctx, input, time, vel * 0.35, 0.012, 3000, "highpass", onDone);
}

function tom(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  pitchDrop(ctx, input, time, "sine", 220, 90, 0.18, 0.8 * vel, 0.35, onDone);
}

function snare(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  noise(ctx, input, time, 0.75 * vel, 0.18, 1600, "highpass", onDone);
  pitchDrop(ctx, input, time, "triangle", 260, 180, 0.08, 0.45 * vel, 0.12, onDone);
}

function clap(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  // Три коротких импульса с раской дают характерный «хлопающий» хвост.
  [0, 0.011, 0.023].forEach((offset, index) => {
    noise(
      ctx,
      input,
      time + offset,
      (0.55 - index * 0.1) * vel,
      index === 2 ? 0.16 : 0.03,
      1200,
      "bandpass",
      onDone
    );
  });
}

function hat(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  decay: number,
  onDone: () => void
): void {
  noise(ctx, input, time, 0.4 * vel, decay, 7500, "highpass", onDone);
}

function rim(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  noise(ctx, input, time, 0.5 * vel, 0.03, 2400, "bandpass", onDone);
  pitchDrop(ctx, input, time, "square", 480, 420, 0.01, 0.25 * vel, 0.03, onDone);
}

function cowbell(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  vel: number,
  onDone: () => void
): void {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.exponentialRampToValueAtTime(0.45 * vel, time + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.3);
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = 2600;
  filter.Q.value = 1.6;
  gain.connect(filter);
  filter.connect(input);

  let pending = 2;
  const done = () => {
    pending -= 1;
    if (pending === 0) {
      gain.disconnect();
      filter.disconnect();
      onDone();
    }
  };

  [540, 800].forEach((freq) => {
    const osc = ctx.createOscillator();
    osc.type = "square";
    osc.frequency.value = freq;
    osc.connect(gain);
    osc.onended = done;
    osc.start(time);
    osc.stop(time + 0.32);
  });
}

/** Взрыв шума через фильтр — основа для снейра, хэтов и хлопка. */
function noise(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  peak: number,
  decay: number,
  frequency: number,
  type: BiquadFilterType,
  onDone: () => void
): void {
  const source = ctx.createBufferSource();
  source.buffer = noiseBuffer(ctx);
  source.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = frequency;

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), time + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + decay);

  source.connect(filter);
  filter.connect(gain);
  gain.connect(input);

  source.onended = () => {
    source.disconnect();
    filter.disconnect();
    gain.disconnect();
    onDone();
  };
  source.start(time, Math.random() * 1.5);
  source.stop(time + decay + 0.02);
}

/** Клик метронома: акцент выше по тону. */
export function click(
  ctx: BaseAudioContext,
  input: AudioNode,
  time: number,
  accent: boolean,
  onDone: () => void
): void {
  pitchDrop(
    ctx,
    input,
    time,
    "square",
    accent ? 1800 : 1100,
    accent ? 1600 : 1000,
    0.01,
    accent ? 0.3 : 0.18,
    0.045,
    onDone
  );
}
