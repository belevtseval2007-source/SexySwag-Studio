// Окно настроек приложения: размер буфера VST-стрима и связанная задержка.
import {
  VST_BUFFER_MAX_BLOCKS,
  VST_BUFFER_MIN_BLOCKS,
  getSettings,
  subscribeSettings,
  updateSettings,
} from "../settings";
import { VST_STREAM_BLOCK_SIZE } from "../audio/vst-stream";

export interface SettingsPanel {
  open(): void;
  close(): void;
}

export function createSettingsPanel(): SettingsPanel {
  const overlay = el("div", "vst-overlay");
  const modal = el("div", "vst-modal settings-modal");

  const head = el("div", "vst-head");
  const title = el("div", "vst-title");
  title.append(el("b", "", "Настройки"), el("span", "", "Параметры приложения"));
  const closeBtn = el("button", "vst-close", "✕");
  closeBtn.title = "Закрыть";
  closeBtn.addEventListener("click", () => close());
  head.append(title, closeBtn);

  const body = el("div", "settings-body");
  const row = el("div", "settings-row");
  const rowHead = el("div", "settings-row-head");
  const label = el("span", "", "Размер буфера VST (латентность)");
  const valueLabel = el("b", "", "");
  rowHead.append(label, valueLabel);

  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = String(VST_BUFFER_MIN_BLOCKS);
  slider.max = String(VST_BUFFER_MAX_BLOCKS);
  slider.step = "1";
  slider.value = String(getSettings().vstBufferBlocks);
  slider.title = "Число блоков упреждающего буфера VST-стрима";

  const hint = el(
    "div",
    "settings-hint",
    "Меньше блоков — ниже задержка, но выше риск пропусков звука; больше — стабильнее. " +
      `Один блок — ${VST_STREAM_BLOCK_SIZE} сэмплов (≈ 11.6 мс при 44.1 кГц).`
  );
  row.append(rowHead, slider, hint);
  body.append(row);

  const footer = el(
    "div",
    "vst-footer",
    "Настройка применяется на лету, в том числе во время воспроизведения: перезапуск потоков не требуется."
  );
  modal.append(head, body, footer);
  overlay.append(modal);
  document.body.append(overlay);

  slider.addEventListener("input", () => {
    valueLabel.textContent = formatBufferLabel(Number(slider.value));
  });
  slider.addEventListener("change", () => {
    updateSettings({ vstBufferBlocks: Number(slider.value) });
    reflect();
  });

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlay.classList.contains("show")) close();
  });

  subscribeSettings(() => reflect());

  function reflect(): void {
    const blocks = getSettings().vstBufferBlocks;
    slider.value = String(blocks);
    valueLabel.textContent = formatBufferLabel(blocks);
  }

  function open(): void {
    reflect();
    overlay.classList.add("show");
  }

  function close(): void {
    overlay.classList.remove("show");
  }

  reflect();
  return { open, close };
}

function formatBufferLabel(blocks: number): string {
  const ms = Math.round((blocks * VST_STREAM_BLOCK_SIZE * 1000) / 44100);
  return `${blocks} ${pluralBlocks(blocks)} · ≈ ${ms} мс при 44.1 кГц`;
}

function pluralBlocks(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "блок";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "блока";
  return "блоков";
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = ""
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}
