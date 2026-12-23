import { beforeEach, describe, expect, it, vi } from "vitest";

function createStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorage());
  vi.resetModules();
});

describe("аудиодорожка и запись голоса", () => {
  it("добавляет клип, двигает, обрезает, режет и удаляет его с отменой", async () => {
    const { Store } = await import("./state");

    const store = new Store();
    const trackId = store.addAudioTrack();
    const track = store.trackById(trackId);
    expect(track?.kind).toBe("audio");
    if (!track || track.kind !== "audio") throw new Error("нет аудиодорожки");
    expect(track.name).toBe("Вокал 1");
    expect(store.selectedTrackId).toBe(trackId);

    const clipId = store.addAudioClip(trackId, {
      id: "clip-1",
      sampleId: "sample-1",
      sampleName: "Запись 1",
      startStep: 0,
      offsetSteps: 0,
      lengthSteps: 10,
    });
    expect(clipId).toBe("clip-1");
    expect(track.clips).toHaveLength(1);

    store.moveAudioClip(trackId, "clip-1", 2);
    expect(track.clips[0]?.startStep).toBe(2);

    store.trimAudioClip(trackId, "clip-1", {
      startStep: 3,
      offsetSteps: 1,
      lengthSteps: 9,
    });
    expect(track.clips[0]).toMatchObject({ startStep: 3, offsetSteps: 1, lengthSteps: 9 });

    const rightId = store.sliceAudioClip(trackId, "clip-1", 7);
    expect(rightId).toBeTruthy();
    expect(track.clips).toHaveLength(2);
    expect(track.clips.find((clip) => clip.id === "clip-1")).toMatchObject({
      startStep: 3,
      offsetSteps: 1,
      lengthSteps: 4,
    });
    expect(track.clips.find((clip) => clip.id === rightId)).toMatchObject({
      startStep: 7,
      offsetSteps: 5,
      lengthSteps: 5,
      sampleId: "sample-1",
    });

    // Резать за пределами клипа нельзя.
    expect(store.sliceAudioClip(trackId, "clip-1", 100)).toBeNull();
    expect(track.clips).toHaveLength(2);

    store.removeAudioClip(trackId, rightId as string);
    expect(track.clips).toHaveLength(1);

    store.undo();
    expect(store.trackById(trackId)?.kind).toBe("audio");
    const restored = store.trackById(trackId);
    if (restored?.kind === "audio") expect(restored.clips).toHaveLength(2);
  });

  it("при записи поверх существующего клипа сохраняет старый и добавляет новый на той же дорожке", async () => {
    const { Store } = await import("./state");

    const store = new Store();
    const trackId = store.addAudioTrack();
    const firstId = store.addAudioClip(trackId, {
      id: "take-1",
      sampleId: "s1",
      sampleName: "Запись 1",
      startStep: 0,
      offsetSteps: 0,
      lengthSteps: 8,
    });
    const secondId = store.addAudioClip(trackId, {
      id: "take-2",
      sampleId: "s2",
      sampleName: "Запись 2",
      startStep: 0,
      offsetSteps: 0,
      lengthSteps: 8,
    });

    const track = store.trackById(trackId);
    if (!track || track.kind !== "audio") throw new Error("нет аудиодорожки");
    expect(track.clips.map((clip) => clip.id)).toEqual([firstId, secondId]);
    expect(track.clips[0]).toMatchObject({
      sampleId: "s1",
      sampleName: "Запись 1",
      startStep: 0,
      lengthSteps: 8,
    });
    expect(track.clips[1]).toMatchObject({
      sampleId: "s2",
      sampleName: "Запись 2",
      startStep: 0,
      lengthSteps: 8,
    });

    // Удаление нового дубля не затрагивает старый.
    store.removeAudioClip(trackId, secondId as string);
    const after = store.trackById(trackId);
    if (!after || after.kind !== "audio") throw new Error("нет аудиодорожки");
    expect(after.clips.map((clip) => clip.id)).toEqual([firstId]);
  });

  it("определяет, перекрывает ли новая запись существующий клип", async () => {
    const { overlapsExistingClip } = await import("./audio/clips");
    const clips = [
      { startStep: 0, lengthSteps: 8 },
      { startStep: 12, lengthSteps: 4 },
    ];

    expect(overlapsExistingClip(clips, 0, 8)).toBe(true);
    expect(overlapsExistingClip(clips, 4, 6)).toBe(true);
    expect(overlapsExistingClip(clips, 7.5, 1)).toBe(true);
    expect(overlapsExistingClip(clips, 13, 1)).toBe(true);
    // Вплотную (без общего участка) — не перекрытие.
    expect(overlapsExistingClip(clips, 8, 4)).toBe(false);
    expect(overlapsExistingClip(clips, 16, 2)).toBe(false);
    expect(overlapsExistingClip([], 0, 8)).toBe(false);
  });

  it("сохраняет сэмплы клипов в архив проекта и проходит схему", async () => {
    const { Store } = await import("./state");
    const { registerSample } = await import("./audio/sampler");
    const { unpackProjectFromZip } = await import("./zip");
    const { parseProject } = await import("./schemas");

    const sampleId = "voice-sample";
    const base64 = btoa("voice-audio");
    registerSample(sampleId, { duration: 1 } as AudioBuffer, base64);

    const store = new Store();
    const trackId = store.addAudioTrack();
    store.addAudioClip(trackId, {
      id: "clip-voice",
      sampleId,
      sampleName: "Запись 1",
      startStep: 0,
      offsetSteps: 0,
      lengthSteps: 8,
    });

    const archive = store.toArchive();
    const archiveBuffer = archive.buffer.slice(
      archive.byteOffset,
      archive.byteOffset + archive.byteLength
    ) as ArrayBuffer;
    const raw = JSON.parse(unpackProjectFromZip(archiveBuffer) ?? "{}") as {
      samples: Record<string, string>;
      patterns: Array<{ tracks: Array<{ id: string; kind: string; clips?: unknown[] }> }>;
    };
    expect(raw.samples[sampleId]).toBe(base64);
    const savedTrack = raw.patterns[0]?.tracks.find((track) => track.id === trackId);
    expect(savedTrack?.kind).toBe("audio");
    expect(savedTrack?.clips).toHaveLength(1);

    const parsed = parseProject(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const saved = parsed.data.patterns[0]?.tracks.find((track) => track.id === trackId);
    expect(saved?.kind).toBe("audio");
    if (saved?.kind === "audio") {
      expect(saved.clips[0]?.sampleId).toBe(sampleId);
    }
  });

  it("мигрирует проект девятой версии до актуальной", async () => {
    const { migrateProject } = await import("./migrations");
    const migrated = migrateProject({ schemaVersion: 9, name: "Старый" }) as {
      schemaVersion: number;
      name: string;
    };
    expect(migrated.schemaVersion).toBe(13);
    expect(migrated.name).toBe("Старый");
  });

  it("запускает клип аудиодорожки на его шаге через scheduleStep", async () => {
    const { makeAudioTrack } = await import("./types");
    const { registerSample } = await import("./audio/sampler");
    const { scheduleStep } = await import("./audio/schedule");

    registerSample("voice-1", { duration: 10, sampleRate: 44100 } as AudioBuffer, btoa("audio"));

    const track = makeAudioTrack("Вокал", "#7c5cff");
    track.clips = [
      {
        id: "c1",
        sampleId: "voice-1",
        sampleName: "Запись 1",
        startStep: 0,
        offsetSteps: 0.5,
        lengthSteps: 4,
      },
    ];
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const project = {
      schemaVersion: 10,
      name: "Тест",
      bpm: 120,
      swing: 0,
      master: 0.9,
      masterVst: null,
      groups: [],
      vstPresets: [],
      patterns: [pattern],
      scenes: [{ id: "s1", name: "Сцена", sequence: ["p1"] }],
      activePatternId: "p1",
      activeSceneId: "s1",
      samples: {},
    };

    const gainNode = { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    const sourceNode = {
      buffer: null as AudioBuffer | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    const ctx = {
      createGain: vi.fn(() => gainNode),
      createBufferSource: vi.fn(() => sourceNode),
    } as unknown as BaseAudioContext;

    const stops: Array<() => void> = [];
    let unregistered = false;
    const live = {
      onAudioClipStarted: (stop: () => void) => {
        stops.push(stop);
        return () => {
          unregistered = true;
        };
      },
    };

    scheduleStep(ctx, {} as AudioNode, project, pattern, 0, 1, false, undefined, undefined, live);
    expect(sourceNode.start).toHaveBeenCalledTimes(1);
    // 120 BPM: шаг = 0.125 с; offset 0.5 шага = 0.0625 с; длина 4 шага = 0.5 с.
    expect(sourceNode.start).toHaveBeenCalledWith(1, 0.0625, 0.5);

    // Остановка транспорта глушит запущенный клип и освобождает цепочку.
    expect(stops).toHaveLength(1);
    stops[0]!();
    expect(sourceNode.stop).toHaveBeenCalledTimes(1);
    expect(unregistered).toBe(true);
    expect(gainNode.disconnect).toHaveBeenCalled();
    const disconnects = gainNode.disconnect.mock.calls.length;
    sourceNode.onended?.();
    expect(gainNode.disconnect).toHaveBeenCalledTimes(disconnects);

    sourceNode.start.mockClear();
    scheduleStep(ctx, {} as AudioNode, project, pattern, 1, 1, false, undefined, undefined, live);
    expect(sourceNode.start).not.toHaveBeenCalled();
    expect(stops).toHaveLength(1);
  });

  it("новый дубль поверх старого звучит вместо него, а старый сохраняется вне перекрытия", async () => {
    const { makeAudioTrack } = await import("./types");
    const { registerSample } = await import("./audio/sampler");
    const { audibleClipSegments, scheduleStep } = await import("./audio/schedule");

    const clips = [
      {
        id: "old",
        sampleId: "voice-1",
        sampleName: "Старый",
        startStep: 0,
        offsetSteps: 0,
        lengthSteps: 8,
      },
      {
        id: "new",
        sampleId: "voice-1",
        sampleName: "Новый",
        startStep: 2,
        offsetSteps: 0,
        lengthSteps: 2,
      },
    ];
    expect(audibleClipSegments(clips, 0)).toEqual([
      { start: 0, end: 2 },
      { start: 4, end: 8 },
    ]);
    expect(audibleClipSegments(clips, 1)).toEqual([{ start: 2, end: 4 }]);

    registerSample("voice-1", { duration: 10, sampleRate: 44100 } as AudioBuffer, btoa("audio"));
    const track = makeAudioTrack("Вокал", "#7c5cff");
    track.clips = clips;
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const project = {
      schemaVersion: 10,
      name: "Тест",
      bpm: 120,
      swing: 0,
      master: 0.9,
      masterVst: null,
      groups: [],
      vstPresets: [],
      patterns: [pattern],
      scenes: [{ id: "s1", name: "Сцена", sequence: ["p1"] }],
      activePatternId: "p1",
      activeSceneId: "s1",
      samples: {},
    };

    const gainNode = { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    const sourceNode = {
      buffer: null as AudioBuffer | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      onended: null as (() => void) | null,
    };
    const ctx = {
      createGain: vi.fn(() => gainNode),
      createBufferSource: vi.fn(() => sourceNode),
    } as unknown as BaseAudioContext;

    // Шаг 0: звучит только начало старого дубля до перекрытия (шаги 0–2).
    scheduleStep(ctx, {} as AudioNode, project, pattern, 0, 1, false);
    expect(sourceNode.start).toHaveBeenCalledTimes(1);
    expect(sourceNode.start).toHaveBeenCalledWith(1, 0, 0.25);

    // Шаг 2: вместо старого включается новый дубль (шаги 2–4).
    sourceNode.start.mockClear();
    scheduleStep(ctx, {} as AudioNode, project, pattern, 2, 1.25, false);
    expect(sourceNode.start).toHaveBeenCalledTimes(1);
    expect(sourceNode.start).toHaveBeenCalledWith(1.25, 0, 0.25);

    // Шаг 4: старый дубль снова звучит со смещением 4 шага, до конца (шаги 4–8).
    sourceNode.start.mockClear();
    scheduleStep(ctx, {} as AudioNode, project, pattern, 4, 1.5, false);
    expect(sourceNode.start).toHaveBeenCalledTimes(1);
    expect(sourceNode.start).toHaveBeenCalledWith(1.5, 0.5, 0.5);
  });

  it("запускает длинный клип один раз по абсолютному таймлайну и не дублирует на повторе", async () => {
    const { makeAudioTrack } = await import("./types");
    const { registerSample } = await import("./audio/sampler");
    const { scheduleStep } = await import("./audio/schedule");

    registerSample("voice-long", { duration: 10, sampleRate: 44100 } as AudioBuffer, btoa("audio"));
    const track = makeAudioTrack("Вокал", "#7c5cff");
    track.clips = [
      {
        id: "long",
        sampleId: "voice-long",
        sampleName: "Длинная запись",
        startStep: 0,
        offsetSteps: 0,
        lengthSteps: 40,
      },
    ];
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const project = {
      schemaVersion: 10,
      name: "Тест",
      bpm: 120,
      swing: 0,
      master: 0.9,
      masterVst: null,
      groups: [],
      vstPresets: [],
      patterns: [pattern],
      scenes: [{ id: "s1", name: "Сцена", sequence: ["p1"] }],
      activePatternId: "p1",
      activeSceneId: "s1",
      samples: {},
    };

    const gainNode = { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    const sourceNode = {
      buffer: null as AudioBuffer | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      onended: null as (() => void) | null,
    };
    const ctx = {
      createGain: vi.fn(() => gainNode),
      createBufferSource: vi.fn(() => sourceNode),
    } as unknown as BaseAudioContext;

    // 120 BPM: шаг = 0.125 с, 40 шагов = 5 с. Клип стартует один раз на всю длину.
    scheduleStep(
      ctx,
      {} as AudioNode,
      project,
      pattern,
      0,
      0.05,
      false,
      undefined,
      undefined,
      undefined,
      0
    );
    expect(sourceNode.start).toHaveBeenCalledTimes(1);
    expect(sourceNode.start).toHaveBeenCalledWith(0.05, 0, 5);

    // Начало следующего повтора (абсолютный шаг 16) не перезапускает звучащий клип.
    scheduleStep(
      ctx,
      {} as AudioNode,
      project,
      pattern,
      0,
      2.05,
      false,
      undefined,
      undefined,
      undefined,
      16
    );
    expect(sourceNode.start).toHaveBeenCalledTimes(1);

    // Клип, сдвинутый за границу паттерна (шаг 20), запускается на абсолютном шаге 20.
    track.clips = [{ ...(track.clips[0] as (typeof track.clips)[number]), startStep: 20 }];
    scheduleStep(
      ctx,
      {} as AudioNode,
      project,
      pattern,
      4,
      2.55,
      false,
      undefined,
      undefined,
      undefined,
      20
    );
    expect(sourceNode.start).toHaveBeenCalledTimes(2);
    expect(sourceNode.start).toHaveBeenLastCalledWith(2.55, 0, 5);
  });
});
