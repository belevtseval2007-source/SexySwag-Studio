// Клиент VST3/VST2: renderer общается с нативным хостом только через preload/IPC.
import { bridge } from "../bridge";
import type { VstDescribeResult, VstInstrumentRequest, VstProgramsResult } from "../bridge";
import type {
  VstParameterInfo,
  VstPluginInfo,
  VstScanError,
  VstSlot,
  VstMidiEvent,
} from "../types";

export type { VstProgram } from "../bridge";

export interface VstScanOutcome {
  ok: boolean;
  plugins: VstPluginInfo[];
  errors: VstScanError[];
  error?: string;
}

export interface VstParametersOutcome {
  ok: boolean;
  parameters: VstParameterInfo[];
  error?: string;
}

export async function scanVstPlugins(extraDirs: string[] = []): Promise<VstScanOutcome> {
  const api = bridge()?.vst;
  if (!api) {
    return {
      ok: false,
      plugins: [],
      errors: [],
      error: "VST-хостинг доступен только в Electron",
    };
  }
  try {
    const result = await api.scan(extraDirs);
    return {
      ok: result.ok,
      plugins: result.plugins ?? [],
      errors: result.errors ?? [],
      error: result.error,
    };
  } catch (error) {
    return { ok: false, plugins: [], errors: [], error: String(error) };
  }
}

export async function chooseVstDirectory(): Promise<string | null> {
  const api = bridge()?.vst;
  if (!api) return null;
  try {
    const result = await api.chooseDirectory();
    return result.canceled ? null : (result.path ?? null);
  } catch {
    return null;
  }
}

export async function loadVstParameters(
  slot: VstSlot,
  sampleRate = 44100
): Promise<VstParametersOutcome> {
  const api = bridge()?.vst;
  if (!api) {
    return { ok: false, parameters: [], error: "VST-хостинг доступен только в Electron" };
  }
  try {
    const result = await api.parameters({
      format: slot.format,
      pluginPath: slot.path,
      classId: slot.classId,
      sampleRate,
      state: slot.state || undefined,
      params: slot.params,
      program: slot.program ?? null,
    });
    return {
      ok: result.ok,
      parameters: result.parameters ?? [],
      error: result.error,
    };
  } catch (error) {
    return { ok: false, parameters: [], error: String(error) };
  }
}

export interface VstStateOutcome {
  ok: boolean;
  state?: string;
  error?: string;
}

export async function captureVstState(slot: VstSlot, sampleRate = 44100): Promise<VstStateOutcome> {
  const api = bridge()?.vst;
  if (!api) {
    return { ok: false, error: "VST-хостинг доступен только в Electron" };
  }
  try {
    const result = await api.state({
      format: slot.format,
      pluginPath: slot.path,
      classId: slot.classId,
      sampleRate,
      state: slot.state || undefined,
      params: slot.params,
      program: slot.program ?? null,
    });
    return { ok: result.ok, state: result.state, error: result.error };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

export async function processWithVst(
  slot: VstSlot,
  channels: Float32Array[],
  sampleRate: number,
  bpm: number
): Promise<Float32Array[]> {
  if (!slot.enabled) return channels;

  const api = bridge()?.vst;
  if (!api) {
    throw new Error("VST-хостинг доступен только в Electron");
  }

  const result = await api.process({
    format: slot.format,
    pluginPath: slot.path,
    classId: slot.classId,
    sampleRate,
    bpm,
    state: slot.state || undefined,
    params: slot.params,
    program: slot.program || undefined,
    channels,
  });

  if (!result.ok || !result.channels || result.channels.length === 0) {
    throw new Error(result.error || `Не удалось обработать дорожку плагином ${slot.name}`);
  }

  return result.channels.map((channel) =>
    channel instanceof Float32Array ? channel : Float32Array.from(channel)
  );
}

export async function describeVstPlugin(
  slot: VstSlot,
  sampleRate = 44100
): Promise<VstDescribeResult> {
  const api = bridge()?.vst;
  if (!api) return { ok: false, error: "VST-хостинг доступен только в Electron" };
  try {
    return await api.describe({
      format: slot.format,
      pluginPath: slot.path,
      classId: slot.classId,
      sampleRate,
    });
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

export async function loadVstPrograms(
  slot: VstSlot,
  sampleRate = 44100
): Promise<VstProgramsResult> {
  const api = bridge()?.vst;
  if (!api)
    return {
      ok: false,
      programs: [],
      hasPrograms: false,
      error: "VST-хостинг доступен только в Electron",
    };
  try {
    const result = await api.programs({
      format: slot.format,
      pluginPath: slot.path,
      classId: slot.classId,
      sampleRate,
      state: slot.state || undefined,
      params: slot.params,
      program: slot.program ?? null,
    });
    return {
      ok: result.ok,
      programs: result.programs ?? [],
      hasPrograms: result.hasPrograms,
      error: result.error,
    };
  } catch (error) {
    return { ok: false, programs: [], hasPrograms: false, error: String(error) };
  }
}

/** Рендерит VSTi-инструмент из MIDI-событий в стерео-буфер. */
export async function renderVstInstrument(
  slot: VstSlot,
  events: VstMidiEvent[],
  length: number,
  sampleRate: number
): Promise<{ ok: boolean; channels?: Float32Array[]; error?: string }> {
  if (!slot.enabled) {
    return { ok: true, channels: [new Float32Array(length), new Float32Array(length)] };
  }

  const api = bridge()?.vst;
  if (!api) return { ok: false, error: "VST-хостинг доступен только в Electron" };

  const request: VstInstrumentRequest = {
    format: slot.format,
    pluginPath: slot.path,
    classId: slot.classId,
    sampleRate,
    length,
    events,
    state: slot.state || undefined,
    params: slot.params,
    program: slot.program || undefined,
  };

  try {
    const result = await api.instrument(request);
    if (!result.ok || !result.channels || result.channels.length === 0) {
      return { ok: false, error: result.error || `Инструмент ${slot.name} не выдал аудио` };
    }
    return {
      ok: true,
      channels: result.channels.map((c) => (c instanceof Float32Array ? c : Float32Array.from(c))),
    };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** Собирает все включённые VST-вставки проекта (для подтверждения перед экспортом). */
export function collectVstSlots(
  patterns: { tracks: VstSlotHolder[] }[],
  masterVst?: VstSlot | null,
  groups?: { vst?: VstSlot | null }[]
): VstSlot[] {
  const result: VstSlot[] = [];
  const seen = new Set<string>();
  const add = (slot: VstSlot | null | undefined) => {
    if (!slot?.enabled) return;
    const key = `${slot.format}|${slot.path}|${slot.classId}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(slot);
  };
  for (const pattern of patterns) {
    for (const track of pattern.tracks) add(track.vst);
  }
  add(masterVst);
  if (groups) {
    for (const group of groups) add(group.vst);
  }
  return result;
}

interface VstSlotHolder {
  vst?: VstSlot | null;
}
