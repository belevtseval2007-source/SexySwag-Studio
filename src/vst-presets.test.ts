import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", createStorage());
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("библиотека VST-пресетов проекта", () => {
  it("сохраняет, применяет и отменяет пресет слота VST3", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    if (!track) throw new Error("нет выбранной дорожки");

    store.setTrackVst(track.id, {
      format: "vst3" as const,
      path: "C:\\Program Files\\Common Files\\VST3\\Delay.vst3",
      classId: "DELAY-1",
      name: "Delay",
      vendor: "Vendor",
      category: "Fx",
      subCategories: "Delay",
      enabled: true,
      kind: "effect",
      program: { unitId: 0, programIndex: 2 },
      params: { "1": 0.25, "2": 0.75 },
      state: "STATE_A",
    });
    if (!track.vst) throw new Error("VST не назначен");

    const preset = store.saveVstPreset("  Мой дилей  ", track.vst);
    expect(preset?.name).toBe("Мой дилей");
    expect(preset?.pluginName).toBe("Delay");
    expect(preset?.program).toEqual({ unitId: 0, programIndex: 2 });
    expect(preset?.params).toEqual({ "1": 0.25, "2": 0.75 });
    expect(preset?.state).toBe("STATE_A");

    const duplicate = store.saveVstPreset("Мой дилей", track.vst, "STATE_B");
    expect(duplicate?.name).toBe("Мой дилей (2)");
    expect(duplicate?.state).toBe("STATE_B");

    store.setTrackVstParam(track.id, "1", 1);
    store.setTrackVstProgram(track.id, null);
    store.setTrackVstState(track.id, "STATE_OTHER");

    expect(store.applyVstPreset(preset!.id, { trackId: track.id })).toBeNull();
    expect(track.vst?.params).toEqual({ "1": 0.25, "2": 0.75 });
    expect(track.vst?.program).toEqual({ unitId: 0, programIndex: 2 });
    expect(track.vst?.state).toBe("STATE_A");

    store.undo();
    const restored = store.trackById(track.id);
    expect(restored?.vst?.params["1"]).toBe(1);
    expect(restored?.vst?.program).toBeNull();
    expect(restored?.vst?.state).toBe("STATE_OTHER");
  });

  it("не применяет пресет к другому плагину и удаляет пресеты с отменой", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    store.addInstrumentTrack();
    const other = store.selectedTrack;
    if (!track || !other || track.id === other.id) throw new Error("нет двух дорожек");

    const baseSlot = {
      format: "vst3" as const,
      path: "C:\\VST\\Synth.vst3",
      classId: "SYNTH-1",
      name: "Synth",
      vendor: "",
      category: "",
      subCategories: "",
      enabled: true,
      kind: "instrument" as const,
      program: null,
      params: { "10": 0.5 },
      state: "SYNTH_STATE",
    };
    store.setTrackVst(track.id, baseSlot);
    store.setTrackVst(other.id, { ...baseSlot, path: "C:\\VST\\Other.vst3", classId: "OTHER" });
    store.setTrackVstParam(track.id, "10", 0.9);
    const preset = store.saveVstPreset("Базовый", track.vst!);
    if (!preset) throw new Error("пресет не создан");

    const before = other.vst?.params["10"];
    expect(store.applyVstPreset(preset.id, { trackId: other.id })).toContain("другого плагина");
    expect(other.vst?.params["10"]).toBe(before);

    store.setTrackVstParam(track.id, "10", 0.6);
    expect(store.applyVstPreset(preset.id, { trackId: track.id })).toBeNull();
    expect(track.vst?.params["10"]).toBe(0.9);

    store.deleteVstPreset(preset.id);
    expect(store.vstPresetById(preset.id)).toBeUndefined();
    store.undo();
    expect(store.vstPresetById(preset.id)?.name).toBe("Базовый");
  });

  it("переименовывает пресет с проверкой имени и отменой", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    if (!track) throw new Error("нет выбранной дорожки");
    store.setTrackVst(track.id, {
      format: "vst3" as const,
      path: "C:\\VST\\Reverb.vst3",
      classId: "REV-1",
      name: "Reverb",
      vendor: "",
      category: "",
      subCategories: "",
      enabled: true,
      kind: "effect",
      program: null,
      params: { "3": 0.6 },
      state: "REV_STATE",
    });
    const first = store.saveVstPreset("Старое имя", track.vst!);
    const second = store.saveVstPreset("Другое", track.vst!);
    if (!first || !second) throw new Error("пресеты не созданы");

    const renamed = store.renameVstPreset(first.id, "  Новое имя  ");
    expect(renamed?.name).toBe("Новое имя");
    expect(store.vstPresetById(first.id)?.name).toBe("Новое имя");
    expect(store.vstPresetById(first.id)?.params).toEqual({ "3": 0.6 });
    expect(store.vstPresetById(first.id)?.state).toBe("REV_STATE");

    expect(store.renameVstPreset(first.id, "   ")).toBeNull();
    expect(store.renameVstPreset("missing", "Имя")).toBeNull();
    expect(store.renameVstPreset(first.id, "Другое")?.name).toBe("Другое (2)");

    store.undo();
    expect(store.vstPresetById(first.id)?.name).toBe("Новое имя");
    store.undo();
    expect(store.vstPresetById(first.id)?.name).toBe("Старое имя");
  });

  it("дублирует пресет с новым id, уникальным именем и отменой", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    if (!track) throw new Error("нет выбранной дорожки");
    store.setTrackVst(track.id, {
      format: "vst3" as const,
      path: "C:\\VST\\Chorus.vst3",
      classId: "CHO-1",
      name: "Chorus",
      vendor: "",
      category: "",
      subCategories: "",
      enabled: true,
      kind: "effect",
      program: { unitId: 0, programIndex: 1 },
      params: { "7": 0.35 },
      state: "CHO_STATE",
    });
    const original = store.saveVstPreset("Хорус", track.vst!);
    if (!original) throw new Error("пресет не создан");

    const copy = store.duplicateVstPreset(original.id);
    expect(copy).not.toBeNull();
    expect(copy?.id).not.toBe(original.id);
    expect(copy?.name).toBe("Хорус (2)");
    expect(copy?.path).toBe(original.path);
    expect(copy?.classId).toBe(original.classId);
    expect(copy?.params).toEqual({ "7": 0.35 });
    expect(copy?.program).toEqual({ unitId: 0, programIndex: 1 });
    expect(copy?.state).toBe("CHO_STATE");
    expect(store.project.vstPresets).toHaveLength(2);

    const third = store.duplicateVstPreset(original.id);
    expect(third?.name).toBe("Хорус (3)");
    expect(store.duplicateVstPreset("missing")).toBeNull();

    store.undo();
    expect(store.vstPresetById(third!.id)).toBeUndefined();
    expect(store.project.vstPresets).toHaveLength(2);
    expect(store.vstPresetById(original.id)?.name).toBe("Хорус");
  });

  it("сохраняет библиотеку в проекте и мигрирует схему v10 → v13", async () => {
    const { Store } = await import("./state");
    const { parseProject } = await import("./schemas");
    const { CURRENT_SCHEMA_VERSION, migrateProject } = await import("./migrations");

    expect(CURRENT_SCHEMA_VERSION).toBe(13);
    const migrated = migrateProject({ schemaVersion: 10 }) as {
      schemaVersion: number;
      vstPresets: unknown[];
    };
    expect(migrated.schemaVersion).toBe(13);
    expect(migrated.vstPresets).toEqual([]);

    const migrated11 = migrateProject({
      schemaVersion: 11,
      vstPresets: [
        { id: "p1", name: "Старый", path: "C:\\VST\\A.vst3", classId: "A", params: {}, state: "" },
      ],
    }) as { schemaVersion: number; vstPresets: Array<{ favorite: boolean; format: string }> };
    expect(migrated11.schemaVersion).toBe(13);
    expect(migrated11.vstPresets[0]?.favorite).toBe(false);
    expect(migrated11.vstPresets[0]?.format).toBe("vst3");

    const migrated12 = migrateProject({
      schemaVersion: 12,
      masterVst: { path: "C:\\VST\\Master.vst3", classId: "M", name: "Master" },
      groups: [{ id: "g1", name: "Группа", vst: { path: "C:\\VST\\Group.vst3", classId: "G" } }],
      patterns: [
        {
          id: "p1",
          tracks: [
            {
              id: "t1",
              kind: "instrument",
              name: "Синт",
              vst: { path: "C:\\VST\\Track.vst3", classId: "T", name: "Track" },
            },
          ],
        },
      ],
      vstPresets: [
        { id: "pr1", name: "Пресет", path: "C:\\VST\\Track.vst3", classId: "T", favorite: true },
      ],
    }) as {
      schemaVersion: number;
      masterVst: { format: string };
      groups: Array<{ vst: { format: string } }>;
      patterns: Array<{ tracks: Array<{ vst: { format: string } }> }>;
      vstPresets: Array<{ format: string; favorite: boolean }>;
    };
    expect(migrated12.schemaVersion).toBe(13);
    expect(migrated12.masterVst.format).toBe("vst3");
    expect(migrated12.groups[0]?.vst.format).toBe("vst3");
    expect(migrated12.patterns[0]?.tracks[0]?.vst.format).toBe("vst3");
    expect(migrated12.vstPresets[0]?.format).toBe("vst3");
    expect(migrated12.vstPresets[0]?.favorite).toBe(true);

    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    if (!track) throw new Error("нет выбранной дорожки");
    store.setTrackVst(track.id, {
      format: "vst3" as const,
      path: "C:\\VST\\Eq.vst3",
      classId: "EQ-1",
      name: "EQ",
      vendor: "",
      category: "",
      subCategories: "",
      enabled: true,
      kind: "effect",
      program: null,
      params: { "5": 0.4 },
      state: "EQ_STATE",
    });
    store.saveVstPreset("Тёплый эквалайзер", track.vst!);
    const parsed = parseProject(JSON.parse(JSON.stringify(store.project)) as unknown);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.vstPresets).toHaveLength(1);
      expect(parsed.data.vstPresets[0]?.name).toBe("Тёплый эквалайзер");
      expect(parsed.data.vstPresets[0]?.params).toEqual({ "5": 0.4 });
    }
  });

  it("обновляет пресет из текущего слота, переключает избранное и очищает библиотеку", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const track = store.selectedTrack;
    if (!track) throw new Error("нет выбранной дорожки");
    store.setTrackVst(track.id, {
      format: "vst3" as const,
      path: "C:\\VST\\Comp.vst3",
      classId: "COMP-1",
      name: "Comp",
      vendor: "",
      category: "",
      subCategories: "",
      enabled: true,
      kind: "effect",
      program: null,
      params: { "1": 0.2 },
      state: "STATE_A",
    });
    const preset = store.saveVstPreset("Компрессор", track.vst!);
    if (!preset) throw new Error("пресет не создан");
    expect(preset.favorite).toBe(false);

    store.setTrackVstParam(track.id, "1", 0.85);
    store.setTrackVstProgram(track.id, { unitId: 0, programIndex: 4 });
    store.setTrackVstState(track.id, "STATE_B");
    expect(store.updateVstPresetFromSlot(preset.id, track.vst!)).toBeNull();
    expect(store.vstPresetById(preset.id)).toMatchObject({
      name: "Компрессор",
      params: { "1": 0.85 },
      state: "STATE_B",
      program: { unitId: 0, programIndex: 4 },
      favorite: false,
    });

    const otherSlot = { ...track.vst!, path: "C:\\VST\\Other.vst3", classId: "OTHER" };
    expect(store.updateVstPresetFromSlot(preset.id, otherSlot)).toContain("другого плагина");
    expect(store.updateVstPresetFromSlot("missing", track.vst!)).toContain("не найден");

    expect(store.toggleVstPresetFavorite(preset.id)?.favorite).toBe(true);
    const copy = store.duplicateVstPreset(preset.id);
    expect(copy?.favorite).toBe(true);
    expect(store.toggleVstPresetFavorite(preset.id)?.favorite).toBe(false);
    expect(store.toggleVstPresetFavorite("missing")).toBeNull();

    expect(store.clearVstPresets()).toBe(2);
    expect(store.project.vstPresets).toHaveLength(0);
    expect(store.clearVstPresets()).toBe(0);
    store.undo();
    expect(store.project.vstPresets).toHaveLength(2);
    expect(store.vstPresetById(preset.id)?.favorite).toBe(false);
  });

  it("экспортирует и импортирует пресеты в другой проект", async () => {
    const { Store } = await import("./state");
    const { exportVstPresetsJson, parseVstPresetsJson } = await import("./vst-preset-io");

    const slot = {
      format: "vst3" as const,
      path: "C:\\VST\\Delay.vst3",
      classId: "DELAY-1",
      name: "Delay",
      vendor: "Vendor",
      category: "Fx",
      subCategories: "",
      enabled: true,
      kind: "effect" as const,
      program: { unitId: 0, programIndex: 1 },
      params: { "1": 0.25 },
      state: "STATE_1",
    };

    const source = new Store();
    source.addInstrumentTrack();
    const sourceTrack = source.selectedTrack;
    if (!sourceTrack) throw new Error("нет исходной дорожки");
    source.setTrackVst(sourceTrack.id, slot);
    source.saveVstPreset("Первый", sourceTrack.vst!);
    source.setTrackVstParam(sourceTrack.id, "1", 0.8);
    source.setTrackVstState(sourceTrack.id, "STATE_2");
    source.saveVstPreset("Второй", sourceTrack.vst!);
    source.toggleVstPresetFavorite(source.project.vstPresets[0]!.id);

    const json = exportVstPresetsJson(source.project.vstPresets);
    const exported = JSON.parse(json) as { version: number; presets: unknown[] };
    expect(exported.version).toBe(1);
    expect(exported.presets).toHaveLength(2);

    const parsed = parseVstPresetsJson(json);
    expect(parsed.error).toBeUndefined();
    expect(parsed.skipped).toBe(0);
    expect(parsed.presets).toHaveLength(2);
    expect(parsed.presets[0]?.favorite).toBe(true);

    const target = new Store();
    target.addInstrumentTrack();
    const targetTrack = target.selectedTrack;
    if (!targetTrack) throw new Error("нет целевой дорожки");
    target.setTrackVst(targetTrack.id, { ...slot, params: {}, state: "" });

    expect(target.importVstPresets(parsed.presets)).toEqual({ imported: 2, skipped: 0 });
    expect(target.project.vstPresets).toHaveLength(2);
    expect(target.vstPresetById(parsed.presets[0]!.id)?.name).toBe("Первый");
    expect(target.vstPresetById(parsed.presets[0]!.id)?.favorite).toBe(true);

    target.undo();
    expect(target.project.vstPresets).toHaveLength(0);

    expect(target.importVstPresets(parsed.presets)).toEqual({ imported: 2, skipped: 0 });
    expect(target.applyVstPreset(parsed.presets[0]!.id, { trackId: targetTrack.id })).toBeNull();
    const restoredTrack = target.trackById(targetTrack.id);
    expect(restoredTrack?.vst?.params).toEqual({ "1": 0.25 });
    expect(restoredTrack?.vst?.state).toBe("STATE_1");
    expect(restoredTrack?.vst?.program).toEqual({ unitId: 0, programIndex: 1 });

    expect(target.importVstPresets(parseVstPresetsJson(json).presets)).toEqual({
      imported: 0,
      skipped: 2,
    });
    expect(target.project.vstPresets).toHaveLength(2);
  });

  it("различает VST2 и VST3 при сохранении и применении пресета", async () => {
    const { Store } = await import("./state");
    const store = new Store();
    store.addInstrumentTrack();
    const first = store.selectedTrack;
    store.addInstrumentTrack();
    const second = store.selectedTrack;
    if (!first || !second) throw new Error("нет двух дорожек");

    const slot = {
      format: "vst2" as const,
      path: "C:\\VST\\Old.dll",
      classId: "VST2-1234ABCD",
      name: "Old",
      vendor: "",
      category: "Effect",
      subCategories: "Fx",
      enabled: true,
      kind: "effect" as const,
      program: null,
      params: { "0": 0.5 },
      state: "STATE",
    };
    store.setTrackVst(first.id, slot);
    const preset = store.saveVstPreset("Старый VST2", first.vst!);
    if (!preset) throw new Error("пресет не создан");
    expect(preset.format).toBe("vst2");

    store.setTrackVst(second.id, { ...slot, format: "vst3" });
    store.setTrackVstParam(second.id, "0", 0.1);
    expect(store.applyVstPreset(preset.id, { trackId: second.id })).toContain("другого плагина");
    expect(second.vst?.params["0"]).toBe(0.1);

    store.setTrackVstParam(first.id, "0", 0.1);
    expect(store.applyVstPreset(preset.id, { trackId: first.id })).toBeNull();
    expect(first.vst?.params["0"]).toBe(0.5);
  });

  it("при импорте пропускает битые записи и генерирует id", async () => {
    const { parseVstPresetsJson } = await import("./vst-preset-io");
    const parsed = parseVstPresetsJson(
      JSON.stringify({
        version: 1,
        presets: [
          {
            name: "Без id",
            format: "vst3" as const,
            path: "C:\\VST\\A.vst3",
            classId: "A",
            params: { "1": 0.5 },
            state: "S",
          },
          { name: "Битый" },
          null,
        ],
      })
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.skipped).toBe(2);
    expect(parsed.presets).toHaveLength(1);
    expect(parsed.presets[0]?.id).toBeTruthy();
    expect(parsed.presets[0]?.name).toBe("Без id");
    expect(parsed.presets[0]?.pluginName).toBe("VST3");
    expect(parsed.presets[0]?.format).toBe("vst3");
    expect(parsed.presets[0]?.favorite).toBe(false);

    expect(parseVstPresetsJson("{")).toMatchObject({
      presets: [],
      skipped: 0,
      error: "Файл не является корректным JSON",
    });
    expect(parseVstPresetsJson('{"foo":1}')).toMatchObject({
      presets: [],
      skipped: 0,
      error: "Ожидается массив пресетов или объект с полем presets",
    });
  });
});
