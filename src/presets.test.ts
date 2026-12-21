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

let storage: Storage;

beforeEach(() => {
  storage = createStorage();
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
});

describe("пользовательские пресеты", () => {
  it("сохраняет и применяет пресет инструментальной дорожки", async () => {
    const { makeInstrumentTrack } = await import("./types");
    const { presetFromTrack, savePreset, getPresets } = await import("./presets");
    const { Store } = await import("./state");

    const source = makeInstrumentTrack("Исходный", "#7c5cff", {
      osc: "square",
      cutoff: 777,
      resonance: 12,
      attack: 0.5,
    });
    source.volume = 0.42;
    source.pan = -0.3;
    source.effects.reverb.enabled = true;
    source.effects.reverb.mix = 0.6;

    const preset = presetFromTrack(source, "  Мой синт  ");
    expect(preset).not.toBeNull();
    expect(preset?.kind).toBe("instrument");
    expect(preset?.name).toBe("Мой синт");
    savePreset(preset!);
    expect(getPresets("instrument")).toHaveLength(1);
    expect(storage.getItem("sexyswag:presets")).toContain("Мой синт");

    const store = new Store();
    const target = store.tracks.find((track) => track.kind === "instrument");
    expect(target?.kind).toBe("instrument");
    if (!target || target.kind !== "instrument") return;
    const oldVolume = target.volume;

    expect(store.applyTrackPreset(target.id, preset!)).toBeNull();
    expect(target.volume).toBeCloseTo(0.42);
    expect(target.pan).toBeCloseTo(-0.3);
    expect(target.effects.reverb.enabled).toBe(true);
    expect(target.effects.reverb.mix).toBeCloseTo(0.6);
    expect(target.params.osc).toBe("square");
    expect(target.params.cutoff).toBe(777);
    expect(target.params.resonance).toBe(12);
    expect(target.params.attack).toBeCloseTo(0.5);

    store.undo();
    const restored = store.trackById(target.id);
    expect(restored?.volume).toBeCloseTo(oldVolume);
  });

  it("сохраняет и применяет пресет барабанной дорожки", async () => {
    const { makeDrumTrack } = await import("./types");
    const { presetFromTrack, savePreset } = await import("./presets");
    const { Store } = await import("./state");

    const source = makeDrumTrack("Снейр", "snare", 16, "#00e5a0");
    source.volume = 0.55;
    source.pan = 0.25;
    source.effects.delay.enabled = true;
    source.effects.delay.time = 0.45;

    const preset = presetFromTrack(source, "Снейр с эхом");
    expect(preset?.kind).toBe("drum");
    savePreset(preset!);

    const store = new Store();
    const target = store.tracks.find((track) => track.kind === "drum");
    expect(target?.kind).toBe("drum");
    if (!target || target.kind !== "drum") return;

    expect(store.applyTrackPreset(target.id, preset!)).toBeNull();
    expect(target.kind).toBe("drum");
    expect(target.voice).toBe("snare");
    expect(target.volume).toBeCloseTo(0.55);
    expect(target.pan).toBeCloseTo(0.25);
    expect(target.effects.delay.enabled).toBe(true);
    expect(target.effects.delay.time).toBeCloseTo(0.45);

    const instrument = store.tracks.find((track) => track.kind === "instrument");
    if (!instrument) return;
    expect(store.applyTrackPreset(instrument.id, preset!)).toContain("другого типа");
  });

  it("применяет пресет сэмплера и предупреждает о незагруженном сэмпле", async () => {
    const { presetFromTrack, savePreset } = await import("./presets");
    const { Store } = await import("./state");
    const { loadSample } = await import("./audio/sampler");

    const store = new Store();
    store.addSamplerTrack("Луп", "sample-a");
    const source = store.tracks.find((track) => track.kind === "sampler");
    if (!source || source.kind !== "sampler") throw new Error("нет сэмплерной дорожки");
    source.sampleName = "Бочка";
    source.volume = 0.33;
    source.effects.reverb.enabled = true;
    savePreset(presetFromTrack(source, "Бочка-пресет")!);

    store.addSamplerTrack("Второй", "sample-b");
    const target = store.tracks.find((track) => track.kind === "sampler" && track.id !== source.id);
    if (!target || target.kind !== "sampler") throw new Error("нет второй сэмплерной дорожки");
    const preset = presetFromTrack(source, "Бочка-пресет");
    if (!preset) throw new Error("пресет не создан");

    const warning = store.applyTrackPreset(target.id, preset);
    expect(warning).toContain("не загружен");
    expect(target.sampleId).toBe("sample-b");
    expect(target.volume).toBeCloseTo(0.33);
    expect(target.effects.reverb.enabled).toBe(true);

    const ctx = { decodeAudioData: async () => ({}) } as unknown as BaseAudioContext;
    await loadSample(ctx, "sample-a", btoa("audio"));
    expect(store.applyTrackPreset(target.id, preset)).toBeNull();
    expect(target.sampleId).toBe("sample-a");
    expect(target.sampleName).toBe("Бочка");
  });

  it("экспортирует и импортирует пресеты в JSON", async () => {
    const { makeDrumTrack, makeInstrumentTrack, makeSamplerTrack } = await import("./types");
    const presetsModule = await import("./presets");

    const drum = makeDrumTrack("Кик", "kick", 16, "#7c5cff");
    const inst = makeInstrumentTrack("Синт", "#7c5cff");
    const sampler = makeSamplerTrack("Луп", "#7c5cff", "s1", "loop.wav");
    presetsModule.savePreset(presetsModule.presetFromTrack(drum, "Барабаны")!);
    presetsModule.savePreset(presetsModule.presetFromTrack(inst, "Синт")!);
    presetsModule.savePreset(presetsModule.presetFromTrack(sampler, "Сэмпл")!);

    const json = presetsModule.exportPresetsJson();
    const exported = JSON.parse(json) as { version: number; presets: unknown[] };
    expect(exported.version).toBe(1);
    expect(exported.presets).toHaveLength(3);

    storage.clear();
    vi.resetModules();
    const fresh = await import("./presets");
    const result = fresh.importPresetsJson(json);
    expect(result).toEqual({ imported: 3, skipped: 0 });
    expect(fresh.getPresets()).toHaveLength(3);
    expect(JSON.parse(storage.getItem("sexyswag:presets") ?? "[]")).toHaveLength(3);

    const repeat = fresh.importPresetsJson(json);
    expect(repeat).toEqual({ imported: 0, skipped: 3 });
    expect(fresh.getPresets()).toHaveLength(3);
  });

  it("при импорте пропускает некорректные записи и выдаёт id без него", async () => {
    const fresh = await import("./presets");
    const raw = JSON.stringify([
      {
        kind: "drum",
        name: "Без id",
        volume: 0.5,
        pan: 0,
        voice: "clap",
        effects: {},
      },
      { kind: "unknown", name: "Битая" },
      null,
    ]);
    const result = fresh.importPresetsJson(raw);
    expect(result).toEqual({ imported: 1, skipped: 2 });
    const imported = fresh.getPresets();
    expect(imported).toHaveLength(1);
    expect(imported[0]?.id).toBeTruthy();
    expect(imported[0]?.name).toBe("Без id");
  });

  it("обрабатывает ошибки импорта", async () => {
    const fresh = await import("./presets");
    expect(fresh.importPresetsJson("{")).toMatchObject({
      imported: 0,
      skipped: 0,
      error: "Файл не является корректным JSON",
    });
    expect(fresh.importPresetsJson('{"foo":1}')).toMatchObject({
      imported: 0,
      skipped: 0,
      error: "Ожидается массив пресетов или объект с полем presets",
    });
  });
});
