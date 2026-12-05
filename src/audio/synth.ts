// Голос синтезатора: два осциллятора, фильтр низких частот и ADSR-огибающая.
import type { SynthParams } from '../types';
import { midiToFreq } from '../types';

/**
 * Играет одну ноту. Возвращает момент времени, после которого звучание гарантированно стихло,
 * — он нужен экспортёру, чтобы не обрезать хвост релиза.
 */
export function playNote(
  ctx: BaseAudioContext,
  input: AudioNode,
  params: SynthParams,
  midi: number,
  time: number,
  duration: number,
  velocity: number,
  onDone: () => void,
): number {
  const freq = midiToFreq(midi + params.octave * 12);
  const peak = Math.max(0.001, 0.28 * velocity);

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = params.cutoff;
  filter.Q.value = params.resonance;

  const amp = ctx.createGain();
  amp.gain.setValueAtTime(0.0001, time);

  const sustainLevel = Math.max(0.0002, peak * params.sustain);
  const attackEnd = time + Math.max(0.002, params.attack);
  const decayEnd = attackEnd + Math.max(0.005, params.decay);
  amp.gain.exponentialRampToValueAtTime(peak, attackEnd);
  amp.gain.exponentialRampToValueAtTime(sustainLevel, decayEnd);

  // Нота не может короче, чем атака+затухание, иначе огибаемая «схлопнется».
  const releaseStart = Math.max(time + duration, decayEnd);
  const releaseEnd = releaseStart + Math.max(0.02, params.release);
  amp.gain.setValueAtTime(sustainLevel, releaseStart);
  amp.gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

  filter.connect(amp);
  amp.connect(input);

  let pending = 2;
  const done = () => {
    pending -= 1;
    if (pending === 0) {
      filter.disconnect();
      amp.disconnect();
      onDone();
    }
  };

  const oscs: [OscillatorType, number][] = [
    [params.osc, 0],
    [params.osc2, params.detune],
  ];
  for (const [type, detune] of oscs) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = freq;
    osc.detune.value = detune;
    osc.connect(filter);
    osc.onended = done;
    osc.start(time);
    osc.stop(releaseEnd + 0.02);
  }

  return releaseEnd;
}
