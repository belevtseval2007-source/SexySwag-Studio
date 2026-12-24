// Долговременное хранение сэмплов для автосохранения.
// В localStorage (sexyswag:autosave) лежит только структура проекта: Base64-аудио
// может занимать десятки мегабайт, поэтому сэмплы хранятся в IndexedDB.

const DB_NAME = "sexyswag-autosave-samples";
const DB_VERSION = 1;
const STORE_NAME = "samples";

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** Очередь операций: записи и очистка выполняются строго по порядку. */
let pending: Promise<void> = Promise.resolve();
/** Содержимое, уже записанное в IndexedDB в этом сеансе: id -> Base64. */
const persisted = new Map<string, string>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => {
        console.warn("Не удалось открыть хранилище сэмплов:", request.error);
        finish(null);
      };
    } catch (error) {
      console.warn("Не удалось открыть хранилище сэмплов:", error);
      finish(null);
    }
  });

  return dbPromise;
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Транзакция прервана"));
    tx.onerror = () => reject(tx.error ?? new Error("Ошибка транзакции"));
  });
}

function runExclusive(task: () => Promise<void>): Promise<void> {
  const next = pending.then(task, task);
  pending = next.catch(() => undefined);
  return next;
}

/** Ставит сэмпл в очередь на сохранение в IndexedDB (ошибки не прерывают работу). */
export function persistSample(sampleId: string, base64: string): void {
  if (!sampleId || !base64) return;
  if (persisted.get(sampleId) === base64) return;

  void runExclusive(async () => {
    const db = await openDb();
    if (!db) return;

    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(tx);
      const store = tx.objectStore(STORE_NAME);
      if (persisted.get(sampleId) !== base64) {
        store.put(base64, sampleId);
      }
      await done;
      persisted.set(sampleId, base64);
    } catch (error) {
      console.warn("Не удалось сохранить сэмпл в автосохранение:", error);
    }
  });
}

/**
 * Синхронизирует IndexedDB с текущим проектом: записывает недостающие сэмплы
 * из `entries` и удаляет сэмплы, которых больше нет среди `keepIds`.
 */
export function syncPersistedSamples(
  entries: ReadonlyArray<readonly [string, string]>,
  keepIds: ReadonlySet<string>
): void {
  void runExclusive(async () => {
    const db = await openDb();
    if (!db) return;

    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(tx);
      const store = tx.objectStore(STORE_NAME);

      const written: Array<[string, string]> = [];
      const writtenIds = new Set<string>();
      for (const [id, base64] of entries) {
        if (!id || !base64 || persisted.get(id) === base64) continue;
        store.put(base64, id);
        written.push([id, base64]);
        writtenIds.add(id);
      }

      const removed: string[] = [];
      const keysRequest = store.getAllKeys();
      keysRequest.onsuccess = () => {
        for (const key of keysRequest.result) {
          const id = String(key);
          if (!keepIds.has(id) && !writtenIds.has(id)) {
            store.delete(key);
            removed.push(id);
          }
        }
      };

      await done;
      for (const [id, base64] of written) persisted.set(id, base64);
      for (const id of removed) persisted.delete(id);
    } catch (error) {
      console.warn("Не удалось обновить автосохранение сэмплов:", error);
    }
  });
}

/** Читает сохранённые в IndexedDB сэмплы по списку ID. */
export async function loadPersistedSamples(
  sampleIds: readonly string[]
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  if (sampleIds.length === 0) return result;

  await pending;
  const db = await openDb();
  if (!db) return result;

  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    const done = transactionDone(tx);
    const store = tx.objectStore(STORE_NAME);
    const found = new Map<string, string>();

    for (const id of sampleIds) {
      const request = store.get(id);
      request.onsuccess = () => {
        if (typeof request.result === "string" && request.result) {
          found.set(id, request.result);
        }
      };
    }

    await done;
    for (const [id, base64] of found) {
      result[id] = base64;
      persisted.set(id, base64);
    }
  } catch (error) {
    console.warn("Не удалось прочитать сэмплы из автосохранения:", error);
  }

  return result;
}
