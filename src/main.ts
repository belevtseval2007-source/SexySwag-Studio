// Точка входа renderer-процесса: собирает интерфейс, вешает горячие клавиши и файловые операции.
import './styles.css';
import { AudioEngine } from './audio/engine';
import { renderProjectToWav } from './audio/wav';
import { bridge, type MenuCommand } from './bridge';
import { emptyProject, store } from './state';
import { sanitizeProject } from './types';
import { createArranger } from './ui/arranger';
import { createInspector } from './ui/inspector';
import { createMixer } from './ui/mixer';
import { createPianoRoll } from './ui/pianoroll';
import { createTopbar } from './ui/topbar';
import Split from 'split.js';

const engine = new AudioEngine(() => store.project);

const toast = document.createElement('div');
toast.className = 'toast';

const busy = document.createElement('div');
busy.className = 'busy';
busy.textContent = 'Рендер аудио…';

const topbar = createTopbar(engine, {
  onNew: () => newProject(),
  onOpen: () => void openProject(),
  onSave: () => void saveProject(false),
  onExport: () => void exportWav(),
});

const arranger = createArranger(engine);
const pianoRoll = createPianoRoll(engine);
const inspector = createInspector(engine);
const mixer = createMixer(engine);

const app = document.getElementById('app');
if (!app) throw new Error('Не найден корень интерфейса #app');
pianoRoll.mount(inspector.element);

// --- Управление окнами ---
let splitInstance: Split.Instance | null = null;
const panelVisibility = { arranger: true, pianoroll: true, mixer: true };

// 1. Создаем контейнер для ресайза
const workspace = document.createElement('div');
workspace.id = 'workspace';

// 2. Даем панелям ID и собираем DOM
arranger.element.id = 'panel-arranger';
pianoRoll.element.id = 'panel-pianoroll';
mixer.element.id = 'panel-mixer';

workspace.append(arranger.element, pianoRoll.element, mixer.element);
app.append(topbar.element, workspace);

// 3. Добавляем раздел "Окна" в Topbar
const viewControls = document.createElement('div');
viewControls.className = 'field';
viewControls.style.marginLeft = '12px';
viewControls.innerHTML = '<span>Окна:</span>';

const btnPR = document.createElement('button');
btnPR.textContent = 'Piano Roll';
btnPR.title = 'Показать/Скрыть Piano Roll (Ctrl+2)';
btnPR.addEventListener('click', () => togglePanel('pianoroll'));

const btnMixer = document.createElement('button');
btnMixer.textContent = 'Микшер';
btnMixer.title = 'Показать/Скрыть Микшер (Ctrl+3)';
btnMixer.addEventListener('click', () => togglePanel('mixer'));

viewControls.append(btnPR, btnMixer);
topbar.element.appendChild(viewControls);

// 4. Функция обновления сплиттера (вызывается при открытии/закрытии окон)
function updateLayout() {
  if (splitInstance) {
    splitInstance.destroy();
    splitInstance = null;
  }

  const active = [];
  if (panelVisibility.arranger) active.push('#panel-arranger');
  if (panelVisibility.pianoroll) active.push('#panel-pianoroll');
  if (panelVisibility.mixer) active.push('#panel-mixer');

  (document.getElementById('panel-arranger') as HTMLElement).style.display = panelVisibility.arranger ? 'flex' : 'none';
  (document.getElementById('panel-pianoroll') as HTMLElement).style.display = panelVisibility.pianoroll ? 'flex' : 'none';
  (document.getElementById('panel-mixer') as HTMLElement).style.display = panelVisibility.mixer ? 'flex' : 'none';

  if (active.length > 1) {
    // Если открыто больше одного окна — включаем сплиттер
    splitInstance = Split(active, {
      direction: 'vertical',
      sizes: active.map((_, i) => i === 0 ? 50 : 50 / (active.length - 1)), // Arranger занимает 50%, остальные делят остаток
      minSize: active.map(s => s === '#panel-arranger' ? 200 : 0), // Arranger минимум 200px, остальные можно тянуть в 0
      gutterSize: 8,
      cursor: 'row-resize',
      onDrag: () => window.dispatchEvent(new Event('resize'))
    });
  } else if (active.length === 1) {
    // Если осталось одно окно (Arranger) — оно на весь экран
    const el = document.querySelector(active[0]) as HTMLElement;
    el.style.height = '100%';
    el.style.flex = '1';
  }
}

function togglePanel(id: 'pianoroll' | 'mixer' | 'arranger') {
  if (id === 'arranger') return; // Главное окно нельзя закрыть
  panelVisibility[id] = !panelVisibility[id];
  updateLayout();
}

// 5. Добавляем кнопки "Свернуть" и "Закрыть" в заголовки панелей
function addWindowControls(element: HTMLElement, id: 'pianoroll' | 'mixer', canClose: boolean) {
  const head = element.querySelector('.panel-head');
  if (!head) return;
  
  const controls = document.createElement('div');
  controls.className = 'window-controls';

  const minBtn = document.createElement('button');
  minBtn.className = 'mini';
  minBtn.innerHTML = '−';
  minBtn.title = 'Свернуть';
  minBtn.onclick = () => {
    if (!splitInstance) return;
    const active = [];
    if (panelVisibility.arranger) active.push('#panel-arranger');
    if (panelVisibility.pianoroll) active.push('#panel-pianoroll');
    if (panelVisibility.mixer) active.push('#panel-mixer');
    const idx = active.indexOf(`#panel-${id}`);
    if (idx !== -1) splitInstance.collapse(idx);
  };
  controls.appendChild(minBtn);

  if (canClose) {
    const closeBtn = document.createElement('button');
    closeBtn.className = 'mini';
    closeBtn.innerHTML = '✕';
    closeBtn.title = 'Закрыть';
    closeBtn.onclick = () => togglePanel(id);
    controls.appendChild(closeBtn);
  }
  head.appendChild(controls);
}

addWindowControls(pianoRoll.element, 'pianoroll', true);
addWindowControls(mixer.element, 'mixer', true);

// 6. Горячие клавиши
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey) {
    if (e.code === 'Digit2') { e.preventDefault(); togglePanel('pianoroll'); }
    if (e.code === 'Digit3') { e.preventDefault(); togglePanel('mixer'); }
  }
});

// Инициализация интерфейса
updateLayout();

document.body.append(toast, busy);

document.body.append(toast, busy);

// Любая правка проекта перерисовывает панели.
store.subscribe(() => {
  render();
  topbar.syncFromStore();
});

function render(): void {
  arranger.render();
  pianoRoll.render();
  inspector.render();
  mixer.render();
}

window.addEventListener('resize', () => {
   // логика перерисовки (например, this.render() или обновление canvas.width)
});

render();

// Подсветка текущего шага во всех панелях.
engine.onStep = (step) => {
  arranger.setStep(step);
  pianoRoll.setStep(step);
  topbar.setPosition(step < 0 ? -1 : Math.floor(step / 4), engine.playing);
};

// --- Файловые операции ---

function newProject(): void {
  if (!window.confirm('Начать новый проект? Текущий будет потерян, если он не сохранён.')) return;
  engine.stop();
  store.replaceProject(emptyProject());
  notify('Создан новый проект');
}

async function openProject(): Promise<void> {
  const api = bridge();
  if (!api) {
    pickFile((text) => applyProjectJson(text, ''));
    return;
  }
  const result = await api.openProject();
  if (result.canceled) return;
  if (result.error) {
    notify(`Не удалось открыть файл: ${result.error}`);
    return;
  }
  applyProjectJson(result.data ?? '', result.filePath ?? '');
}

function applyProjectJson(raw: string, source: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    notify(`Файл повреждён: ${String(error)}`);
    return;
  }
  const project = sanitizeProject(parsed);
  if (!project) {
    notify('В файле нет корректного проекта');
    return;
  }
  engine.stop();
  store.replaceProject(project);
  engine.setMasterVolume(project.master);
  notify(source ? `Загружен проект из ${source}` : 'Проект загружен');
}

async function saveProject(forceDialog: boolean): Promise<void> {
  const json = store.toJSON();
  const fileName = `${slug(store.project.name)}.swagjson`;
  const api = bridge();

  if (!api) {
    downloadBlob(new Blob([json], { type: 'application/json' }), fileName);
    notify('Файл сохранён через загрузку браузера');
    return;
  }
  const result = await api.saveProject(json, forceDialog ? `${slug(store.project.name)}-copy.swagjson` : fileName);
  if (result.saved) notify(`Сохранено: ${result.filePath ?? fileName}`);
}

async function exportWav(): Promise<void> {
  busy.classList.add('show');
  // Даём браузеру отрисовать индикатор перед блокирующим рендером.
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  try {
    const bytes = await renderProjectToWav(store.project, 4);
    const fileName = `${slug(store.project.name)}.wav`;
    const api = bridge();
    if (!api) {
      downloadBlob(new Blob([bytes], { type: 'audio/wav' }), fileName);
      notify('WAV сохранён через загрузку браузера');
      return;
    }
    const result = await api.exportWav(bytes, fileName);
    if (result.saved) notify(`Экспортировано: ${result.filePath ?? fileName}`);
  } catch (error) {
    notify(`Ошибка экспорта: ${String(error)}`);
  } finally {
    busy.classList.remove('show');
  }
}

// --- Запасной путь для запуска в обычном браузере (без Electron) ---

function pickFile(onText: (text: string) => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.swagjson,.json,application/json';
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) readTextFile(file, onText);
  });
  input.click();
}

function readTextFile(file: File, onText: (text: string) => void): void {
  const reader = new FileReader();
  reader.onload = () => onText(String(reader.result ?? ''));
  reader.onerror = () => notify('Не удалось прочитать файл');
  reader.readAsText(file);
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// --- Мелочи интерфейса ---

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function notify(message: string): void {
  toast.textContent = message;
  toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
}

function slug(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '_');
  return cleaned || 'untitled';
}

document.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement | null;
  const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA');
  if (typing) return;

  const meta = event.ctrlKey || event.metaKey;
  if (event.code === 'Space') {
    event.preventDefault();
    engine.toggle();
    topbar.setPosition(-1, false);
    return;
  }
  if (!meta) return;

  switch (event.code) {
    case 'KeyS':
      event.preventDefault();
      void saveProject(event.shiftKey);
      break;
    case 'KeyO':
      event.preventDefault();
      void openProject();
      break;
    case 'KeyN':
      event.preventDefault();
      newProject();
      break;
    case 'KeyE':
      event.preventDefault();
      void exportWav();
      break;
    default:
      break;
  }
});

// Самопроверка для смоук-теста: доступна только при запуске с ?selftest=1.
// Рендерит один повтор проекта в памяти и возвращает заголовок WAV — так проверяется
// весь путь экспорта без записи файла на диск.
if (new URLSearchParams(window.location.search).has('selftest')) {
  window.__selftest = async () => {
    const bytes = await renderProjectToWav(store.project, 1);
    const view = new DataView(bytes.buffer);
    const json = store.toJSON();
    // Сериализую → распарсю через санитайзер → сравню метрики.
    const parsed = sanitizeProject(JSON.parse(json));
    const tracks = parsed ? parsed.tracks.length : 0;
    const notes = parsed ? parsed.tracks.reduce((s, t) => s + (t.kind === 'instrument' ? t.notes.length : 0), 0) : 0;
    const steps = parsed ? parsed.tracks.reduce((s, t) => s + (t.kind === 'drum' ? t.steps.filter(Boolean).length : 0), 0) : 0;
    return {
      header: String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0),
      size: bytes.length,
      sampleRate: view.getUint32(24, true),
      seconds: (bytes.length - 44) / (view.getUint32(28, true) || 1),
      roundTrip: { ok: parsed ? tracks === store.project.tracks.length : false, tracks, notes, steps },
    };
  };
}

// Команды из системного меню Electron.
bridge()?.onMenu((command: MenuCommand) => {
  switch (command) {
    case 'new':
      newProject();
      break;
    case 'open':
      void openProject();
      break;
    case 'save':
      void saveProject(false);
      break;
    case 'saveAs':
      void saveProject(true);
      break;
    case 'export':
      void exportWav();
      break;
    case 'togglePlay':
      engine.toggle();
      break;
    default:
      break;
  }
});
