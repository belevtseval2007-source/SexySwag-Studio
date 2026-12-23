import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const service = require("../electron/vst-service.cjs") as {
  detectPeArchitecture(filePath: string): string;
};
const host = require("../electron/vst2-host.cjs") as {
  describe(request: Record<string, unknown>): { ok: boolean; error?: string };
  readParameters(request: Record<string, unknown>): { ok: boolean; error?: string };
  inspectPlugin(path: string): unknown[];
  _test: {
    getKit(): {
      koffi: {
        sizeof(type: unknown): number;
        type(type: unknown): { members: Record<string, { offset: number }> };
        alloc(type: string, count: number): bigint;
        view(ptr: bigint, size: number): ArrayBuffer;
      };
      aeffect: unknown;
      timeInfo: unknown;
    };
    detectPeArchitectureFromBuffer(buffer: Buffer): string;
    formatClassId(uniqueId: number, modulePath: string): string;
    parseCurrentIdFromClassId(classId: string): number;
    encodeJsonState(program: number, params: number[]): Buffer;
    decodeJsonState(buffer: Buffer): { program: number | null; params: number[] } | null;
    midiBytesForEvent(event: Record<string, unknown>): number[];
    allocateVstEvents(
      koffi: unknown,
      events: Array<Record<string, unknown>>
    ): { headerPtr: bigint; free(): void };
  };
};

describe("VST2-хост", () => {
  it("раскладывает AEffect по 64-битному ABI VST2", () => {
    const kit = host._test.getKit();
    const size = kit.koffi.sizeof(kit.aeffect);
    expect(size).toBe(192);
    const members = kit.koffi.type(kit.aeffect).members;
    expect(members.magic.offset).toBe(0);
    expect(members.dispatcher.offset).toBe(8);
    expect(members.processReplacing.offset).toBe(120);
    expect(members.uniqueID.offset).toBe(112);
    expect(members.future.offset).toBe(136);
    expect(kit.koffi.sizeof(kit.timeInfo)).toBe(88);
  });

  it("формирует стабильный classId и MIDI-байты", () => {
    expect(host._test.formatClassId(0x1234abcd, "C:/VST/Test.dll")).toBe("VST2-1234ABCD");
    expect(host._test.parseCurrentIdFromClassId("VST2-1234ABCD")).toBe(0x1234abcd | 0);
    expect(host._test.parseCurrentIdFromClassId("other")).toBe(0);
    expect(host._test.formatClassId(0, "C:/VST/Test.dll")).toMatch(/^VST2-[0-9A-F]{8}$/);

    expect(
      host._test.midiBytesForEvent({ type: "noteOn", note: 60, velocity: 1, channel: 0 })
    ).toEqual([0x90, 60, 127]);
    expect(
      host._test.midiBytesForEvent({ type: "noteOff", note: 60, velocity: 0, channel: 1 })
    ).toEqual([0x81, 60, 0]);
    expect(
      host._test.midiBytesForEvent({
        type: "controller",
        controllerNumber: 7,
        controllerValue: 0.5,
        channel: 2,
      })
    ).toEqual([0xb2, 7, 64]);
    expect(host._test.midiBytesForEvent({ type: "pitchBend", value: 0.5, channel: 0 })).toEqual([
      0xe0, 0, 64,
    ]);
  });

  it("кодирует и декодирует JSON-состояние плагина без чанков", () => {
    const encoded = host._test.encodeJsonState(3, [0.25, 0.75]);
    expect(encoded.toString("utf8").startsWith("VST2_JSON_STATE_V1:")).toBe(true);
    expect(host._test.decodeJsonState(encoded)).toEqual({ program: 3, params: [0.25, 0.75] });
    expect(host._test.decodeJsonState(Buffer.from("not a state"))).toBeNull();
    expect(host._test.decodeJsonState(Buffer.from("VST2_JSON_STATE_V1:{bad"))).toBeNull();
  });

  it("определяет архитектуру PE-файла", () => {
    const pe = Buffer.alloc(256);
    pe.write("MZ", 0, "ascii");
    pe.writeUInt32LE(0x80, 0x3c);
    pe.write("PE\0\0", 0x80, "ascii");
    pe.writeUInt16LE(0x8664, 0x84);
    expect(host._test.detectPeArchitectureFromBuffer(pe)).toBe("x64");
    pe.writeUInt16LE(0x14c, 0x84);
    expect(host._test.detectPeArchitectureFromBuffer(pe)).toBe("x86");
    expect(host._test.detectPeArchitectureFromBuffer(Buffer.from("plain"))).toBe("unknown");
  });

  it("собирает VstEvents в нативной памяти и освобождает её", () => {
    const kit = host._test.getKit();
    const events = host._test.allocateVstEvents(kit.koffi, [
      { type: "noteOn", note: 60, velocity: 0.8, channel: 0, deltaFrames: 4 },
      { type: "noteOff", note: 60, velocity: 0, channel: 0, deltaFrames: 12 },
    ]);
    const header = new Uint8Array(kit.koffi.view(events.headerPtr, 16));
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    expect(view.getInt32(0, true)).toBe(2);
    events.free();
  });

  it("определяет архитектуру PE-файла в сервисе для выбора 64/32-битного хоста", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sexyswag-pe-"));
    try {
      const file = path.join(dir, "plugin.dll");
      const pe = Buffer.alloc(256);
      pe.write("MZ", 0, "ascii");
      pe.writeUInt32LE(0x80, 0x3c);
      pe.write("PE\0\0", 0x80, "ascii");
      pe.writeUInt16LE(0x14c, 0x84);
      writeFileSync(file, pe);
      expect(service.detectPeArchitecture(file)).toBe("x86");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("возвращает понятные ошибки для неверных путей", () => {
    expect(
      host.describe({ pluginPath: "relative.dll", classId: "", sampleRate: 44100 })
    ).toMatchObject({ ok: false, error: expect.stringContaining("абсолютным") });
    expect(
      host.readParameters({ pluginPath: "C:/nope/missing.dll", classId: "", sampleRate: 44100 })
    ).toMatchObject({ ok: false, error: expect.stringContaining("не найден") });
    expect(() => host.inspectPlugin("")).toThrow("Не указан путь");
  });
});
