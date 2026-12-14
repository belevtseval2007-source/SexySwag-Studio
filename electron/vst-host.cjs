// Хостинг VST3-плагинов в отдельном Node-процессе.
// Плагины — нативный код, поэтому renderer никогда не загружает их напрямую:
// только worker получает путь, метаданные и аудиоблоки через IPC.
const fs = require('node:fs');
const path = require('node:path');
const { Host } = require('nvst3-host');

const BLOCK_SIZE = 512;

function errorMessage(error) {
  if (!error) return 'Неизвестная ошибка VST3';
  const code = error.code ? `[${error.code}] ` : '';
  return `${code}${error.message || String(error)}`;
}

function looksLikeBundle(pluginPath) {
  const stat = fs.statSync(pluginPath);
  if (!stat.isDirectory()) return true; // Linux/редкие Windows-сборки: один файл .vst3
  return fs.existsSync(path.join(pluginPath, 'Contents'));
}

function assertPluginPath(pluginPath) {
  if (typeof pluginPath !== 'string' || !pluginPath.trim()) {
    throw new Error('Не указан путь к VST3-плагину');
  }
  if (!path.isAbsolute(pluginPath)) {
    throw new Error('Путь к VST3-плагину должен быть абсолютным');
  }
  if (!pluginPath.toLowerCase().endsWith('.vst3')) {
    throw new Error('Поддерживаются только VST3-плагины (.vst3)');
  }
  if (!fs.existsSync(pluginPath)) {
    throw new Error(`VST3-плагин не найден: ${pluginPath}`);
  }
  if (!looksLikeBundle(pluginPath)) {
    throw new Error('Папка .vst3 не содержит бандл Contents — это не VST3-плагин');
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
  };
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
  return list
    .filter((info) => info.category === 'Audio Module Class')
    .map(pluginInfo);
}

function createPlugin(request) {
  assertPluginPath(request && request.pluginPath);

  const sampleRate = Number(request.sampleRate) || 44100;
  const host = new Host({
    sampleRate,
    maxBlockSize: BLOCK_SIZE,
    // Запас под стерео + sidechain/многоканальные шины. Плагин использует
    // только те каналы, которые объявлены в его шинах.
    audioInputs: 8,
    audioOutputs: 8,
    sampleSize: 32,
    processMode: 'offline',
  });
  const plugin = host.load(request.pluginPath);
  const info = plugin.getInfo();

  if (request.classId && info.classId && request.classId.toLowerCase() !== info.classId.toLowerCase()) {
    plugin.dispose();
    throw new Error(
      `Модуль содержит другой класс VST3 (${info.name}, ${info.classId}). ` +
      'Выберите плагин из списка заново.',
    );
  }

  return { plugin, info };
}

function applySettings(plugin, request) {
  if (request.state) {
    const state = Buffer.from(String(request.state), 'base64');
    if (state.length > 0) plugin.loadState(state);
  }

  if (request.params && typeof request.params === 'object') {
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
      let displayValue = '';
      try {
        value = plugin.getParameter(info.id);
        displayValue = plugin.formatParameter(info.id, value);
      } catch {
        // Некоторые плагины не умеют форматировать отдельные параметры.
      }
      parameters.push({
        id: info.id,
        title: info.title || info.shortTitle || `Параметр ${index + 1}`,
        shortTitle: info.shortTitle || '',
        units: info.units || '',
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
      throw new Error('Это VST3-инструмент без аудиовхода; вставка поддерживает только эффекты');
    }
    if (info.numAudioOutputs === 0) {
      throw new Error('У VST3-плагина нет аудиовыхода');
    }

    const input = Array.isArray(request.channels) ? request.channels : [];
    const left = toFloat32(input[0]);
    const right = toFloat32(input[1]);
    const length = Math.max(left.length, right.length);
    if (length === 0) throw new Error('Пустой аудиобуфер');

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
    const inputBuses = Array.isArray(snapshot.audioInputBuses) && snapshot.audioInputBuses.length > 0
      ? snapshot.audioInputBuses.filter((bus) => bus.active !== false)
      : [{ index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioInputs)), active: true }];
    const outputBuses = Array.isArray(snapshot.audioOutputBuses) && snapshot.audioOutputBuses.length > 0
      ? snapshot.audioOutputBuses.filter((bus) => bus.active !== false)
      : [{ index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioOutputs)), active: true }];
    if (inputBuses.length === 0) {
      inputBuses.push({ index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioInputs)), active: true });
    }
    if (outputBuses.length === 0) {
      outputBuses.push({ index: 0, channelCount: Math.max(1, Math.min(2, info.numAudioOutputs)), active: true });
    }

    const mainInputIndex = Math.max(0, inputBuses.findIndex((bus) => Number(bus.index) === 0));
    const mainOutputIndex = Math.max(0, outputBuses.findIndex((bus) => Number(bus.index) === 0));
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
        channels.map((channel) => channel.subarray(offset, offset + count)),
      );
      const outputs = busOutputs.map((channels) =>
        channels.map((channel) => channel.subarray(offset, offset + count)),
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
    return { ok: true, state: state.toString('base64') };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (plugin) plugin.dispose();
  }
}

module.exports = {
  inspectPlugin,
  readParameters,
  readState,
  processAudio,
};
