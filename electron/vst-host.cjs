// Хостинг VST3-плагинов в отдельном Node-процессе.
// Плагины — нативный код, поэтому renderer никогда не загружает их напрямую:
// только worker получает путь, метаданные и аудиоблоки через IPC.
//
// Поддерживаются VST3-эффекты (офлайн/WAV и live-превью) и VST3-инструменты
// (VSTi): для инструментов аудио генерируется из MIDI-событий. Также
// доступны программы/пресеты плагина (IUnitInfo // IProgramListData).
const fs = require("node:fs");
const path = require("node:path");
const { Host } = require("nvst3-host");

const BLOCK_SIZE = 512;

function errorMessage(error) {
  if (!error) return "Неизвестная ошибка VST3";
  const code = error.code ? `[${error.code}] ` : "";
  return `${code}${error.message || String(error)}`;
}

function looksLikeBundle(pluginPath) {
  const stat = fs.statSync(pluginPath);
  if (!stat.isDirectory()) return true; // Linux/редкие Windows-сборки: один файл .vst3
  return fs.existsSync(path.join(pluginPath, "Contents"));
}

function assertPluginPath(pluginPath) {
  if (typeof pluginPath !== "string" || !pluginPath.trim()) {
    throw new Error("Не указан путь к VST3-плагину");
  }
  if (!path.isAbsolute(pluginPath)) {
    throw new Error("Путь к VST3-плагину должен быть абсолютным");
  }
  if (!pluginPath.toLowerCase().endsWith(".vst3")) {
    throw new Error("Поддерживаются только VST3-плагины (.vst3)");
  }
  if (!fs.existsSync(pluginPath)) {
    throw new Error(`VST3-плагин не найден: ${pluginPath}`);
  }
  if (!looksLikeBundle(pluginPath)) {
    throw new Error("Папка .vst3 не содержит бандл Contents — это не VST3-плагин");
  }
}

function pluginInfo(info) {
  return {
    path: info.path,
    name: info.name,
    vendor: info.vendor,
    version: info.version,
    category: info.category,
    subCategories: info.subCategories,
    classId: info.classId,
    // Настоящий вид (эффект или инструмент) выясняется при загрузке, потому что
    // модуль может экспортировать несколько классов. Здесь показываем то, что
    // заявил производитель.
    hintedKind: classifyHint(info),
  };
}

function classifyHint(info) {
  const subs = String(info.subCategories || info.category || "").toLowerCase();
  if (subs.includes("instrument") || subs.includes("synth") || subs.includes("sampler"))
    return "instrument";
  if (subs.includes("fx") || subs.includes("effect")) return "effect";
  return "unknown";
}

/**
 * Читает метаданные одного .vst3-модуля, не создавая DSP-экземпляр.
 * Возвращает массив: некоторые модули экспортируют несколько классов.
 */
function inspectPlugin(pluginPath) {
  assertPluginPath(pluginPath);
  const result = Host.inspectPlugin(pluginPath);
  const list = Array.isArray(result) ? result : [result];
  // Модуль отдаёт и Audio Module Class, и Component Controller Class.
  // Хосту нужен только аудиомодуль — контроллер не загружается отдельно.
  return list.filter((info) => info.category === "Audio Module Class").map(pluginInfo);
}

function createPlugin(request) {
  assertPluginPath(request && request.pluginPath);

  const sampleRate = Number(request.sampleRate) || 44100;
  const host = new Host({
    sampleRate,
    maxBlockSize: BLOCK_SIZE,
    // Большой запас каналов, чтобы покрыть стерео, sidechain и многоканальные шины.
    // Плагин использует только те каналы, которые объявлены в его шинах.
    audioInputs: 8,
    audioOutputs: 8,
    sampleSize: Number(request.sampleSize) === 64 ? 64 : 32,
    processMode:
      request.processMode === "realtime"
        ? "realtime"
        : request.processMode === "prefetch"
          ? "prefetch"
          : "offline",
  });
  const plugin = host.load(request.pluginPath);
  const info = plugin.getInfo();

  if (
    request.classId &&
    info.classId &&
    request.classId.toLowerCase() !== info.classId.toLowerCase()
  ) {
    plugin.dispose();
    throw new Error(
      `Модуль содержит другой класс VST3 (${info.name}, ${info.classId}). ` +
        "Выберите плагин из списка заново."
    );
  }

  return { plugin, info };
}

/** Применяет сохранённое состояние, нормализованные параметры и программу/пресет. */
function applySettings(plugin, request) {
  if (request.state) {
    const state = Buffer.from(String(request.state), "base64");
    if (state.length > 0) plugin.loadState(state);
  }

  // Программа/пресет выбирается из IUnitInfo (после загрузки состояния, чтобы
  // выбранная программа перекрыла программные параметры из state).
  const program = request.program;
  if (program && Number.isInteger(program.unitId) && Number.isInteger(program.programIndex)) {
    try {
      plugin.selectProgram(Number(program.unitId), Number(program.programIndex));
    } catch {
      // Плагин без IUnitInfo — игнорируем выбор программы.
    }
  }

  if (request.params && typeof request.params === "object") {
    const changes = [];
    for (const [rawId, rawValue] of Object.entries(request.params)) {
      const id = Number(rawId);
      const value = Number(rawValue);
      if (!Number.isFinite(id) || !Number.isFinite(value)) continue;
      changes.push({ id, value: Math.min(1, Math.max(0, value)) });
    }
    if (changes.length > 0) plugin.setParameters(changes);
  }
}

/**
 * Определяет «настоящий» тип плагина по шинам: наличие MIDI-входа и аудио-входа.
 * VSTi-инструменты обычно имеют event (MIDI) вход без аудио-входа (или с ним,
 * для эффект-подобных гибридов); эффекты — аудио-вход и, как правило, нет MIDI.
 */
function resolveKind(plugin, info) {
  const snapshot = plugin.getPluginInfo();
  const midiInputs = (snapshot.eventInputBuses || []).filter((b) => b.active !== false);
  const audioInputs = (snapshot.audioInputBuses || []).filter((b) => b.active !== false);
  const hasMidiIn = midiInputs.length > 0;
  const hasAudioIn = audioInputs.length > 0;

  // Инструмент: есть MIDI-вход и нет аудио-входа (чистый VSTi).
  if (hasMidiIn && !hasAudioIn) return "instrument";
  // Явный инструмент, заявленный в сабкатегориях, даже при наличии аудио-входа.
  const subs = String(info.subCategories || "").toLowerCase();
  if (
    hasMidiIn &&
    (subs.includes("instrument") || subs.includes("synth") || subs.includes("sampler"))
  ) {
    return "instrument";
  }
  // Всё остальное — эффект (в т.ч. гибриды с аудио и MIDI-входом).
  return "effect";
}

/** Возвращает подпись плагина вместе с определённым типом (effect/instrument). */
function describe(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // flush-блок не обязателен.
    }
    const info = plugin.getInfo();
    return {
      ok: true,
      kind: resolveKind(plugin, info),
      name: info.name,
      vendor: info.vendor,
      version: info.version,
      category: info.category,
      subCategories: info.subCategories,
      classId: info.classId,
      numAudioInputs: info.numAudioInputs,
      numAudioOutputs: info.numAudioOutputs,
      numMidiInputs: info.numMidiInputs,
      hasController: info.hasController,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

/** Возвращает программы/пресеты плагина верхнего уровня (IUnitInfo). */
function readPrograms(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request || {});
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // См. describe.
    }

    const programs = [];
    const unitCount = plugin.getUnitCount();

    // Строим соответствие listId -> programCount из IUnitInfo::getProgramListInfo.
    const listIdToCount = new Map();
    const listCount = plugin.getProgramListCount();
    for (let listIndex = 0; listIndex < listCount; listIndex++) {
      try {
        const listInfo = plugin.getProgramListInfo(listIndex);
        if (listInfo) listIdToCount.set(listInfo.id, listInfo.programCount);
      } catch {
        // Плагин может кидать исключения на пустых списках.
      }
    }

    // Проходим по всем unit'ам и их program-list'ам.
    for (let unitIndex = 0; unitIndex < unitCount; unitIndex++) {
      let unit;
      try {
        unit = plugin.getUnitInfo(unitIndex);
      } catch {
        continue;
      }
      if (unit.programListId < 0) continue;

      const listId = unit.programListId;
      const programCount = listIdToCount.has(listId) ? listIdToCount.get(listId) : 0;

      for (let programIndex = 0; programIndex < programCount; programIndex++) {
        let name = "";
        try {
          name = plugin.getProgramName(listId, programIndex);
        } catch {
          name = `Программа ${programIndex + 1}`;
        }
        programs.push({
          unitId: unit.id,
          listId,
          programIndex,
          name: name || `Программа ${programIndex + 1}`,
        });
      }
    }

    // Если IUnitInfo не реализован, но заявление параметров всё равно читается,
    // вернём пустой список — пресеты недоступны.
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
    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // Не все плагины поддерживают parameter-flush блок; параметры
      // применятся на первом звуковом блоке.
    }

    const count = plugin.getParameterCount();
    const parameters = [];
    for (let index = 0; index < count; index++) {
      const info = plugin.getParameterInfo(index);
      let value = 0;
      let displayValue = "";
      try {
        value = plugin.getParameter(info.id);
        displayValue = plugin.formatParameter(info.id, value);
      } catch {
        // Некоторые плагины не умеют форматировать отдельные параметры.
      }
      parameters.push({
        id: info.id,
        title: info.title || info.shortTitle || `Параметр ${index + 1}`,
        shortTitle: info.shortTitle || "",
        units: info.units || "",
        stepCount: info.stepCount || 0,
        value,
        displayValue,
      });
    }

    return { ok: true, parameters };
  } catch (error) {
    return { ok: false, error: errorMessage(error), parameters: [] };
  } finally {
    if (plugin) plugin.dispose();
  }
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

/** Добавляет все MIDI-события (NoteOn/NoteOff) в плагин в порядке возрастания offset. */
function scheduleMidi(plugin, events) {
  const sorted = [...events].sort((a, b) => a.offset - b.offset);
  for (const ev of sorted) {
    if (ev.type === "noteOn") {
      plugin.addMidiEvent({
        type: 1, // MidiEventType.NoteOn
        channel: ev.channel ?? 0,
        note: ev.note,
        velocity: Math.min(1, Math.max(0, ev.velocity ?? 0.8)),
        sampleOffset: ev.offset,
      });
    } else if (ev.type === "noteOff") {
      plugin.addMidiEvent({
        type: 0, // MidiEventType.NoteOff
        channel: ev.channel ?? 0,
        note: ev.note,
        velocity: 0,
        sampleOffset: ev.offset,
      });
    } else if (ev.type === "controller") {
      plugin.addMidiEvent({
        type: 3, // MidiEventType.Controller
        channel: ev.channel ?? 0,
        controllerNumber: ev.controllerNumber,
        controllerValue: Math.min(127, Math.max(0, Math.round(ev.controllerValue * 127))),
        sampleOffset: ev.offset,
      });
    } else if (ev.type === "pitchBend") {
      plugin.addMidiEvent({
        type: 6, // MidiEventType.PitchBend
        channel: ev.channel ?? 0,
        pitchBend: ev.value ?? 0,
        sampleOffset: ev.offset,
      });
    }
  }
}

/**
 * Рендерит VSTi-инструмент: принимает только MIDI-события (без аудио-входа)
 * и возвращает сгенерированное плагином стерео-аудио.
 * events: [{ type:'noteOn'|'noteOff'|..., note, velocity, channel, offset }]
 */
function processInstrument(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));

    const info = plugin.getInfo();
    const length = Math.max(0, Number(request.length) || 0);
    if (length <= 0) throw new Error("Пустой буфер инструмента");
    if (info.numAudioOutputs === 0) {
      throw new Error("VST3-модуль не имеет аудиовыхода — это не инструмент");
    }

    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // flush не обязателен.
    }

    const snapshot = plugin.getPluginInfo();
    const outputBuses =
      Array.isArray(snapshot.audioOutputBuses) && snapshot.audioOutputBuses.length > 0
        ? snapshot.audioOutputBuses.filter((bus) => bus.active !== false)
        : [{ index: 0, channelCount: 2, active: true }];
    if (outputBuses.length === 0) {
      outputBuses.push({ index: 0, channelCount: 2, active: true });
    }
    const mainOutputIndex = Math.max(
      0,
      outputBuses.findIndex((b) => Number(b.index) === 0)
    );
    const busOutputs = outputBuses.map((bus) =>
      Array.from(
        { length: Math.max(1, Number(bus.channelCount) || 2) },
        () => new Float32Array(length)
      )
    );

    // Входы инструмента — тишина (или событийные шины, события кладутся отдельно).
    // Аудио-входа у чистого VSTi нет.
    const audioInCount = Math.max(0, info.numAudioInputs);
    const busInputs =
      audioInCount > 0
        ? [Array.from({ length: Math.min(2, audioInCount) }, () => new Float32Array(length))]
        : [];

    // MIDI-события распределяются по блокам.
    const events = Array.isArray(request.events) ? request.events : [];
    for (let offset = 0; offset < length; offset += BLOCK_SIZE) {
      const count = Math.min(BLOCK_SIZE, length - offset);
      const blockEvents = events.filter((e) => e.offset >= offset && e.offset < offset + count);
      if (blockEvents.length > 0) {
        scheduleMidi(
          plugin,
          blockEvents.map((e) => ({ ...e, offset: e.offset - offset }))
        );
      }

      const inputs = busInputs.map((channels) =>
        channels.map((channel) => channel.subarray(offset, offset + count))
      );
      const outputs = busOutputs.map((channels) =>
        channels.map((channel) => channel.subarray(offset, offset + count))
      );
      plugin.process({ inputs, outputs, numSamples: count });
      plugin.clearEvents();
    }

    const mainOutput = busOutputs[mainOutputIndex] || busOutputs[0] || [];
    const outL = mainOutput[0] || new Float32Array(length);
    const outR = mainOutput[1] || outL;

    let latency = 0;
    try {
      latency = plugin.getLatency() || 0;
    } catch {
      latency = 0;
    }
    if (latency > 0 && latency < length) {
      outL.copyWithin(0, latency);
      outR.copyWithin(0, latency);
      outL.fill(0, length - latency);
      outR.fill(0, length - latency);
    }

    return { ok: true, channels: [outL, outR], latencySamples: latency };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

/**
 * Прогоняет стерео-буфер через VST3-эффект.
 * Возвращает обработанные каналы и компенсирует заявленную плагином задержку.
 */
function processAudio(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));

    const info = plugin.getInfo();
    if (info.numAudioInputs === 0) {
      throw new Error(
        "У этого плагина нет аудиовхода — похоже, это инструмент; используйте инструментальную дорожку"
      );
    }
    if (info.numAudioOutputs === 0) {
      throw new Error("У VST3-плагина нет аудиовыхода");
    }

    const input = Array.isArray(request.channels) ? request.channels : [];
    const left = toFloat32(input[0]);
    const right = toFloat32(input[1]);
    const length = Math.max(left.length, right.length);
    if (length === 0) throw new Error("Пустой аудиобуфер");

    const inL = padChannel(left, length);
    const inR = padChannel(right, length);

    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // См. readParameters: flush не обязателен.
    }

    const snapshot = plugin.getPluginInfo();
    const inputBuses =
      Array.isArray(snapshot.audioInputBuses) && snapshot.audioInputBuses.length > 0
        ? snapshot.audioInputBuses.filter((bus) => bus.active !== false)
        : [{ index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioInputs)), active: true }];
    const outputBuses =
      Array.isArray(snapshot.audioOutputBuses) && snapshot.audioOutputBuses.length > 0
        ? snapshot.audioOutputBuses.filter((bus) => bus.active !== false)
        : [
            {
              index: 0,
              channelCount: Math.max(1, Math.min(2, info.numAudioOutputs)),
              active: true,
            },
          ];
    if (inputBuses.length === 0) {
      inputBuses.push({
        index: 0,
        channelCount: Math.max(1, Math.min(2, info.numAudioInputs)),
        active: true,
      });
    }
    if (outputBuses.length === 0) {
      outputBuses.push({
        index: 0,
        channelCount: Math.max(1, Math.min(2, info.numAudioOutputs)),
        active: true,
      });
    }

    const mainInputIndex = Math.max(
      0,
      inputBuses.findIndex((bus) => Number(bus.index) === 0)
    );
    const mainOutputIndex = Math.max(
      0,
      outputBuses.findIndex((bus) => Number(bus.index) === 0)
    );
    const mainInputBus = inputBuses[mainInputIndex] || inputBuses[0];
    const monoInput = Number(mainInputBus.channelCount) === 1;
    const monoMix = monoInput ? new Float32Array(length) : null;
    if (monoMix) {
      for (let i = 0; i < length; i++) monoMix[i] = (inL[i] + inR[i]) * 0.5;
    }

    // Входы описываются по шинам: главная шина получает L/R, sidechain и
    // остальные вспомогательные шины — тишину.
    const busInputs = inputBuses.map((bus, busIndex) => {
      const channels = Math.max(1, Number(bus.channelCount) || 1);
      const result = [];
      for (let channel = 0; channel < channels; channel++) {
        if (busIndex === mainInputIndex) {
          if (channel === 0 && monoMix) result.push(monoMix);
          else if (channel === 0) result.push(inL);
          else if (channel === 1) result.push(inR);
          else result.push(new Float32Array(length));
        } else {
          result.push(new Float32Array(length));
        }
      }
      return result;
    });

    const busOutputs = outputBuses.map((bus) => {
      const channels = Math.max(1, Number(bus.channelCount) || 1);
      return Array.from({ length: channels }, () => new Float32Array(length));
    });

    for (let offset = 0; offset < length; offset += BLOCK_SIZE) {
      const count = Math.min(BLOCK_SIZE, length - offset);
      const inputs = busInputs.map((channels) =>
        channels.map((channel) => channel.subarray(offset, offset + count))
      );
      const outputs = busOutputs.map((channels) =>
        channels.map((channel) => channel.subarray(offset, offset + count))
      );
      plugin.process({ inputs, outputs, numSamples: count });
    }

    const mainOutput = busOutputs[mainOutputIndex] || busOutputs[0] || [];
    const outL = mainOutput[0] || new Float32Array(length);
    const outR = mainOutput[1] || outL;

    let latency = 0;
    try {
      latency = plugin.getLatency() || 0;
    } catch {
      latency = 0;
    }

    // VST3 не сдвигает буфер сам: задержку компенсирует хост.
    if (latency > 0 && latency < length) {
      outL.copyWithin(0, latency);
      outR.copyWithin(0, latency);
      outL.fill(0, length - latency);
      outR.fill(0, length - latency);
    }

    return {
      ok: true,
      channels: [outL, outR],
      latencySamples: latency,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

// ---------------------------------------------------------------------------
// Realtime-стриминг: постоянная сессия плагина и обработка аудиоблоков
// ---------------------------------------------------------------------------

const streams = new Map();
let nextStreamId = 1;

function safeLatency(plugin) {
  try {
    return plugin.getLatency() || 0;
  } catch {
    return 0;
  }
}

/**
 * Открывает постоянную сессию плагина (realtime-режим) и держит его активным
 * между блоками. Аудио приходит и уходит через processStream().
 * request: { pluginPath, classId, sampleRate, state?, params?, program?,
 *            mode?: 'effect'|'instrument', blockSize? }
 */
function openStream(request) {
  let plugin = null;
  let stored = false;
  try {
    const openRequest = { ...(request || {}), processMode: "realtime" };
    ({ plugin } = createPlugin(openRequest));
    const info = plugin.getInfo();
    if (info.numAudioOutputs === 0) {
      throw new Error("У VST3-плагина нет аудиовыхода");
    }

    const sessionKind =
      request && (request.mode === "effect" || request.mode === "instrument")
        ? request.mode
        : resolveKind(plugin, info);

    if (sessionKind === "effect" && info.numAudioInputs === 0) {
      throw new Error(
        "У этого плагина нет аудиовхода — похоже, это инструмент; используйте инструментальную дорожку"
      );
    }

    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // flush-блок не обязателен.
    }

    const blockSize = Math.max(
      1,
      Math.min(BLOCK_SIZE, Math.round(Number(request && request.blockSize)) || BLOCK_SIZE)
    );
    const snapshot = plugin.getPluginInfo();

    let inputBuses =
      Array.isArray(snapshot.audioInputBuses) && snapshot.audioInputBuses.length > 0
        ? snapshot.audioInputBuses.filter((bus) => bus.active !== false)
        : [];
    let outputBuses =
      Array.isArray(snapshot.audioOutputBuses) && snapshot.audioOutputBuses.length > 0
        ? snapshot.audioOutputBuses.filter((bus) => bus.active !== false)
        : [];

    if (inputBuses.length === 0 && sessionKind === "effect") {
      inputBuses = [
        {
          index: 0,
          channelCount: Math.max(1, Math.min(2, info.numAudioInputs)),
          active: true,
        },
      ];
    }
    if (outputBuses.length === 0) {
      outputBuses = [
        { index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioOutputs)), active: true },
      ];
    }

    const mainInputIndex = Math.max(
      0,
      inputBuses.findIndex((bus) => Number(bus.index) === 0)
    );
    const mainOutputIndex = Math.max(
      0,
      outputBuses.findIndex((bus) => Number(bus.index) === 0)
    );
    const mainInputBus = inputBuses[mainInputIndex];
    const monoInput = mainInputBus ? Number(mainInputBus.channelCount) === 1 : false;

    const busInputs = inputBuses.map((bus) => {
      const channels = Math.max(1, Number(bus.channelCount) || 1);
      return Array.from({ length: channels }, () => new Float32Array(blockSize));
    });
    const busOutputs = outputBuses.map((bus) => {
      const channels = Math.max(1, Number(bus.channelCount) || 1);
      return Array.from({ length: channels }, () => new Float32Array(blockSize));
    });

    const streamId = nextStreamId++;
    const latencySamples = safeLatency(plugin);
    streams.set(streamId, {
      plugin,
      info,
      kind: sessionKind,
      blockSize,
      busInputs,
      busOutputs,
      mainInputIndex,
      mainOutputIndex,
      monoInput,
      latencySamples,
    });
    stored = true;

    return {
      ok: true,
      streamId,
      kind: sessionKind,
      blockSize,
      latencySamples,
      numAudioInputs: info.numAudioInputs,
      numAudioOutputs: info.numAudioOutputs,
      numMidiInputs: info.numMidiInputs,
    };
  } catch (error) {
    if (plugin && !stored) plugin.dispose();
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * Обрабатывает один аудиоблок в открытой сессии.
 * request: { streamId, numSamples, channels?: [L,R], events?: [{type, note, velocity,
 *            channel, sampleOffset}] }
 * Возвращает { ok, channels: [L,R] } длиной numSamples.
 */
function processStream(request) {
  const entry = streams.get(Number(request && request.streamId));
  if (!entry) {
    return { ok: false, error: "VST-поток не открыт (возможно, хост был перезапущен)" };
  }
  try {
    const count = Math.max(
      0,
      Math.min(
        entry.blockSize,
        Math.round(Number(request && request.numSamples)) || entry.blockSize
      )
    );
    if (count <= 0) return { ok: false, error: "Пустой аудиоблок" };

    const channels = Array.isArray(request.channels) ? request.channels : [];
    const inL = channels[0] ? toFloat32(channels[0]) : null;
    const inR = channels[1] ? toFloat32(channels[1]) : inL;

    for (let busIndex = 0; busIndex < entry.busInputs.length; busIndex++) {
      const bus = entry.busInputs[busIndex];
      for (let ch = 0; ch < bus.length; ch++) {
        const buf = bus[ch];
        buf.fill(0, 0, count);
        if (!inL || busIndex !== entry.mainInputIndex) continue;
        if (entry.monoInput) {
          if (ch === 0) {
            for (let i = 0; i < count; i++) {
              const a = inL[i] ?? 0;
              const b = inR ? (inR[i] ?? a) : a;
              buf[i] = (a + b) * 0.5;
            }
          }
        } else if (ch === 0) {
          buf.set(inL.subarray(0, Math.min(inL.length, count)), 0);
        } else if (ch === 1) {
          const src = inR ?? inL;
          buf.set(src.subarray(0, Math.min(src.length, count)), 0);
        }
      }
    }

    const events = Array.isArray(request.events) ? request.events : [];
    if (events.length > 0) {
      scheduleMidi(
        entry.plugin,
        events.map((ev) => ({
          ...ev,
          offset: Math.max(
            0,
            Math.min(count - 1, Math.round(Number(ev.sampleOffset ?? ev.offset) || 0))
          ),
        }))
      );
    }

    for (const bus of entry.busOutputs) {
      for (const ch of bus) ch.fill(0, 0, count);
    }

    const inputs = entry.busInputs.map((bus) => bus.map((channel) => channel.subarray(0, count)));
    const outputs = entry.busOutputs.map((bus) => bus.map((channel) => channel.subarray(0, count)));
    entry.plugin.process({ inputs, outputs, numSamples: count });
    entry.plugin.clearEvents();

    const mainOutput = entry.busOutputs[entry.mainOutputIndex] || entry.busOutputs[0] || [];
    const outL = new Float32Array(count);
    const outR = new Float32Array(count);
    if (mainOutput[0]) outL.set(mainOutput[0].subarray(0, count));
    if (mainOutput[1]) outR.set(mainOutput[1].subarray(0, count));
    else outR.set(outL);

    return { ok: true, channels: [outL, outR] };
  } catch (error) {
    // Плагин мог перейти в faulted-состояние — закрываем сессию.
    streams.delete(Number(request.streamId));
    try {
      entry.plugin.dispose();
    } catch {
      // Ничего.
    }
    return { ok: false, error: errorMessage(error) };
  }
}

/** Меняет параметры/пресет уже открытого потока без перезагрузки плагина. */
function configureStream(request) {
  const entry = streams.get(Number(request && request.streamId));
  if (!entry) return { ok: false, error: "VST-поток не открыт" };
  try {
    const program = request.program;
    if (program && Number.isInteger(program.unitId) && Number.isInteger(program.programIndex)) {
      try {
        entry.plugin.selectProgram(Number(program.unitId), Number(program.programIndex));
      } catch {
        // Плагин без IUnitInfo — игнорируем.
      }
    }
    if (request.params && typeof request.params === "object") {
      const changes = [];
      for (const [rawId, rawValue] of Object.entries(request.params)) {
        const id = Number(rawId);
        const value = Number(rawValue);
        if (!Number.isFinite(id) || !Number.isFinite(value)) continue;
        changes.push({ id, value: Math.min(1, Math.max(0, value)) });
      }
      if (changes.length > 0) entry.plugin.setParameters(changes);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** Закрывает сессию и освобождает плагин. */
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

function readState(request) {
  let plugin = null;
  try {
    ({ plugin } = createPlugin(request));
    plugin.setActive(true);
    plugin.setProcessing(true);
    applySettings(plugin, request);
    try {
      plugin.process({ numSamples: 0 });
    } catch {
      // См. readParameters.
    }
    const state = plugin.saveState();
    return { ok: true, state: state.toString("base64") };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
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
};
