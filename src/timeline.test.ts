import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
});

function fakeAudioContext() {
  const starts: number[][] = [];
  const gainNode = { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
  const panNode = { pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
  const ctx = {
    createGain: () => gainNode,
    createStereoPanner: () => panNode,
    createBufferSource: () => ({
      buffer: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
      start: (...args: [number, number?, number?]) => {
        starts.push(args as number[]);
      },
      stop: vi.fn(),
    }),
  } as unknown as BaseAudioContext;
  return { ctx, starts };
}

describe("таймлайн и перемотка", () => {
  it("ограничивает позицию и откатывает старт на 3 секунды после остановки", async () => {
    const { TIMELINE_STEPS, clampTimelineStep, rewindStartStep, timelineStepSeconds } =
      await import("./timeline");

    expect(timelineStepSeconds(120)).toBeCloseTo(0.125);
    expect(clampTimelineStep(-5)).toBe(0);
    expect(clampTimelineStep(TIMELINE_STEPS + 100)).toBe(TIMELINE_STEPS - 1);
    expect(clampTimelineStep(Number.NaN)).toBe(0);

    // 3 секунды при 120 BPM — это 24 шага.
    expect(rewindStartStep(100, 120)).toBe(76);
    expect(rewindStartStep(10, 120)).toBe(0);
    // При 60 BPM шаг 0.25 с, 3 секунды — 12 шагов.
    expect(rewindStartStep(40, 60)).toBe(28);
    expect(rewindStartStep(20.5, 120)).toBeCloseTo(0);
  });

  it("переводит X курсора в шаг таймлайна", async () => {
    const { TIMELINE_STEPS, timelineStepAtX } = await import("./timeline");

    expect(timelineStepAtX(238 + 10 * 28 + 14, 238, 28)).toBe(10.5);
    expect(timelineStepAtX(238 - 100, 238, 28)).toBe(0);
    expect(timelineStepAtX(238 + TIMELINE_STEPS * 28 + 1000, 238, 28)).toBe(TIMELINE_STEPS - 1);
  });

  it("запускает звучащий аудиоклип с места перемотки и пропускает сыгранную часть", async () => {
    const { registerSample } = await import("./audio/sampler");
    const { startAudioClipsAtSeek } = await import("./audio/schedule");
    const { makeAudioTrack } = await import("./types");

    registerSample("seek-sample", { duration: 10 } as AudioBuffer, "");
    const track = makeAudioTrack("Аудио", "#4dc9ff");
    track.clips = [
      {
        id: "clip-1",
        sampleId: "seek-sample",
        sampleName: "Запись",
        startStep: 0,
        offsetSteps: 0,
        lengthSteps: 10,
      },
    ];
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const { ctx, starts } = fakeAudioContext();

    // 120 BPM: шаг 0.125 с; перемотка на 4.2 шага = 0.525 с.
    startAudioClipsAtSeek(ctx, {} as AudioNode, { bpm: 120 } as never, pattern, 4.2, 3);

    expect(starts).toHaveLength(1);
    expect(starts[0]?.[0]).toBe(3);
    expect(starts[0]?.[1]).toBeCloseTo(0.525);
    expect(starts[0]?.[2]).toBeCloseTo(0.725);
  });

  it("запускает клип, начинающийся внутри неполного первого шага после перемотки", async () => {
    const { registerSample } = await import("./audio/sampler");
    const { startAudioClipsAtSeek } = await import("./audio/schedule");
    const { makeAudioTrack } = await import("./types");

    registerSample("later-sample", { duration: 10 } as AudioBuffer, "");
    const track = makeAudioTrack("Аудио", "#4dc9ff");
    track.clips = [
      {
        id: "clip-2",
        sampleId: "later-sample",
        sampleName: "Позже",
        startStep: 4.5,
        offsetSteps: 0,
        lengthSteps: 2,
      },
    ];
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const { ctx, starts } = fakeAudioContext();

    startAudioClipsAtSeek(ctx, {} as AudioNode, { bpm: 120 } as never, pattern, 4.2, 3);

    expect(starts).toHaveLength(1);
    expect(starts[0]?.[0]).toBeCloseTo(3.0375);
    expect(starts[0]?.[1]).toBe(0);
    expect(starts[0]?.[2]).toBeCloseTo(0.25);
  });
});
