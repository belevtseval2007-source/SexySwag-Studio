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

/** Минимальный IndexedDB для тестов: open + object store put/get/getAllKeys/delete. */
function createFakeIndexedDB(): IDBFactory {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  function createTransaction(data: Map<string, unknown>): IDBTransaction {
    const tx = {
      oncomplete: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onabort: null as (() => void) | null,
      objectStore: () => store,
    };

    let pending = 0;
    let completed = false;

    const maybeComplete = (): void => {
      if (pending > 0 || completed) return;
      completed = true;
      setTimeout(() => tx.oncomplete?.(), 0);
    };

    const enqueue = <T>(run: () => T): IDBRequest<T> => {
      pending += 1;
      const request = {
        result: undefined as T,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      setTimeout(() => {
        request.result = run();
        request.onsuccess?.();
        pending -= 1;
        if (pending === 0) maybeComplete();
      }, 0);
      return request as unknown as IDBRequest<T>;
    };

    const store = {
      put: (value: unknown, key: string) =>
        enqueue(() => {
          data.set(key, value);
          return key;
        }),
      get: (key: string) => enqueue(() => data.get(key)),
      getAllKeys: () => enqueue(() => [...data.keys()]),
      delete: (key: string) =>
        enqueue(() => {
          data.delete(key);
          return undefined;
        }),
    };

    setTimeout(maybeComplete, 0);
    return tx as unknown as IDBTransaction;
  }

  return {
    open(name: string) {
      const request = {
        result: undefined as unknown,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
      };
      setTimeout(() => {
        const isNew = !databases.has(name);
        if (isNew) databases.set(name, new Map());
        const stores = databases.get(name)!;
        const db = {
          objectStoreNames: { contains: (store: string) => stores.has(store) },
          createObjectStore: (store: string) => {
            stores.set(store, new Map());
            return {};
          },
          close: () => undefined,
          transaction: (storeName: string) => createTransaction(stores.get(storeName)!),
        };
        request.result = db;
        if (isNew) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorage());
  vi.stubGlobal("indexedDB", createFakeIndexedDB());
  vi.resetModules();
});

describe("Автосохранение сэмплов", () => {
  it("хранит сэмплы в IndexedDB, очищает неиспользуемые и читает обратно", async () => {
    const { persistSample, syncPersistedSamples, loadPersistedSamples } =
      await import("./audio/sample-storage");

    persistSample("old", "OLD");
    persistSample("keep", "KEEP-1");
    syncPersistedSamples(
      [
        ["keep", "KEEP-2"],
        ["fresh", "NEW"],
      ],
      new Set(["keep", "fresh", "missing"])
    );

    const loaded = await loadPersistedSamples(["old", "keep", "fresh", "missing"]);
    expect(loaded).toEqual({ keep: "KEEP-2", fresh: "NEW" });
  });

  it("после перезапуска проекта восстанавливает бит и аудиоклип в кеш", async () => {
    const sampler = await import("./audio/sampler");
    const { Store } = await import("./state");

    const store = new Store();
    const fakeBuffer = { duration: 2 } as AudioBuffer;
    sampler.registerSample("beat-s", fakeBuffer, btoa("beat-audio"));
    sampler.registerSample("vocal-s", fakeBuffer, btoa("vocal-audio"));

    const beatId = store.addBeatTrack("Бит", "beat-s", "beat.mp3");
    const audioId = store.addAudioTrack();
    store.addAudioClip(audioId, {
      id: "clip-1",
      sampleId: "vocal-s",
      sampleName: "Запись 1",
      startStep: 0,
      offsetSteps: 0,
      lengthSteps: 4,
    });

    // Ждём срабатывания автосохранения (debounce 600 мс).
    await new Promise((resolve) => setTimeout(resolve, 700));

    const saved = JSON.parse(localStorage.getItem("sexyswag:autosave") ?? "{}") as {
      samples: Record<string, string>;
    };
    expect(saved.samples).toEqual({});

    const { loadPersistedSamples } = await import("./audio/sample-storage");
    expect(await loadPersistedSamples(["beat-s", "vocal-s"])).toEqual({
      "beat-s": btoa("beat-audio"),
      "vocal-s": btoa("vocal-audio"),
    });

    // Эмулируем закрытие и повторный запуск приложения.
    vi.resetModules();
    const { store: restarted } = await import("./state");
    const restartedSampler = await import("./audio/sampler");

    const pattern = restarted.project.patterns[0]!;
    expect(pattern.tracks.find((track) => track.id === beatId)?.kind).toBe("beat");
    expect(pattern.tracks.find((track) => track.id === audioId)?.kind).toBe("audio");

    const ids = restartedSampler.collectProjectSampleIds(restarted.project);
    expect(ids.sort()).toEqual(["beat-s", "vocal-s"]);

    const ctx = {
      decodeAudioData: async () => ({ duration: 2 }),
    } as unknown as BaseAudioContext;
    const restored = await restartedSampler.restorePersistedSamples(ctx, ids);
    expect(restored).toBe(2);
    expect(restartedSampler.hasSample("beat-s")).toBe(true);
    expect(restartedSampler.hasSample("vocal-s")).toBe(true);
    expect(restartedSampler.getSampleBase64("beat-s")).toBe(btoa("beat-audio"));
  });
});
