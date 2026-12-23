// Хостинг VST2-плагинов в отдельном Node-процессе через нативный FFI-модуль koffi.
// Renderer никогда не загружает DLL напрямую: worker получает путь, метаданные
// и аудиоблоки через IPC. Хост запускается как в 64-битном, так и в 32-битном
// Node.js; поддерживаются VST2-эффекты и VSTi, параметры, программы, чанки
// состояния, live-стриминг и офлайн-рендер WAV.
const fs = require("node:fs");
const path = require("node:path");

const BLOCK_SIZE = 512;
const EFFECT_MAGIC = 0x56737450; // 'VstP'
const JSON_STATE_PREFIX = "VST2_JSON_STATE_V1:";
const KOFFI_KIT_KEY = Symbol.for("sexyswag.vst2.koffi.kit");
const MAX_PROGRAM_COUNT = 1024;
const MAX_PARAM_COUNT = 4096;

// AEffect flags
const EFF_FLAGS_CAN_REPLACING = 1 << 4;
const EFF_FLAGS_PROGRAM_CHUNKS = 1 << 5;
const EFF_FLAGS_IS_SYNTH = 1 << 8;

// AEffect dispatcher opcodes
const EFF_OPEN = 0;
const EFF_CLOSE = 1;
const EFF_SET_PROGRAM = 2;
const EFF_GET_PROGRAM = 3;
const EFF_GET_PROGRAM_NAME = 5;
const EFF_GET_PARAM_LABEL = 6;
const EFF_GET_PARAM_DISPLAY = 7;
const EFF_GET_PARAM_NAME = 8;
const EFF_SET_SAMPLE_RATE = 10;
const EFF_SET_BLOCK_SIZE = 11;
const EFF_MAINS_CHANGED = 12;
const EFF_GET_CHUNK = 23;
const EFF_SET_CHUNK = 24;
const EFF_PROCESS_EVENTS = 25;
const EFF_GET_PROGRAM_NAME_INDEXED = 29;
const EFF_GET_PLUG_CATEGORY = 35;
const EFF_GET_EFFECT_NAME = 45;
const EFF_GET_VENDOR_STRING = 47;
const EFF_GET_PRODUCT_STRING = 48;
const EFF_GET_VENDOR_VERSION = 49;
const EFF_GET_VST_VERSION = 58;
const EFF_SHELL_GET_NEXT_PLUGIN = 70;
const EFF_START_PROCESS = 71;
const EFF_STOP_PROCESS = 72;

// Host callback opcodes (audioMaster*)
const HOST_AUTOMATE = 0;
const HOST_VERSION = 1;
const HOST_CURRENT_ID = 2;
const HOST_IDLE = 3;
const HOST_WANT_MIDI = 6;
const HOST_GET_TIME = 7;
const HOST_PROCESS_EVENTS = 8;
const HOST_IO_CHANGED = 13;
const HOST_SIZE_WINDOW = 15;
const HOST_GET_SAMPLE_RATE = 16;
const HOST_GET_BLOCK_SIZE = 17;
const HOST_GET_INPUT_LATENCY = 18;
const HOST_GET_OUTPUT_LATENCY = 19;
const HOST_WILL_REPLACE_OR_ACCUMULATE = 22;
const HOST_GET_CURRENT_PROCESS_LEVEL = 23;
const HOST_GET_AUTOMATION_STATE = 24;
const HOST_GET_VENDOR_STRING = 32;
const HOST_GET_PRODUCT_STRING = 33;
const HOST_GET_VENDOR_VERSION = 34;
const HOST_CAN_DO = 37;
const HOST_GET_LANGUAGE = 38;
const HOST_GET_DIRECTORY = 41;
const HOST_UPDATE_DISPLAY = 42;
const HOST_BEGIN_EDIT = 43;
const HOST_END_EDIT = 44;

// VstTimeInfo flags
const TIME_TRANSPORT_PLAYING = 1 << 1;
const TIME_PPQ_POS_VALID = 1 << 9;
const TIME_TEMPO_VALID = 1 << 10;
const TIME_BARS_VALID = 1 << 11;
const TIME_TIMESIG_VALID = 1 << 13;

// VstEvent types
const EVENT_MIDI_TYPE = 1;

// VstPlugCategory
const PLUG_CATEGORY_SHELL = 10;

const SUPPORTED_HOST_CAPABILITIES = new Set([
  "sendvstevents",
  "sendvstmidievent",
  "receivevstevents",
  "receivevstmidievent",
  "receivevsttimeinfo",
  "startstopprocess",
  "bypass",
  "plugwantsvstevents",
  "plugwantsvstmidievent",
]);

const DEBUG = process.env.VST2_DEBUG === "1";
function debugLog(...args) {
  if (DEBUG) console.error("[vst2]", ...args);
}

let kit = null;
const libraryPool = new Map();
const streams = new Map();
let nextStreamId = 1;

function getKit() {
  if (kit) return kit;

  let koffi;
  try {
    koffi = require("koffi");
  } catch (error) {
    throw new Error(
      `Для VST2-плагинов требуется нативный модуль koffi (npm install koffi): ${
        error && error.message ? error.message : String(error)
      }`,
      { cause: error }
    );
  }

  if (!globalThis[KOFFI_KIT_KEY]) {
    const hostCallback = koffi.proto("Vst2HostCallback", "intptr_t", [
      "void *",
      "int32_t",
      "int32_t",
      "intptr_t",
      "void *",
      "float",
    ]);
    const dispatcherProc = koffi.proto("Vst2DispatcherProc", "intptr_t", [
      "void *",
      "int32_t",
      "int32_t",
      "intptr_t",
      "void *",
      "float",
    ]);
    const processProc = koffi.proto("Vst2ProcessProc", "void", [
      "void *",
      "float **",
      "float **",
      "int32_t",
    ]);
    const setParameterProc = koffi.proto("Vst2SetParameterProc", "void", [
      "void *",
      "int32_t",
      "float",
    ]);
    const getParameterProc = koffi.proto("Vst2GetParameterProc", "float", ["void *", "int32_t"]);
    const timeInfo = koffi.struct("Vst2TimeInfo", {
      samplePos: "float64",
      sampleRate: "float64",
      nanoSeconds: "float64",
      ppqPos: "float64",
      tempo: "float64",
      barStartPos: "float64",
      cycleStartPos: "float64",
      cycleEndPos: "float64",
      timeSigNumerator: "int32_t",
      timeSigDenominator: "int32_t",
      smpteOffset: "int32_t",
      smpteFrameRate: "int32_t",
      samplesToNextClock: "int32_t",
      flags: "int32_t",
    });
    const aeffect = koffi.struct("Vst2AEffect", {
      magic: "int32_t",
      dispatcher: "void *",
      process: "void *",
      setParameter: "void *",
      getParameter: "void *",
      numPrograms: "int32_t",
      numParams: "int32_t",
      numInputs: "int32_t",
      numOutputs: "int32_t",
      flags: "int32_t",
      resvd1: "intptr_t",
      resvd2: "intptr_t",
      initialDelay: "int32_t",
      realQualities: "int32_t",
      offQualities: "int32_t",
      ioRatio: "float",
      object: "void *",
      user: "void *",
      uniqueID: "int32_t",
      version: "int32_t",
      processReplacing: "void *",
      processDoubleReplacing: "void *",
      future: koffi.array("uint8_t", 56),
    });
    globalThis[KOFFI_KIT_KEY] = {
      koffi,
      hostCallback,
      dispatcherProc,
      processProc,
      setParameterProc,
      getParameterProc,
      timeInfo,
      aeffect,
    };
  }

  kit = globalThis[KOFFI_KIT_KEY];
  return kit;
}

function errorMessage(error) {
  if (!error) return "Неизвестная ошибка VST2";
  const code = error.code ? `[${error.code}] ` : "";
  return `${code}${error.message || String(error)}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toFloat32(value) {
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value) || value instanceof Uint8Array) return Float32Array.from(value);
  return new Float32Array(0);
}

function padChannel(channel, length) {
  if (channel.length === length) return channel;
  const result = new Float32Array(length);
  result.set(channel.subarray(0, Math.min(channel.length, length)));
  return result;
}

function decodeCString(buffer) {
  const end = buffer.indexOf(0);
  return (end < 0 ? buffer : buffer.subarray(0, end)).toString("utf8").trim();
}

function writeUtf8Z(koffi, ptr, text, maxBytes) {
  if (!ptr || maxBytes <= 0) return;
  const bytes = Buffer.from(String(text ?? ""), "utf8");
  const length = Math.min(bytes.length, Math.max(0, maxBytes - 1));
  const view = new Uint8Array(koffi.view(ptr, length + 1));
  view.fill(0);
  view.set(bytes.subarray(0, length));
}

function formatClassId(uniqueId, modulePath) {
  const unsigned = Number(uniqueId) >>> 0;
  if (unsigned !== 0) {
    return `VST2-${unsigned.toString(16).toUpperCase().padStart(8, "0")}`;
  }
  let hash = 2166136261;
  const input = path.basename(modulePath).toLowerCase();
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `VST2-${(hash >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

function parseCurrentIdFromClassId(classId) {
  const match = /^VST2-([0-9a-fA-F]{8})$/.exec(String(classId || ""));
  if (!match) return 0;
  return parseInt(match[1], 16) | 0;
}

function detectPeArchitectureFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) return "unknown";
  if (buffer.toString("ascii", 0, 2) !== "MZ") return "unknown";
  const peOffset = buffer.readUInt32LE(0x3c);
  if (!Number.isFinite(peOffset) || peOffset < 0 || peOffset + 6 > buffer.length) {
    return "unknown";
  }
  if (buffer.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") return "unknown";
  const machine = buffer.readUInt16LE(peOffset + 4);
  if (machine === 0x8664) return "x64";
  if (machine === 0x14c) return "x86";
  if (machine === 0xaa64) return "arm64";
  return `0x${machine.toString(16)}`;
}

function detectPeArchitectureFile(filePath) {
  if (process.platform !== "win32") return "unknown";
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (stat.size < 64) return "unknown";
    const buffer = Buffer.alloc(Math.min(4096, stat.size));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return detectPeArchitectureFromBuffer(buffer.subarray(0, read));
  } catch {
    return "unknown";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Игнорируем.
      }
    }
  }
}

function assertVst2Path(pluginPath) {
  if (typeof pluginPath !== "string" || !pluginPath.trim()) {
    throw new Error("Не указан путь к VST2-плагину");
  }
  if (!path.isAbsolute(pluginPath)) {
    throw new Error("Путь к VST2-плагину должен быть абсолютным");
  }
  if (!fs.existsSync(pluginPath)) {
    throw new Error(`VST2-плагин не найден: ${pluginPath}`);
  }
  const lower = pluginPath.toLowerCase();
  const isBundleDir =
    process.platform === "darwin" &&
    lower.endsWith(".vst") &&
    fs.statSync(pluginPath).isDirectory();
  const allowed =
    process.platform === "win32"
      ? [".dll"]
      : process.platform === "darwin"
        ? [".vst"]
        : [".so", ".vst"];
  if (!isBundleDir && !allowed.some((ext) => lower.endsWith(ext))) {
    const expected = process.platform === "win32" ? ".dll" : allowed.join("/");
    throw new Error(`Поддерживаются VST2-плагины (${expected}): ${pluginPath}`);
  }
}

function resolveVst2BinaryPath(modulePath) {
  const stat = fs.statSync(modulePath);
  if (!stat.isDirectory()) return modulePath;

  const macosDir = path.join(modulePath, "Contents", "MacOS");
  if (fs.existsSync(macosDir) && fs.statSync(macosDir).isDirectory()) {
    const entries = fs
      .readdirSync(macosDir, { withFileTypes: true })
      .filter((entry) => entry.isFile());
    const base = path.basename(modulePath).replace(/\.vst$/i, "");
    const match = entries.find((entry) => entry.name === base) || entries[0];
    if (match) return path.join(macosDir, match.name);
  }
  throw new Error(`VST2-бандл не содержит исполняемого файла: ${modulePath}`);
}

let kernel32 = null;
let setDllDirectoryW = null;

function configurePluginDirectory(binaryPath) {
  if (process.platform !== "win32") return;
  const { koffi } = getKit();
  if (!kernel32) kernel32 = koffi.load("kernel32.dll");
  if (!setDllDirectoryW) {
    setDllDirectoryW = kernel32.func("bool SetDllDirectoryW(str16 lpPathName)");
  }
  setDllDirectoryW(path.dirname(binaryPath));
}

function resetPluginDirectory() {
  if (process.platform !== "win32" || !setDllDirectoryW) return;
  try {
    setDllDirectoryW(null);
  } catch {
    // Ничего.
  }
}

function loadNativeLibrary(koffi, binaryPath) {
  if (process.platform === "win32") {
    const arch = detectPeArchitectureFile(binaryPath);
    if (arch === "x86" && process.arch !== "ia32") {
      throw new Error(
        `32-битный VST2-плагин требует 32-битного VST2-хоста (сейчас процесс ${process.arch})`
      );
    }
    if (arch === "x64" && process.arch !== "x64") {
      throw new Error(`Архитектура VST2-плагина x64 не подходит для процесса ${process.arch}`);
    }
    if (arch === "arm64" && process.arch !== "arm64") {
      throw new Error(`Архитектура VST2-плагина arm64 не подходит для процесса ${process.arch}`);
    }
    configurePluginDirectory(binaryPath);
    try {
      return koffi.load(path.resolve(binaryPath));
    } finally {
      resetPluginDirectory();
    }
  }
  return koffi.load(path.resolve(binaryPath));
}

function acquireLibrary(binaryPath) {
  const { koffi } = getKit();
  const key = path.resolve(binaryPath).toLowerCase();
  let entry = libraryPool.get(key);
  if (!entry) {
    entry = { lib: loadNativeLibrary(koffi, binaryPath), refCount: 0 };
    libraryPool.set(key, entry);
  }
  entry.refCount += 1;
  let released = false;
  return {
    lib: entry.lib,
    release() {
      if (released) return;
      released = true;
      entry.refCount -= 1;
      if (entry.refCount > 0) return;
      if (libraryPool.get(key) === entry) libraryPool.delete(key);
      try {
        entry.lib.unload();
      } catch {
        // Уже выгружена.
      }
    },
  };
}

function canDo(koffi, ptr) {
  if (!ptr) return false;
  let request;
  try {
    request = String(koffi.decode.string(ptr) || "")
      .trim()
      .toLowerCase();
  } catch {
    return false;
  }
  const supported = SUPPORTED_HOST_CAPABILITIES.has(request);
  debugLog("canDo", JSON.stringify(request), supported);
  return supported;
}

function createHostContext(koffi, types, pluginDirectory, options) {
  const dirBuffer = Buffer.from(`${pluginDirectory}\0`, "utf8");
  const state = {
    koffi,
    types,
    sampleRate: Number(options.sampleRate) || 44100,
    blockSize: Math.max(1, Math.min(BLOCK_SIZE, Number(options.blockSize) || BLOCK_SIZE)),
    bpm: Number(options.bpm) || 120,
    offline: options.offline === true,
    currentId: Number(options.currentId) || 0,
    samplePos: 0,
    latency: 0,
    timeInfoPtr: koffi.alloc(types.timeInfo, 1),
    dirBuffer,
    dirPtr: koffi.address(dirBuffer),
    callbackPtr: 0n,
    registered: 0n,
    unregister() {
      try {
        koffi.unregister(this.registered);
      } catch {
        // Уже снят.
      }
      try {
        koffi.free(this.timeInfoPtr);
      } catch {
        // Уже освобождён.
      }
    },
  };

  const callback = (_effectPtr, opcode, _index, _value, ptr) => {
    try {
      debugLog("host callback", opcode, "ptr", String(ptr));
      return handleHostCallback(state, Number(opcode), ptr);
    } catch (error) {
      debugLog("host callback error", opcode, errorMessage(error));
      return 0;
    }
  };
  state.registered = koffi.register(callback, koffi.pointer(types.hostCallback));
  state.callbackPtr = state.registered;
  return state;
}

function handleHostCallback(state, opcode, ptr) {
  const { koffi, types } = state;
  switch (opcode) {
    case HOST_AUTOMATE:
      return 0;
    case HOST_VERSION:
      return 2400;
    case HOST_CURRENT_ID:
      return state.currentId;
    case HOST_IDLE:
      return 0;
    case HOST_WANT_MIDI:
      return 1;
    case HOST_GET_TIME: {
      const ppq =
        state.sampleRate > 0 ? (state.samplePos / state.sampleRate) * (state.bpm / 60) : 0;
      const flags =
        TIME_TRANSPORT_PLAYING |
        TIME_PPQ_POS_VALID |
        TIME_TEMPO_VALID |
        TIME_BARS_VALID |
        TIME_TIMESIG_VALID;
      koffi.encode(state.timeInfoPtr, types.timeInfo, {
        samplePos: state.samplePos,
        sampleRate: state.sampleRate,
        nanoSeconds: 0,
        ppqPos: ppq,
        tempo: state.bpm,
        barStartPos: Math.floor(ppq / 4) * 4,
        cycleStartPos: 0,
        cycleEndPos: 0,
        timeSigNumerator: 4,
        timeSigDenominator: 4,
        smpteOffset: 0,
        smpteFrameRate: 0,
        samplesToNextClock: 0,
        flags,
      });
      return state.timeInfoPtr;
    }
    case HOST_PROCESS_EVENTS:
      return 0;
    case HOST_IO_CHANGED:
      return 1;
    case HOST_SIZE_WINDOW:
      return 1;
    case HOST_GET_SAMPLE_RATE:
      return state.sampleRate;
    case HOST_GET_BLOCK_SIZE:
      return state.blockSize;
    case HOST_GET_INPUT_LATENCY:
      return 0;
    case HOST_GET_OUTPUT_LATENCY:
      return state.latency;
    case HOST_WILL_REPLACE_OR_ACCUMULATE:
      return 1;
    case HOST_GET_CURRENT_PROCESS_LEVEL:
      return state.offline ? 3 : 2;
    case HOST_GET_AUTOMATION_STATE:
      return 0;
    case HOST_GET_VENDOR_STRING:
      if (ptr) writeUtf8Z(koffi, ptr, "Sexyswag Studio", 256);
      return 1;
    case HOST_GET_PRODUCT_STRING:
      if (ptr) writeUtf8Z(koffi, ptr, "Sexyswag Studio", 256);
      return 1;
    case HOST_GET_VENDOR_VERSION:
      return 1000;
    case HOST_CAN_DO:
      return canDo(koffi, ptr) ? 1 : 0;
    case HOST_GET_LANGUAGE:
      return 1;
    case HOST_GET_DIRECTORY:
      return state.dirPtr;
    case HOST_UPDATE_DISPLAY:
    case HOST_BEGIN_EDIT:
    case HOST_END_EDIT:
      return 0;
    default:
      return 0;
  }
}

function formatVstVersion(value) {
  const version = Number(value) || 0;
  if (version <= 0) return "";
  if (version < 1000) return String(version);
  const major = Math.floor(version / 1000);
  const minor = Math.floor((version % 1000) / 100);
  const patch = Math.floor((version % 100) / 10);
  if (major === 0 && minor === 0 && patch === 0) return String(version);
  return `${major}.${minor}.${patch}`;
}

function describeCategory(categoryId) {
  switch (categoryId) {
    case 1:
      return { category: "Effect", subCategories: "Fx" };
    case 2:
      return { category: "Instrument", subCategories: "Synth" };
    case 3:
      return { category: "Analysis", subCategories: "Analysis" };
    case 4:
      return { category: "Mastering", subCategories: "Fx" };
    case 5:
      return { category: "Spatializer", subCategories: "Fx" };
    case 6:
      return { category: "Room FX", subCategories: "Fx" };
    case 7:
      return { category: "Surround FX", subCategories: "Fx" };
    case 8:
      return { category: "Restoration", subCategories: "Fx" };
    case 9:
      return { category: "Offline Process", subCategories: "Fx" };
    case PLUG_CATEGORY_SHELL:
      return { category: "Shell", subCategories: "" };
    case 11:
      return { category: "Generator", subCategories: "Synth" };
    default:
      return { category: "VST2", subCategories: "" };
  }
}

function encodeJsonState(program, params) {
  const payload = JSON.stringify({ program, params });
  return Buffer.from(`${JSON_STATE_PREFIX}${payload}`, "utf8");
}

function decodeJsonState(buffer) {
  const text = buffer.toString("utf8");
  if (!text.startsWith(JSON_STATE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(text.slice(JSON_STATE_PREFIX.length));
    if (!parsed || typeof parsed !== "object") return null;
    const program = Number.isInteger(parsed.program) ? parsed.program : null;
    const params = Array.isArray(parsed.params)
      ? parsed.params.map((value) => clamp(Number(value) || 0, 0, 1))
      : [];
    return { program, params };
  } catch {
    return null;
  }
}

function midiBytesForEvent(event) {
  const channel = clamp(Math.round(Number(event.channel) || 0), 0, 15);
  const note = clamp(Math.round(Number(event.note) || 0), 0, 127);
  const velocity = clamp(Number(event.velocity ?? 0.8), 0, 1);
  if (event.type === "noteOn") {
    return [0x90 | channel, note, Math.round(velocity * 127)];
  }
  if (event.type === "noteOff") {
    return [0x80 | channel, note, Math.round(Math.max(0, Number(event.velocity) || 0) * 127)];
  }
  if (event.type === "controller") {
    const cc = clamp(Math.round(Number(event.controllerNumber) || 0), 0, 127);
    const value = clamp(Number(event.controllerValue) || 0, 0, 1);
    return [0xb0 | channel, cc, Math.round(value * 127)];
  }
  if (event.type === "pitchBend") {
    const raw = Number(event.value) || 0;
    const normalized = raw < -1 ? -1 : raw > 1 ? 1 : raw;
    const bend =
      normalized >= 0 && normalized <= 1 && raw >= 0
        ? Math.round(normalized * 16383)
        : Math.round((normalized + 1) * 8191.5);
    return [0xe0 | channel, bend & 0x7f, (bend >> 7) & 0x7f];
  }
  return [0xb0 | channel, 0, 0];
}

function allocateVstEvents(koffi, events) {
  const pointerSize = koffi.sizeof("void *");
  // VstEvents: int32 numEvents; intptr_t reserved; VstEvent* events[2].
  const eventsOffset = pointerSize === 8 ? 16 : 8;
  const totalHeader = eventsOffset + events.length * pointerSize;
  const headerPtr = koffi.alloc("uint8_t", totalHeader);
  const eventPtrs = [];
  try {
    const headerView = new Uint8Array(koffi.view(headerPtr, totalHeader));
    headerView.fill(0);
    const header = new DataView(headerView.buffer, headerView.byteOffset, totalHeader);
    header.setInt32(0, events.length, true);
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const eventPtr = koffi.alloc("uint8_t", 32);
      eventPtrs.push(eventPtr);
      const view = new Uint8Array(koffi.view(eventPtr, 32));
      view.fill(0);
      const data = new DataView(view.buffer, view.byteOffset, 32);
      data.setInt32(0, EVENT_MIDI_TYPE, true);
      data.setInt32(4, 32, true);
      data.setInt32(8, Math.max(0, Math.round(Number(event.deltaFrames) || 0)), true);
      const midi = midiBytesForEvent(event);
      view[24] = midi[0];
      view[25] = midi[1];
      view[26] = midi[2];
      view[27] = 0;
      if (pointerSize === 8) {
        header.setBigUint64(eventsOffset + i * pointerSize, eventPtr, true);
      } else {
        header.setUint32(eventsOffset + i * pointerSize, Number(eventPtr), true);
      }
    }
    return {
      headerPtr,
      free() {
        for (const ptr of eventPtrs) {
          try {
            koffi.free(ptr);
          } catch {
            // Ничего.
          }
        }
        try {
          koffi.free(headerPtr);
        } catch {
          // Ничего.
        }
      },
    };
  } catch (error) {
    for (const ptr of eventPtrs) {
      try {
        koffi.free(ptr);
      } catch {
        // Ничего.
      }
    }
    try {
      koffi.free(headerPtr);
    } catch {
      // Ничего.
    }
    throw error;
  }
}

class Vst2Plugin {
  constructor(modulePath, options = {}) {
    const currentKit = getKit();
    this.koffi = currentKit.koffi;
    this.types = currentKit;
    this.modulePath = modulePath;
    assertVst2Path(modulePath);
    this.binaryPath = resolveVst2BinaryPath(modulePath);
    this.blockSize = clamp(Math.round(Number(options.blockSize) || BLOCK_SIZE), 1, BLOCK_SIZE);
    this.sampleRate = Number(options.sampleRate) || 44100;
    this.currentId = Number(options.currentId) || 0;
    this.hasEffect = false;
    this.processStarted = false;
    this.disposed = false;
    this.library = null;
    this.buffers = null;
    this.effectPtr = 0n;
    this.effect = null;
    this.host = createHostContext(this.koffi, this.types, path.dirname(this.binaryPath), {
      sampleRate: this.sampleRate,
      blockSize: this.blockSize,
      bpm: options.bpm,
      offline: options.offline,
      currentId: this.currentId,
    });

    try {
      this.library = acquireLibrary(this.binaryPath);
      const lib = this.library.lib;
      let entry = null;
      for (const declaration of [
        "void *VSTPluginMain(void *hostCallback)",
        "void *main(void *hostCallback)",
      ]) {
        try {
          entry = lib.func(declaration);
          if (entry) break;
        } catch {
          // Пробуем следующую точку входа.
        }
      }
      if (!entry) {
        throw new Error("В библиотеке не найдена точка входа VSTPluginMain или main");
      }
      debugLog("calling entry", this.binaryPath);
      const effectPtr = entry(this.host.callbackPtr);
      debugLog("entry returned", String(effectPtr));
      if (!effectPtr || effectPtr === 0n || effectPtr === 0) {
        throw new Error("VST2-плагин не вернул указатель на AEffect");
      }
      this.effectPtr = effectPtr;
      this.refreshEffect();
      debugLog("AEffect", {
        magic: Number(this.effect.magic).toString(16),
        numPrograms: Number(this.effect.numPrograms),
        numParams: Number(this.effect.numParams),
        numInputs: Number(this.effect.numInputs),
        numOutputs: Number(this.effect.numOutputs),
        flags: Number(this.effect.flags),
        uniqueID: Number(this.effect.uniqueID),
      });
      const magic = Number(this.effect.magic) >>> 0;
      if (magic !== EFFECT_MAGIC) {
        throw new Error(`Некорректный заголовок VST2 (magic 0x${magic.toString(16)})`);
      }
      debugLog("effOpen");
      this.dispatch(EFF_OPEN, 0, 0, null, 0);
      this.hasEffect = true;
      debugLog("setSampleRate");
      this.setSampleRate(this.sampleRate);
      debugLog("setBlockSize");
      this.setBlockSize(this.blockSize);
      debugLog("mainsChanged");
      this.setMainsChanged(true);
      debugLog("startProcess");
      this.startProcess();
      this.processStarted = true;
      debugLog("constructor done");
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  refreshEffect() {
    this.effect = this.koffi.decode(this.effectPtr, this.types.aeffect);
    const delay = Math.max(
      0,
      Math.round(Number(this.effect.delay) || 0),
      Math.round(Number(this.effect.initialDelay) || 0)
    );
    this.host.latency = delay;
    return this.effect;
  }

  dispatch(opcode, index = 0, value = 0, ptr = null, opt = 0) {
    const dispatcher = this.effect && this.effect.dispatcher;
    if (!dispatcher || dispatcher === 0n) return 0;
    const result = this.koffi.call(
      dispatcher,
      this.types.dispatcherProc,
      this.effectPtr,
      opcode,
      index,
      value,
      ptr,
      opt
    );
    return typeof result === "bigint" ? Number(result) : result;
  }

  dispatchString(opcode, index = 0, size = 256) {
    const buffer = Buffer.alloc(size);
    this.dispatch(opcode, index, 0, buffer, 0);
    return decodeCString(buffer);
  }

  getParameter(index) {
    const getter = this.effect && this.effect.getParameter;
    if (!getter || getter === 0n) return 0;
    const value = this.koffi.call(getter, this.types.getParameterProc, this.effectPtr, index);
    return clamp(Number(value) || 0, 0, 1);
  }

  setParameter(index, value) {
    const setter = this.effect && this.effect.setParameter;
    if (!setter || setter === 0n) return;
    this.koffi.call(
      setter,
      this.types.setParameterProc,
      this.effectPtr,
      index,
      clamp(Number(value) || 0, 0, 1)
    );
  }

  getProgram() {
    return Number(this.dispatch(EFF_GET_PROGRAM, 0, 0, null, 0)) || 0;
  }

  setProgram(index) {
    const count = Math.max(0, Number(this.effect.numPrograms) || 0);
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    this.dispatch(EFF_SET_PROGRAM, index, 0, null, 0);
  }

  getChunk(index) {
    const pointerSize = this.koffi.sizeof("void *");
    const pointerBuffer = Buffer.alloc(pointerSize);
    pointerBuffer.fill(0);
    const size = Number(this.dispatch(EFF_GET_CHUNK, index, 0, pointerBuffer, 0)) || 0;
    if (size <= 0) return null;
    const dataPtr =
      pointerSize === 8 ? pointerBuffer.readBigUInt64LE(0) : BigInt(pointerBuffer.readUInt32LE(0));
    if (!dataPtr || dataPtr === 0n) return null;
    try {
      return Buffer.from(this.koffi.view(dataPtr, size));
    } catch {
      return null;
    }
  }

  setChunk(index, buffer) {
    if (!buffer || buffer.length === 0) return false;
    const result = this.dispatch(EFF_SET_CHUNK, index, buffer.length, buffer, 0);
    return Number(result) !== 0;
  }

  saveStateBuffer() {
    const flags = Number(this.effect.flags) || 0;
    if (flags & EFF_FLAGS_PROGRAM_CHUNKS) {
      const chunk = this.getChunk(0);
      if (chunk && chunk.length > 0) return chunk;
    }
    const program = this.getProgram();
    const count = clamp(Math.round(Number(this.effect.numParams) || 0), 0, MAX_PARAM_COUNT);
    const params = [];
    for (let index = 0; index < count; index++) {
      params.push(this.getParameter(index));
    }
    return encodeJsonState(program, params);
  }

  loadStateBuffer(buffer) {
    if (!buffer || buffer.length === 0) return;
    const jsonState = decodeJsonState(buffer);
    if (jsonState) {
      if (jsonState.program !== null) this.setProgram(jsonState.program);
      for (let index = 0; index < jsonState.params.length; index++) {
        if (index < (Number(this.effect.numParams) || 0)) {
          this.setParameter(index, jsonState.params[index]);
        }
      }
      return;
    }
    if ((Number(this.effect.flags) || 0) & EFF_FLAGS_PROGRAM_CHUNKS) {
      this.setChunk(0, buffer);
    }
  }

  setSampleRate(sampleRate) {
    this.sampleRate = Number(sampleRate) || 44100;
    this.host.sampleRate = this.sampleRate;
    this.dispatch(EFF_SET_SAMPLE_RATE, 0, 0, null, this.sampleRate);
  }

  setBlockSize(blockSize) {
    this.blockSize = clamp(Math.round(Number(blockSize) || BLOCK_SIZE), 1, BLOCK_SIZE);
    this.host.blockSize = this.blockSize;
    this.dispatch(EFF_SET_BLOCK_SIZE, 0, this.blockSize, null, 0);
  }

  setMainsChanged(active) {
    this.dispatch(EFF_MAINS_CHANGED, 0, active ? 1 : 0, null, 0);
  }

  startProcess() {
    this.dispatch(EFF_START_PROCESS, 0, 0, null, 0);
  }

  stopProcess() {
    this.dispatch(EFF_STOP_PROCESS, 0, 0, null, 0);
  }

  applySettings(request) {
    if (request.state) {
      const state = Buffer.from(String(request.state), "base64");
      if (state.length > 0) this.loadStateBuffer(state);
    }
    const program = request.program;
    if (program && Number.isInteger(Number(program.programIndex))) {
      this.setProgram(Number(program.programIndex));
    }
    if (request.params && typeof request.params === "object") {
      const count = Math.max(0, Number(this.effect.numParams) || 0);
      for (const [rawId, rawValue] of Object.entries(request.params)) {
        const index = Number(rawId);
        const value = Number(rawValue);
        if (!Number.isInteger(index) || index < 0 || index >= count) continue;
        if (!Number.isFinite(value)) continue;
        this.setParameter(index, value);
      }
    }
    this.refreshEffect();
  }

  getInfo() {
    const effect = this.refreshEffect();
    const flags = Number(effect.flags) || 0;
    const numInputs = Math.max(0, Number(effect.numInputs) || 0);
    const numOutputs = Math.max(0, Number(effect.numOutputs) || 0);
    const categoryId = Number(this.dispatch(EFF_GET_PLUG_CATEGORY, 0, 0, null, 0)) || 0;
    const mapped = describeCategory(categoryId);
    const isSynth = (flags & EFF_FLAGS_IS_SYNTH) !== 0 || categoryId === 2 || categoryId === 11;
    let hintedKind = "unknown";
    if (categoryId === PLUG_CATEGORY_SHELL) {
      hintedKind = "unknown";
    } else if (isSynth) {
      hintedKind = "instrument";
    } else if (numInputs > 0) {
      hintedKind = "effect";
    } else if (numOutputs > 0) {
      hintedKind = "instrument";
    }

    const effectName = this.dispatchString(EFF_GET_EFFECT_NAME, 0, 128);
    const productName = this.dispatchString(EFF_GET_PRODUCT_STRING, 0, 128);
    const fallbackName = path.basename(this.modulePath).replace(/\.[^.]+$/, "");
    const name = effectName || productName || fallbackName;
    const vendor = this.dispatchString(EFF_GET_VENDOR_STRING, 0, 128);
    const vendorVersion = Number(this.dispatch(EFF_GET_VENDOR_VERSION, 0, 0, null, 0)) || 0;
    const version = formatVstVersion(vendorVersion || Number(effect.version) || 0);
    const uniqueId = Number(effect.uniqueID) || this.currentId || 0;
    const classId = formatClassId(uniqueId, this.modulePath);
    const vstVersion = Number(this.dispatch(EFF_GET_VST_VERSION, 0, 0, null, 0)) || 0;

    return {
      format: "vst2",
      path: this.modulePath,
      classId,
      name,
      vendor,
      version,
      category: mapped.category,
      subCategories: mapped.subCategories,
      hintedKind,
      numAudioInputs: numInputs,
      numAudioOutputs: numOutputs,
      numMidiInputs: isSynth || vstVersion >= 2200 ? 1 : 0,
      hasController: false,
      uniqueId: Number(effect.uniqueID) || 0,
    };
  }

  freeBuffers() {
    const buffers = this.buffers;
    if (!buffers) return;
    this.buffers = null;
    try {
      this.koffi.free(buffers.inputPtrs);
    } catch {
      // Ничего.
    }
    try {
      this.koffi.free(buffers.outputPtrs);
    } catch {
      // Ничего.
    }
  }

  ensureBuffers() {
    const effect = this.refreshEffect();
    const numIn = Math.max(0, Number(effect.numInputs) || 0);
    const numOut = Math.max(0, Number(effect.numOutputs) || 0);
    const blockSize = this.blockSize;
    if (
      this.buffers &&
      this.buffers.numIn === numIn &&
      this.buffers.numOut === numOut &&
      this.buffers.blockSize === blockSize
    ) {
      return this.buffers;
    }
    this.freeBuffers();
    const pointerSize = this.koffi.sizeof("void *");
    const inputPtrs = this.koffi.alloc("float *", Math.max(1, numIn));
    const outputPtrs = this.koffi.alloc("float *", Math.max(1, numOut));
    const inputScratch = [];
    const outputScratch = [];
    for (let index = 0; index < Math.max(1, numIn); index++) {
      this.koffi.encode(inputPtrs, index * pointerSize, "float *", null);
    }
    for (let index = 0; index < Math.max(1, numOut); index++) {
      this.koffi.encode(outputPtrs, index * pointerSize, "float *", null);
    }
    for (let index = 0; index < numIn; index++) {
      const channel = new Float32Array(blockSize);
      inputScratch.push(channel);
      this.koffi.encode(
        inputPtrs,
        index * pointerSize,
        "float *",
        this.koffi.as(channel, "float *")
      );
    }
    for (let index = 0; index < numOut; index++) {
      const channel = new Float32Array(blockSize);
      outputScratch.push(channel);
      this.koffi.encode(
        outputPtrs,
        index * pointerSize,
        "float *",
        this.koffi.as(channel, "float *")
      );
    }
    this.buffers = {
      numIn,
      numOut,
      blockSize,
      inputPtrs,
      outputPtrs,
      inputScratch,
      outputScratch,
    };
    return this.buffers;
  }

  getProcessProc() {
    const effect = this.effect;
    if (!effect) return null;
    const flags = Number(effect.flags) || 0;
    if (
      flags & EFF_FLAGS_CAN_REPLACING &&
      effect.processReplacing &&
      effect.processReplacing !== 0n
    ) {
      return { fn: effect.processReplacing, proto: this.types.processProc };
    }
    if (effect.process && effect.process !== 0n) {
      return { fn: effect.process, proto: this.types.processProc };
    }
    if (effect.processReplacing && effect.processReplacing !== 0n) {
      return { fn: effect.processReplacing, proto: this.types.processProc };
    }
    return null;
  }

  processSamples({ inputL, inputR, outL, outR, outOffset = 0, count, events = [] }) {
    const buffers = this.ensureBuffers();
    const frames = clamp(Math.round(Number(count) || 0), 0, this.blockSize);
    if (frames <= 0) return;

    for (let channel = 0; channel < buffers.numIn; channel++) {
      const target = buffers.inputScratch[channel];
      target.fill(0, 0, frames);
      if (!inputL) continue;
      if (buffers.numIn === 1) {
        if (channel === 0) {
          for (let i = 0; i < frames; i++) {
            const left = inputL[i] ?? 0;
            const right = inputR ? (inputR[i] ?? left) : left;
            target[i] = (left + right) * 0.5;
          }
        }
      } else if (channel === 0) {
        target.set(inputL.subarray(0, Math.min(inputL.length, frames)), 0);
      } else if (channel === 1) {
        const source = inputR || inputL;
        target.set(source.subarray(0, Math.min(source.length, frames)), 0);
      }
    }
    for (let channel = 0; channel < buffers.numOut; channel++) {
      buffers.outputScratch[channel].fill(0, 0, frames);
    }

    let midi = null;
    if (Array.isArray(events) && events.length > 0) {
      midi = allocateVstEvents(this.koffi, events);
      try {
        this.dispatch(EFF_PROCESS_EVENTS, 0, 0, midi.headerPtr, 0);
      } catch {
        // Некоторые плагины не поддерживают события — не прерываем обработку.
      }
    }
    try {
      const processor = this.getProcessProc();
      if (!processor) {
        throw new Error(
          "VST2-плагин не поддерживает обработку аудио (нет process/processReplacing)"
        );
      }
      this.koffi.call(
        processor.fn,
        processor.proto,
        this.effectPtr,
        buffers.inputPtrs,
        buffers.outputPtrs,
        frames
      );
    } finally {
      if (midi) midi.free();
    }

    const out0 = buffers.outputScratch[0];
    const out1 = buffers.outputScratch[1] || out0;
    for (let i = 0; i < frames; i++) {
      const left = out0 ? (out0[i] ?? 0) : 0;
      const right = out1 ? (out1[i] ?? left) : left;
      outL[outOffset + i] = left;
      outR[outOffset + i] = right;
    }
    this.host.samplePos += frames;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.hasEffect) {
      if (this.processStarted) {
        try {
          this.stopProcess();
        } catch {
          // Ничего.
        }
        this.processStarted = false;
      }
      try {
        this.setMainsChanged(false);
      } catch {
        // Ничего.
      }
      try {
        this.dispatch(EFF_CLOSE, 0, 0, null, 0);
      } catch {
        // Ничего.
      }
    }
    this.hasEffect = false;
    this.freeBuffers();
    try {
      this.host?.unregister?.();
    } catch {
      // Ничего.
    }
    this.host = null;
    try {
      this.library?.release?.();
    } catch {
      // Ничего.
    }
    this.library = null;
  }
}

function createPlugin(request) {
  assertVst2Path(request && request.pluginPath);
  const currentId = parseCurrentIdFromClassId(request.classId);
  const plugin = new Vst2Plugin(request.pluginPath, {
    sampleRate: Number(request.sampleRate) || 44100,
    blockSize: Number(request.blockSize) || BLOCK_SIZE,
    bpm: Number(request.bpm) || 120,
    offline: request.processMode !== "realtime",
    currentId,
  });
  try {
    const info = plugin.getInfo();
    if (
      request.classId &&
      info.classId &&
      String(request.classId).toLowerCase() !== String(info.classId).toLowerCase()
    ) {
      throw new Error(
        `Модуль содержит другой VST2-плагин (${info.name}, ${info.classId}). ` +
          "Выберите плагин из списка заново."
      );
    }
    return { plugin, info };
  } catch (error) {
    plugin.dispose();
    throw error;
  }
}

function renderOffline(plugin, inputL, inputR, length, events, bpm) {
  const outL = new Float32Array(length);
  const outR = new Float32Array(length);
  const sorted = [...(events || [])].sort((a, b) => Number(a.offset || 0) - Number(b.offset || 0));
  let eventIndex = 0;
  plugin.host.samplePos = 0;
  if (bpm) plugin.host.bpm = bpm;
  for (let offset = 0; offset < length; offset += BLOCK_SIZE) {
    const count = Math.min(BLOCK_SIZE, length - offset);
    while (eventIndex < sorted.length && Number(sorted[eventIndex].offset || 0) < offset) {
      eventIndex += 1;
    }
    const blockEvents = [];
    let cursor = eventIndex;
    while (cursor < sorted.length && Number(sorted[cursor].offset || 0) < offset + count) {
      const event = sorted[cursor];
      blockEvents.push({
        ...event,
        deltaFrames: clamp(Math.round(Number(event.offset || 0) - offset), 0, count - 1),
      });
      cursor += 1;
    }
    eventIndex = cursor;
    const sliceL = inputL ? inputL.subarray(offset, offset + count) : null;
    const sliceR = inputR ? inputR.subarray(offset, offset + count) : sliceL;
    plugin.processSamples({
      inputL: sliceL,
      inputR: sliceR,
      outL,
      outR,
      outOffset: offset,
      count,
      events: blockEvents,
    });
  }
  plugin.refreshEffect();
  const latency = Math.max(0, Math.round(Number(plugin.host.latency) || 0));
  if (latency > 0 && latency < length) {
    outL.copyWithin(0, latency);
    outR.copyWithin(0, latency);
    outL.fill(0, length - latency);
    outR.fill(0, length - latency);
  }
  return { channels: [outL, outR], latencySamples: latency };
}

function inspectPlugin(modulePath) {
  assertVst2Path(modulePath);
  const first = new Vst2Plugin(modulePath, {
    sampleRate: 44100,
    blockSize: BLOCK_SIZE,
    offline: true,
    currentId: 0,
  });
  try {
    const category = Number(first.dispatch(EFF_GET_PLUG_CATEGORY, 0, 0, null, 0)) || 0;
    const firstInfo = first.getInfo();
    if (category !== PLUG_CATEGORY_SHELL) return [firstInfo];

    const children = [];
    const seen = new Set();
    for (let guard = 0; guard < 128; guard++) {
      const nameBuffer = Buffer.alloc(128);
      const rawId = Number(first.dispatch(EFF_SHELL_GET_NEXT_PLUGIN, 0, 0, nameBuffer, 0));
      if (!rawId) break;
      const unsignedId = rawId >>> 0;
      if (seen.has(unsignedId)) break;
      seen.add(unsignedId);
      const shellName = decodeCString(nameBuffer);
      let child = null;
      try {
        child = new Vst2Plugin(modulePath, {
          sampleRate: 44100,
          blockSize: BLOCK_SIZE,
          offline: true,
          currentId: rawId | 0,
        });
        const info = child.getInfo();
        if (!info.name || info.name === path.basename(modulePath).replace(/\.[^.]+$/, "")) {
          info.name = shellName || info.name;
        }
        if (info.classId === formatClassId(0, modulePath)) {
          info.classId = formatClassId(unsignedId, modulePath);
        }
        children.push(info);
      } catch {
        // Пропускаем битый дочерний плагин shell-оболочки.
      } finally {
        if (child) child.dispose();
      }
    }
    return children.length > 0 ? children : [firstInfo];
  } finally {
    first.dispose();
  }
}

function describe(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.applySettings(request || {});
    const info = plugin.getInfo();
    return {
      ok: true,
      format: "vst2",
      kind: info.hintedKind === "instrument" ? "instrument" : "effect",
      name: info.name,
      vendor: info.vendor,
      version: info.version,
      category: info.category,
      subCategories: info.subCategories,
      classId: info.classId,
      numAudioInputs: info.numAudioInputs,
      numAudioOutputs: info.numAudioOutputs,
      numMidiInputs: info.numMidiInputs,
      hasController: false,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function readPrograms(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.applySettings(request || {});
    const count = clamp(Math.round(Number(plugin.effect.numPrograms) || 0), 0, MAX_PROGRAM_COUNT);
    const current = plugin.getProgram();
    const programs = [];
    for (let index = 0; index < count; index++) {
      let name = "";
      const indexed = plugin.dispatchString(EFF_GET_PROGRAM_NAME_INDEXED, index, 128);
      if (indexed) {
        name = indexed;
      } else {
        plugin.setProgram(index);
        name = plugin.dispatchString(EFF_GET_PROGRAM_NAME, 0, 128);
      }
      programs.push({
        unitId: 0,
        listId: 0,
        programIndex: index,
        name: name || `Программа ${index + 1}`,
      });
    }
    if (current >= 0 && current < count) plugin.setProgram(current);
    return { ok: true, programs, hasPrograms: programs.length > 0 };
  } catch (error) {
    return { ok: false, programs: [], hasPrograms: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function readParameters(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.applySettings(request || {});
    const count = clamp(Math.round(Number(plugin.effect.numParams) || 0), 0, MAX_PARAM_COUNT);
    const parameters = [];
    for (let index = 0; index < count; index++) {
      const value = plugin.getParameter(index);
      const name = plugin.dispatchString(EFF_GET_PARAM_NAME, index, 64);
      const display = plugin.dispatchString(EFF_GET_PARAM_DISPLAY, index, 64);
      const label = plugin.dispatchString(EFF_GET_PARAM_LABEL, index, 64);
      parameters.push({
        id: index,
        title: name || `Параметр ${index + 1}`,
        shortTitle: name || "",
        units: label || "",
        stepCount: 0,
        value,
        displayValue: display || "",
      });
    }
    return { ok: true, parameters };
  } catch (error) {
    return { ok: false, error: errorMessage(error), parameters: [] };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function readState(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.applySettings(request || {});
    const state = plugin.saveStateBuffer();
    return { ok: true, state: state.toString("base64") };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function processAudio(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    const effect = plugin.effect;
    if (Math.max(0, Number(effect.numInputs) || 0) === 0) {
      throw new Error(
        "У этого плагина нет аудиовхода — похоже, это инструмент; используйте инструментальную дорожку"
      );
    }
    if (Math.max(0, Number(effect.numOutputs) || 0) === 0) {
      throw new Error("У VST2-плагина нет аудиовыхода");
    }
    plugin.applySettings(request || {});
    const input = Array.isArray(request.channels) ? request.channels : [];
    const left = toFloat32(input[0]);
    const right = toFloat32(input[1]);
    const length = Math.max(left.length, right.length);
    if (length === 0) throw new Error("Пустой аудиобуфер");
    const inL = padChannel(left, length);
    const inR = padChannel(right, length);
    const rendered = renderOffline(plugin, inL, inR, length, [], Number(request.bpm) || 120);
    return {
      ok: true,
      channels: rendered.channels,
      latencySamples: rendered.latencySamples,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function processInstrument(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    const effect = plugin.effect;
    const length = Math.max(0, Number(request.length) || 0);
    if (length <= 0) throw new Error("Пустой буфер инструмента");
    if (Math.max(0, Number(effect.numOutputs) || 0) === 0) {
      throw new Error("VST2-модуль не имеет аудиовыхода — это не инструмент");
    }
    plugin.applySettings(request || {});
    const events = Array.isArray(request.events) ? request.events : [];
    const rendered = renderOffline(plugin, null, null, length, events, Number(request.bpm) || 120);
    return {
      ok: true,
      channels: rendered.channels,
      latencySamples: rendered.latencySamples,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

function openStream(request) {
  let plugin = null;
  let stored = false;
  try {
    ({ plugin } = createPlugin(request));
    const effect = plugin.effect;
    const numInputs = Math.max(0, Number(effect.numInputs) || 0);
    const numOutputs = Math.max(0, Number(effect.numOutputs) || 0);
    if (numOutputs === 0) {
      throw new Error("У VST2-плагина нет аудиовыхода");
    }
    const sessionKind =
      request && (request.mode === "effect" || request.mode === "instrument")
        ? request.mode
        : plugin.getInfo().hintedKind === "instrument"
          ? "instrument"
          : "effect";
    if (sessionKind === "effect" && numInputs === 0) {
      throw new Error(
        "У этого плагина нет аудиовхода — похоже, это инструмент; используйте инструментальную дорожку"
      );
    }
    plugin.applySettings(request || {});
    plugin.host.samplePos = 0;
    plugin.host.offline = false;
    plugin.host.bpm = Number(request.bpm) || 120;
    const streamId = nextStreamId++;
    const latencySamples = Math.max(0, Math.round(Number(plugin.host.latency) || 0));
    streams.set(streamId, {
      plugin,
      kind: sessionKind,
      blockSize: plugin.blockSize,
      latencySamples,
    });
    stored = true;
    return {
      ok: true,
      streamId,
      kind: sessionKind,
      blockSize: plugin.blockSize,
      latencySamples,
      numAudioInputs: numInputs,
      numAudioOutputs: numOutputs,
      numMidiInputs: plugin.getInfo().numMidiInputs,
    };
  } catch (error) {
    if (plugin && !stored) plugin.dispose();
    return { ok: false, error: errorMessage(error) };
  }
}

function processStream(request) {
  const entry = streams.get(Number(request && request.streamId));
  if (!entry) {
    return { ok: false, error: "VST-поток не открыт (возможно, хост был перезапущен)" };
  }
  try {
    const count = clamp(
      Math.round(Number(request && request.numSamples) || entry.blockSize),
      0,
      entry.blockSize
    );
    if (count <= 0) return { ok: false, error: "Пустой аудиоблок" };
    const channels = Array.isArray(request.channels) ? request.channels : [];
    const inputL = channels[0] ? toFloat32(channels[0]) : null;
    const inputR = channels[1] ? toFloat32(channels[1]) : inputL;
    const events = Array.isArray(request.events)
      ? request.events.map((event) => ({
          ...event,
          deltaFrames: clamp(
            Math.round(Number(event.sampleOffset ?? event.offset ?? 0) || 0),
            0,
            count - 1
          ),
        }))
      : [];
    const outL = new Float32Array(count);
    const outR = new Float32Array(count);
    entry.plugin.processSamples({
      inputL,
      inputR,
      outL,
      outR,
      outOffset: 0,
      count,
      events,
    });
    return { ok: true, channels: [outL, outR] };
  } catch (error) {
    streams.delete(Number(request.streamId));
    try {
      entry.plugin.dispose();
    } catch {
      // Ничего.
    }
    return { ok: false, error: errorMessage(error) };
  }
}

function configureStream(request) {
  const entry = streams.get(Number(request && request.streamId));
  if (!entry) return { ok: false, error: "VST-поток не открыт" };
  try {
    const program = request.program;
    if (program && Number.isInteger(Number(program.programIndex))) {
      entry.plugin.setProgram(Number(program.programIndex));
    }
    if (request.params && typeof request.params === "object") {
      const count = Math.max(0, Number(entry.plugin.effect.numParams) || 0);
      for (const [rawId, rawValue] of Object.entries(request.params)) {
        const index = Number(rawId);
        const value = Number(rawValue);
        if (!Number.isInteger(index) || index < 0 || index >= count) continue;
        if (!Number.isFinite(value)) continue;
        entry.plugin.setParameter(index, value);
      }
    }
    entry.plugin.refreshEffect();
    entry.latencySamples = Math.max(0, Math.round(Number(entry.plugin.host.latency) || 0));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function closeStream(request) {
  const id = Number(request && request.streamId);
  const entry = streams.get(id);
  if (!entry) return { ok: true };
  streams.delete(id);
  try {
    entry.plugin.dispose();
  } catch {
    // Уже освобождён.
  }
  return { ok: true };
}

module.exports = {
  inspectPlugin,
  describe,
  readPrograms,
  readParameters,
  readState,
  processAudio,
  processInstrument,
  openStream,
  processStream,
  configureStream,
  closeStream,
  _test: {
    EFFECT_MAGIC,
    detectPeArchitectureFromBuffer,
    formatClassId,
    parseCurrentIdFromClassId,
    describeCategory,
    formatVstVersion,
    encodeJsonState,
    decodeJsonState,
    midiBytesForEvent,
    allocateVstEvents,
    getKit,
    Vst2Plugin,
  },
};
