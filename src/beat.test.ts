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

describe("готовый бит", () => {
  it("получает название дорожки из имени файла и считает длительность рендера", async () => {
    const { beatTitleFromFileName, calculateRenderSeconds } = await import("./beat");

    expect(beatTitleFromFileName("C:\\Music\\My Beat.mp3")).toBe("My Beat");
    expect(beatTitleFromFileName("beat.final.wav")).toBe("beat.final");
    expect(beatTitleFromFileName(".mp3")).toBe("Бит");

    expect(calculateRenderSeconds(2, 4, [])).toBe(8);
    expect(calculateRenderSeconds(2, 4, [3, 9.5])).toBe(9.5);
    expect(calculateRenderSeconds(2, 4, [1])).toBe(8);
  });

  it("проверяет формат файла для drag & drop и кодирует его в Base64", async () => {
    const { isBeatFileName, arrayBufferToBase64 } = await import("./beat");

    expect(isBeatFileName("beat.wav")).toBe(true);
    expect(isBeatFileName("BEAT.MP3")).toBe(true);
    expect(isBeatFileName("ready.ogg")).toBe(true);
    expect(isBeatFileName("archive.zip")).toBe(false);
    expect(isBeatFileName("beat.flac")).toBe(false);
    expect(isBeatFileName("beat.wav.exe")).toBe(false);

    const small = new TextEncoder().encode("Hi").buffer as ArrayBuffer;
    expect(arrayBufferToBase64(small)).toBe("SGk=");

    const large = new Uint8Array(0x8000 * 2 + 3).fill(65);
    expect(arrayBufferToBase64(large.buffer)).toBe(btoa("A".repeat(large.length)));
  });

  it("добавляет дорожку бита, переключает цикл, двигает позицию и отменяет изменения", async () => {
    const { Store } = await import("./state");

    const store = new Store();
    const id = store.addBeatTrack("Мой бит", "sample-1", "my-beat.mp3", true, 4);
    const track = store.trackById(id);

    expect(track?.kind).toBe("beat");
    if (!track || track.kind !== "beat") throw new Error("нет дорожки бита");
    expect(track.name).toBe("Мой бит");
    expect(track.sampleId).toBe("sample-1");
    expect(track.sampleName).toBe("my-beat.mp3");
    expect(track.loop).toBe(true);
    expect(track.startStep).toBe(4);
    expect(store.selectedTrackId).toBe(id);

    store.setBeatLoop(id, false);
    expect(track.loop).toBe(false);
    store.setBeatStartStep(id, 12);
    expect(track.startStep).toBe(12);
    store.undo();
    expect(store.trackById(id)).toMatchObject({ kind: "beat", loop: false, startStep: 4 });
    store.undo();
    expect(store.trackById(id)).toMatchObject({ kind: "beat", loop: true, startStep: 4 });
  });

  it("сохраняет бит в архив проекта и проходит валидацию схемы", async () => {
    const { Store } = await import("./state");
    const { loadSample } = await import("./audio/sampler");
    const { unpackProjectFromZip } = await import("./zip");
    const { parseProject } = await import("./schemas");

    const sampleId = "beat-sample";
    const base64 = btoa("ready-beat-audio");
    const ctx = { decodeAudioData: async () => ({}) } as unknown as BaseAudioContext;
    await loadSample(ctx, sampleId, base64);

    const store = new Store();
    const id = store.addBeatTrack("Готовый бит", sampleId, "ready.mp3", false, 6);
    const archive = store.toArchive();
    const archiveBuffer = archive.buffer.slice(
      archive.byteOffset,
      archive.byteOffset + archive.byteLength
    ) as ArrayBuffer;
    const json = unpackProjectFromZip(archiveBuffer);
    expect(json).toBeTruthy();

    const raw = JSON.parse(json ?? "{}") as {
      schemaVersion: number;
      samples: Record<string, string>;
      patterns: Array<{
        tracks: Array<{ id: string; kind: string; loop?: boolean; startStep?: number }>;
      }>;
    };
    expect(raw.schemaVersion).toBe(13);
    expect(raw.samples[sampleId]).toBe(base64);
    expect(raw.patterns[0]?.tracks.find((track) => track.id === id)).toMatchObject({
      kind: "beat",
      loop: false,
      startStep: 6,
    });

    const parsed = parseProject(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const saved = parsed.data.patterns[0]?.tracks.find((track) => track.id === id);
    expect(saved?.kind).toBe("beat");
    if (saved?.kind === "beat") {
      expect(saved.sampleId).toBe(sampleId);
      expect(saved.loop).toBe(false);
      expect(saved.startStep).toBe(6);
    }
  });

  it("сохраняет и применяет пресет готового бита", async () => {
    const { makeBeatTrack } = await import("./types");
    const { presetFromTrack, savePreset } = await import("./presets");
    const { Store } = await import("./state");
    const { loadSample } = await import("./audio/sampler");

    const source = makeBeatTrack("Исходный бит", "#7c5cff", "s1", "source.wav", false, 5);
    source.volume = 0.55;
    source.effects.reverb.enabled = true;

    const preset = presetFromTrack(source, "Бит с ревербом");
    expect(preset?.kind).toBe("beat");
    savePreset(preset!);

    const store = new Store();
    const id = store.addBeatTrack("Цель", "s2", "target.wav");
    const warning = store.applyTrackPreset(id, preset!);
    expect(warning).toContain("не загружен");
    expect(store.trackById(id)).toMatchObject({ sampleId: "s2", loop: true, startStep: 0 });

    const ctx = { decodeAudioData: async () => ({}) } as unknown as BaseAudioContext;
    await loadSample(ctx, "s1", btoa("audio"));
    expect(store.applyTrackPreset(id, preset!)).toBeNull();
    expect(store.trackById(id)).toMatchObject({
      kind: "beat",
      sampleId: "s1",
      sampleName: "source.wav",
      loop: false,
      startStep: 5,
      volume: 0.55,
    });
  });

  it("запускает бит с нужным циклом и управляет громкостью и панорамой", async () => {
    const { makeBeatTrack } = await import("./types");
    const { startBeatTrack } = await import("./audio/schedule");

    const gainParam = { value: 1, setTargetAtTime: vi.fn() };
    const panParam = { value: 0, setTargetAtTime: vi.fn() };
    const gainNode = { gain: gainParam, connect: vi.fn(), disconnect: vi.fn() };
    const panNode = { pan: panParam, connect: vi.fn(), disconnect: vi.fn() };
    const source = {
      buffer: null as AudioBuffer | null,
      loop: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    const ctx = {
      createGain: () => gainNode,
      createStereoPanner: () => panNode,
      createBufferSource: () => source,
    } as unknown as BaseAudioContext;
    const buffer = { duration: 5 } as AudioBuffer;
    const track = makeBeatTrack("Бит", "#7c5cff", "s1", "beat.mp3", false);
    track.volume = 0.6;
    track.pan = 0.25;

    const playback = startBeatTrack(ctx, {} as AudioNode, buffer, track, 1.25);
    expect(source.buffer).toBe(buffer);
    expect(source.loop).toBe(false);
    expect(source.start).toHaveBeenCalledWith(1.25);
    expect(gainParam.value).toBe(0.6);
    expect(panParam.value).toBe(0.25);

    playback.setVolume(0.3);
    playback.setPan(-0.5);
    expect(gainParam.value).toBe(0.3);
    expect(panParam.value).toBe(-0.5);
    playback.setVolume(0.4, 2);
    expect(gainParam.setTargetAtTime).toHaveBeenCalledWith(0.4, 2, 0.015);

    playback.stop();
    expect(source.stop).toHaveBeenCalled();
    expect(gainNode.disconnect).toHaveBeenCalled();

    const looped = startBeatTrack(
      ctx,
      {} as AudioNode,
      buffer,
      track,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      2.5
    );
    expect(source.loop).toBe(false);
    expect(source.start).toHaveBeenCalledWith(0, 2.5);
    track.loop = true;
    const looping = startBeatTrack(ctx, {} as AudioNode, buffer, track, 0);
    expect(source.loop).toBe(true);
    looping.stop();
    looped.stop();
  });

  it("управляет циклом источника на лету и сообщает об окончании", async () => {
    const { makeBeatTrack } = await import("./types");
    const { startBeatTrack } = await import("./audio/schedule");

    const gainNode = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const source = {
      buffer: null as AudioBuffer | null,
      loop: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    const ctx = {
      createGain: () => gainNode,
      createStereoPanner: () => ({ pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }),
      createBufferSource: () => source,
    } as unknown as BaseAudioContext;
    const buffer = { duration: 5 } as AudioBuffer;
    const track = makeBeatTrack("Бит", "#7c5cff", "s1", "beat.mp3", true);

    const playback = startBeatTrack(ctx, {} as AudioNode, buffer, track, 0);
    expect(source.loop).toBe(true);
    expect(playback.ended).toBe(false);

    playback.setLoop(false);
    expect(source.loop).toBe(false);
    playback.setLoop(true);
    expect(source.loop).toBe(true);

    source.onended?.();
    expect(playback.ended).toBe(true);
  });

  it("одиночное прослушивание: включается и выключается кнопкой", async () => {
    const { Store } = await import("./state");

    const store = new Store();
    const track = store.tracks[0]!;
    expect(store.auditionTrackId).toBeNull();
    store.toggleAudition(track.id);
    expect(store.auditionTrackId).toBe(track.id);
    store.toggleAudition(track.id);
    expect(store.auditionTrackId).toBeNull();

    store.toggleAudition(track.id);
    store.removeTrack(track.id);
    expect(store.auditionTrackId).toBeNull();
  });

  it("не запускает бит по шагам внутри scheduleStep", async () => {
    const { makeBeatTrack } = await import("./types");
    const { scheduleStep } = await import("./audio/schedule");
    const track = makeBeatTrack("Бит", "#7c5cff", "s1", "beat.mp3");
    const pattern = { id: "p1", name: "Паттерн", length: 16, tracks: [track] };
    const project = {
      schemaVersion: 9,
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

    const swing = scheduleStep(
      {} as BaseAudioContext,
      {} as AudioNode,
      project,
      pattern,
      0,
      0,
      false
    );
    expect(swing).toBe(0);
  });

  it("мигрирует проекты седьмой и восьмой версий до актуальной", async () => {
    const { migrateProject } = await import("./migrations");
    const migrated = migrateProject({ schemaVersion: 7, name: "Старый" }) as {
      schemaVersion: number;
      name: string;
    };
    expect(migrated.schemaVersion).toBe(13);
    expect(migrated.name).toBe("Старый");

    const migrated8 = migrateProject({
      schemaVersion: 8,
      patterns: [
        {
          id: "p1",
          tracks: [
            {
              id: "b1",
              kind: "beat",
              name: "Бит",
              sampleId: "s1",
              sampleName: "beat.wav",
              loop: true,
            },
            { id: "b2", kind: "beat", startStep: 8.7 },
            { id: "d1", kind: "drum", startStep: 4 },
          ],
        },
      ],
    }) as {
      schemaVersion: number;
      patterns: Array<{ tracks: Array<{ id: string; startStep?: number }> }>;
    };
    expect(migrated8.schemaVersion).toBe(13);
    const tracks = migrated8.patterns[0]?.tracks ?? [];
    expect(tracks.find((track) => track.id === "b1")?.startStep).toBe(0);
    expect(tracks.find((track) => track.id === "b2")?.startStep).toBe(8);
    expect(tracks.find((track) => track.id === "d1")?.startStep).toBe(4);
  });
});
