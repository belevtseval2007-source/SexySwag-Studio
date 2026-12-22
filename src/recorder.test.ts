import { describe, expect, it } from "vitest";

function fakeBuffer(samples: Float32Array, sampleRate = 1000): AudioBuffer {
  return {
    length: samples.length,
    numberOfChannels: 1,
    sampleRate,
    duration: samples.length / sampleRate,
    getChannelData: () => samples,
  } as unknown as AudioBuffer;
}

describe("автообрезка записи по началу звука", () => {
  it("находит начало звука с запасом перед атакой", async () => {
    const { detectSoundOnset } = await import("./audio/recorder");
    const samples = new Float32Array(300);
    for (let i = 50; i < samples.length; i++) samples[i] = 0.5;

    const onset = detectSoundOnset(fakeBuffer(samples));
    // 50-й сэмпл (0.05 с) минус запас 12 мс.
    expect(onset).toBeCloseTo(0.038, 5);

    expect(detectSoundOnset(fakeBuffer(samples), 0)).toBeCloseTo(0.05, 5);
  });

  it("возвращает null для тишины и очень тихого шума", async () => {
    const { detectSoundOnset } = await import("./audio/recorder");
    expect(detectSoundOnset(fakeBuffer(new Float32Array(200)))).toBeNull();

    const noise = new Float32Array(200).fill(0.001);
    expect(detectSoundOnset(fakeBuffer(noise))).toBeNull();
  });

  it("не обрезает звук, начавшийся с самого начала буфера", async () => {
    const { detectSoundOnset } = await import("./audio/recorder");
    const samples = new Float32Array(100).fill(1);
    expect(detectSoundOnset(fakeBuffer(samples))).toBe(0);
  });
});
