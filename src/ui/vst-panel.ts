// Окно VST3: скан плагинов, назначение на выбранную дорожку, параметры и пресеты.
import { store } from "../state";
import { bridge } from "../bridge";
import {
  captureVstState,
  chooseVstDirectory,
  describeVstPlugin,
  loadVstParameters,
  loadVstPrograms,
  scanVstPlugins,
} from "../audio/vst";
import type { GroupBus, VstParameterInfo, VstPluginInfo, VstScanError, VstSlot } from "../types";
import type { VstProgram } from "../audio/vst";

export type VstPanelTarget = "track" | "master" | { groupId: string };

export interface VstPanel {
  open(target?: VstPanelTarget): void;
  close(): void;
}

const MAX_VISIBLE_PARAMS = 200;

export function createVstPanel(): VstPanel {
  const overlay = el("div", "vst-overlay");
  const modal = el("div", "vst-modal");

  const head = el("div", "vst-head");
  const title = el("div", "vst-title");
  const titleMain = el("b", "", "VST3-плагины");
  const titleSub = el(
    "span",
    "",
    "Эффекты и инструменты (VST3) на дорожках · realtime-обработка и экспорт WAV"
  );
  title.append(titleMain, titleSub);

  const closeBtn = el("button", "vst-close", "✕");
  closeBtn.title = "Закрыть";
  closeBtn.addEventListener("click", () => close());
  head.append(title, closeBtn);

  const target = el("div", "vst-target");
  const targetLabel = el("span", "");
  const targetButtons = el("span", "vst-target-buttons");
  const targetTrackBtn = el("button", "mini", "Дорожка");
  const targetMasterBtn = el("button", "mini", "Мастер-шина");
  targetButtons.append(targetTrackBtn, targetMasterBtn);
  target.append(targetLabel, targetButtons);
  const toolbar = el("div", "vst-toolbar");
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Поиск по названию, вендору или пути…";
  searchInput.className = "vst-search";
  const scanBtn = el("button", "mini", "Сканировать");
  const folderBtn = el("button", "mini", "Указать папку…");
  const status = el("div", "vst-status");
  toolbar.append(searchInput, scanBtn, folderBtn, status);

  const body = el("div", "vst-body");
  const listPane = el("div", "vst-list-pane");
  const list = el("div", "vst-list");
  const listHint = el("div", "vst-list-hint", "Сканирую стандартные папки VST3…");
  listPane.append(list, listHint);

  const details = el("div", "vst-details");
  body.append(listPane, details);

  const footer = el("div", "vst-footer");
  footer.textContent =
    "VST3 — нативный код. Устанавливайте только доверенные плагины. " +
    "Эффекты обрабатывают сигнал дорожки, VSTi-инструменты озвучиваются из MIDI. " +
    "При воспроизведении плагин обрабатывает звук в реальном времени; параметры и пресеты применяются на лету.";
  modal.append(head, target, toolbar, body, footer);
  overlay.append(modal);
  document.body.append(overlay);

  let plugins: VstPluginInfo[] = [];
  let scanErrors: VstScanError[] = [];
  let scanning = false;
  let scanned = false;
  let extraDirs: string[] = [];
  let programs: VstProgram[] = [];
  let programsError = "";
  let selected: VstPluginInfo | null = null;
  let parameters: VstParameterInfo[] = [];
  let parametersFor = "";
  let parametersLoading = false;
  let parametersError = "";
  let stateStatus = "";
  let filter = "";
  let panelTarget: VstPanelTarget = "track";

  searchInput.addEventListener("input", () => {
    filter = searchInput.value.trim().toLowerCase();
    renderList();
  });

  scanBtn.addEventListener("click", () => void scan());
  folderBtn.addEventListener("click", () => void chooseFolder());

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlay.classList.contains("show")) close();
  });

  targetTrackBtn.addEventListener("click", () => switchTarget("track"));
  targetMasterBtn.addEventListener("click", () => switchTarget("master"));

  function targetGroup(): GroupBus | null {
    if (typeof panelTarget !== "object") return null;
    return store.groupById(panelTarget.groupId) ?? null;
  }

  function targetSlot(): VstSlot | null {
    if (panelTarget === "master") return store.project.masterVst ?? null;
    if (typeof panelTarget === "object") {
      return store.groupById(panelTarget.groupId)?.vst ?? null;
    }
    return store.selectedTrack?.vst ?? null;
  }

  function setSlotParam(paramId: string, value: number): void {
    if (panelTarget === "master") {
      store.setMasterVstParam(paramId, value);
    } else if (typeof panelTarget === "object") {
      store.setGroupVstParam(panelTarget.groupId, paramId, value);
    } else {
      const track = store.selectedTrack;
      if (track) store.setTrackVstParam(track.id, paramId, value);
    }
  }

  function setSlotProgram(program: VstSlot["program"]): void {
    if (panelTarget === "master") {
      store.setMasterVstProgram(program);
    } else if (typeof panelTarget === "object") {
      store.setGroupVstProgram(panelTarget.groupId, program);
    } else {
      const track = store.selectedTrack;
      if (track) store.setTrackVstProgram(track.id, program);
    }
  }

  function setSlotState(state: string): void {
    if (panelTarget === "master") {
      store.setMasterVstState(state);
    } else if (typeof panelTarget === "object") {
      store.setGroupVstState(panelTarget.groupId, state);
    } else {
      const track = store.selectedTrack;
      if (track) store.setTrackVstState(track.id, state);
    }
  }

  function resetSlotState(): void {
    parameters = [];
    parametersFor = "";
    parametersError = "";
    stateStatus = "";
    programs = [];
    programsError = "";
  }

  function updateTargetHeader(): void {
    targetTrackBtn.classList.toggle("active", panelTarget === "track");
    targetMasterBtn.classList.toggle("active", panelTarget === "master");
    if (panelTarget === "master") {
      targetLabel.textContent = "Цель: мастер-шина (итоговый микс перед лимитером)";
    } else if (typeof panelTarget === "object") {
      const group = targetGroup();
      targetLabel.textContent = group
        ? `Цель: группа «${group.name}» (шина перед мастером)`
        : "Группа не найдена — создайте её в микшере.";
    } else {
      const track = store.selectedTrack;
      targetLabel.textContent = track
        ? `Целевая дорожка: ${track.name}`
        : "Дорожка не выбрана — выберите дорожку в арранжировке.";
    }
  }

  function reloadForTarget(): void {
    updateTargetHeader();
    const slot = targetSlot();
    selected = slot ? pluginFromSlot(slot) : null;
    resetSlotState();
    renderList();
    renderDetails();
    renderStatus();
  }

  function switchTarget(next: VstPanelTarget): void {
    if (panelTarget === next) return;
    panelTarget = next;
    reloadForTarget();
    const slot = targetSlot();
    if (slot && bridge()?.vst) {
      void ensureParameters(slot);
      void ensurePrograms(slot);
    }
  }

  function open(mode: VstPanelTarget = "track"): void {
    overlay.classList.add("show");
    panelTarget = mode;
    reloadForTarget();

    if (!bridge()?.vst) {
      status.textContent = "VST3-хостинг доступен только в Electron.";
      return;
    }
    if (!scanned && !scanning) void scan();
    else {
      const slot = targetSlot();
      if (slot) {
        void ensureParameters(slot);
        void ensurePrograms(slot);
      }
    }
  }

  function close(): void {
    overlay.classList.remove("show");
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    renderStatus();
    const result = await scanVstPlugins(extraDirs);
    scanning = false;
    scanned = true;
    plugins = result.plugins;
    scanErrors = result.errors;
    if (result.error) scanErrors = [...scanErrors, { message: result.error }];

    if (selected) {
      const match = plugins.find((plugin) => samePlugin(plugin, selected as VstPluginInfo));
      if (match) selected = match;
    }

    renderStatus();
    renderList();
    renderDetails();
    const slot = targetSlot();
    if (slot) {
      void ensureParameters(slot);
      void ensurePrograms(slot);
    }
  }

  async function chooseFolder(): Promise<void> {
    const dir = await chooseVstDirectory();
    if (!dir) return;
    if (!extraDirs.includes(dir)) extraDirs = [...extraDirs, dir];
    await scan();
  }

  function renderStatus(): void {
    if (scanning) {
      status.textContent = "Сканирую…";
      return;
    }
    if (!scanned) {
      status.textContent = "";
      return;
    }
    const errorText = scanErrors.length > 0 ? ` · ошибок: ${scanErrors.length}` : "";
    status.textContent = `Найдено плагинов: ${plugins.length}${errorText}${extraDirs.length ? ` · папок: ${extraDirs.length}` : ""}`;
    status.title = scanErrors
      .map((error) => `${error.path ? `${error.path}: ` : ""}${error.message}`)
      .join("\n");
  }

  function renderList(): void {
    list.replaceChildren();
    const visible = plugins.filter((plugin) => matchesFilter(plugin, filter));

    if (!scanned && !scanning) {
      listHint.textContent = "Нажмите «Сканировать», чтобы найти установленные VST3.";
      listHint.style.display = "block";
      return;
    }

    if (scanning) {
      listHint.textContent = "Сканирую стандартные папки VST3…";
      listHint.style.display = "block";
      return;
    }

    if (visible.length === 0) {
      listHint.textContent =
        plugins.length === 0
          ? "VST3-плагины не найдены. Укажите папку вручную."
          : "Ничего не найдено по запросу.";
      listHint.style.display = "block";
      return;
    }

    listHint.style.display = "none";
    for (const plugin of visible) {
      const item = el("button", "vst-item");
      if (selected && samePlugin(plugin, selected)) item.classList.add("selected");
      if (isCurrent(plugin)) item.classList.add("current");

      const name = el("b", "", plugin.name);
      const vendor = el("span", "", plugin.vendor || "без вендора");
      const meta = el(
        "small",
        "",
        [plugin.subCategories || plugin.category, plugin.path].filter(Boolean).join(" · ")
      );
      item.append(name, vendor, meta);
      const kind = plugin.hintedKind ?? "unknown";
      if (kind === "instrument") {
        item.append(el("small", "vst-kind", "Инструмент"));
      } else if (kind === "unknown") {
        item.append(el("small", "vst-kind", "Тип определится при назначении"));
      }
      item.title = plugin.path;
      item.addEventListener("click", () => {
        selected = plugin;
        renderList();
        renderDetails();
      });
      list.append(item);
    }
  }

  function renderDetails(): void {
    details.replaceChildren();
    const isMaster = panelTarget === "master";
    const isGroup = typeof panelTarget === "object";
    const isBus = isMaster || isGroup;
    const group = isGroup ? targetGroup() : null;
    const track = store.selectedTrack;
    const current = isMaster
      ? (store.project.masterVst ?? null)
      : group
        ? (group.vst ?? null)
        : (track?.vst ?? null);

    if (isGroup && !group) {
      details.append(el("p", "vst-empty", "Группа не найдена — создайте её в микшере."));
      return;
    }

    if (!isBus && !track) {
      details.append(el("p", "vst-empty", "Выберите дорожку в арранжировке, затем откройте VST3."));
      return;
    }

    if (!selected && !current) {
      details.append(
        el(
          "p",
          "vst-empty",
          isMaster
            ? "Выберите плагин слева, чтобы назначить его на мастер-шину."
            : isGroup
              ? "Выберите плагин слева, чтобы назначить его на группу."
              : "Выберите плагин слева, чтобы назначить его на дорожку."
        )
      );
      return;
    }

    if (selected) {
      const info = el("div", "vst-info");
      info.append(
        el("h3", "", selected.name),
        el("div", "vst-info-line", selected.vendor || "Без вендора"),
        el("div", "vst-info-line", selected.subCategories || selected.category || "VST3"),
        el("code", "vst-path", selected.path)
      );
      details.append(info);

      const isCurrent = current && samePlugin(selected, pluginFromSlot(current));
      const actions = el("div", "vst-actions");

      if (!isCurrent) {
        if (isBus) {
          if (selected.hintedKind === "instrument") {
            const where = isMaster ? "мастер-шину" : "группу";
            actions.append(
              el(
                "span",
                "vst-error",
                `VST3-инструменты нельзя вставить на ${where} — только эффекты.`
              )
            );
          } else {
            const assign = el(
              "button",
              "primary",
              isMaster
                ? current
                  ? "Заменить на мастер-шине"
                  : "Назначить на мастер-шину"
                : current
                  ? "Заменить в группе"
                  : "Назначить на группу"
            );
            assign.title = isMaster
              ? "Эффект обработает итоговый микс перед лимитером"
              : "Эффект обработает сумму дорожек группы";
            assign.addEventListener("click", () =>
              assignPlugin(selected as VstPluginInfo, "effect")
            );
            actions.append(assign);
          }
        } else if (track) {
          const assignEffect = el(
            "button",
            "primary",
            current ? "Заменить как эффект" : "Назначить как эффект"
          );
          assignEffect.title = "Вставка в разрыв сигнала дорожки (аудио→плагин)";
          assignEffect.addEventListener("click", () =>
            assignPlugin(selected as VstPluginInfo, "effect")
          );
          actions.append(assignEffect);

          // Инструменты логично ставить на дорожки с нотами (не ударные).
          if (track.kind !== "drum" && track.kind !== "beat" && track.kind !== "audio") {
            const assignInst = el(
              "button",
              "",
              current ? "Заменить как инструмент" : "Назначить как инструмент"
            );
            assignInst.title = "Дорожка озвучивается плагином из MIDI-нот VSTi";
            assignInst.addEventListener("click", () =>
              assignPlugin(selected as VstPluginInfo, "instrument")
            );
            actions.append(assignInst);
          }
        }
      } else {
        const kindLabel = current?.kind === "instrument" ? "инструмент" : "эффект";
        const where = isMaster ? "мастер-шину" : isGroup ? "группу" : "эту дорожку";
        actions.append(el("span", "vst-ok", `Плагин уже назначен на ${where} (${kindLabel}).`));
      }

      if (current) {
        const remove = el(
          "button",
          "mini danger",
          isMaster ? "Убрать с мастер-шины" : isGroup ? "Убрать с группы" : "Убрать с дорожки"
        );
        remove.addEventListener("click", () => {
          if (isMaster) {
            store.setMasterVst(null);
          } else if (group) {
            store.setGroupVst(group.id, null);
          } else if (track) {
            store.setTrackVst(track.id, null);
          }
          resetSlotState();
          renderList();
          renderDetails();
        });
        actions.append(remove);
      }

      details.append(actions);
    }

    if (current) {
      renderCurrentSlot(current);
    }
  }

  function renderCurrentSlot(slot: VstSlot): void {
    const section = el("section", "vst-params-section");
    const header = el("div", "vst-params-head");
    header.append(el("h3", "", `Параметры: ${slot.name}`));

    const buttons = el("div", "vst-params-actions");
    const reload = el("button", "mini", "Обновить");
    reload.addEventListener("click", () => {
      parametersFor = "";
      void ensureParameters(slot);
    });
    const capture = el("button", "mini", "Снять состояние");
    capture.title = "Сохранить текущие настройки плагина в проект (.swagzip)";
    capture.addEventListener("click", async () => {
      stateStatus = "Снимаю состояние…";
      renderDetails();
      const result = await captureVstState(slot);
      if (result.ok && result.state) {
        setSlotState(result.state);
        stateStatus = "Состояние плагина сохранено в проект";
      } else {
        stateStatus = `Не удалось снять состояние: ${result.error || "пустой ответ плагина"}`;
      }
      renderDetails();
    });
    buttons.append(reload, capture);
    header.append(buttons);
    section.append(header);

    if (stateStatus) {
      const statusClass = stateStatus.startsWith("Не удалось")
        ? "vst-error"
        : stateStatus.startsWith("Состояние")
          ? "vst-ok"
          : "vst-empty";
      section.append(el("p", statusClass, stateStatus));
    }

    // Пресеты/программы плагина (IUnitInfo). Доступны для эффектов и инструментов.
    section.append(renderProgramSection(slot));

    const key = slotKey(slot);
    if (parametersLoading && parametersFor === key) {
      section.append(el("p", "vst-empty", "Загружаю параметры…"));
    } else if (parametersError && parametersFor === key) {
      section.append(el("p", "vst-error", parametersError));
    } else if (parametersFor !== key) {
      const load = el("button", "mini", "Загрузить параметры");
      load.addEventListener("click", () => void ensureParameters(slot));
      section.append(load);
    } else if (parameters.length === 0) {
      section.append(el("p", "vst-empty", "Плагин не сообщает параметров."));
    } else {
      const values = slot.params;
      const shown = parameters.slice(0, MAX_VISIBLE_PARAMS);
      for (const parameter of shown) {
        section.append(parameterRow(parameter, values[String(parameter.id)]));
      }
      if (parameters.length > shown.length) {
        section.append(
          el(
            "p",
            "vst-empty",
            `Показаны первые ${shown.length} из ${parameters.length} параметров.`
          )
        );
      }
    }

    details.append(section);
  }

  function parameterRow(parameter: VstParameterInfo, stored?: number): HTMLElement {
    const row = el("label", "vst-param");
    const top = el("div", "vst-param-top");
    const label = el("span", "", parameter.title);
    const value = el(
      "b",
      "",
      parameter.displayValue || formatNormalized(stored ?? parameter.value)
    );
    top.append(label, value);

    const input = document.createElement("input");
    input.type = "range";
    input.min = "0";
    input.max = "1";
    input.step = parameter.stepCount > 1 ? String(1 / (parameter.stepCount - 1)) : "0.001";
    input.value = String(stored ?? parameter.value);

    input.addEventListener("input", () => {
      value.textContent = formatNormalized(Number(input.value));
    });
    input.addEventListener("change", () => {
      setSlotParam(String(parameter.id), Number(input.value));
    });

    row.append(top, input);
    return row;
  }

  async function assignPlugin(
    plugin: VstPluginInfo,
    requestedKind?: "effect" | "instrument"
  ): Promise<void> {
    const target = panelTarget;
    const trackId = store.selectedTrack?.id;
    // Если клиент выбрал «инструмент», доверяем выбору пользователя.
    const hinted = plugin.hintedKind === "unknown" ? undefined : plugin.hintedKind;
    const slot: VstSlot = {
      path: plugin.path,
      classId: plugin.classId,
      name: plugin.name,
      vendor: plugin.vendor,
      category: plugin.category,
      subCategories: plugin.subCategories,
      enabled: true,
      kind: requestedKind ?? hinted,
      program: null,
      params: {},
      state: "",
    };
    // Для гибридных/неоднозначных плагинов уточняем реальный тип по шинам.
    if (!slot.kind) {
      try {
        const info = await describeVstPlugin(slot);
        if (info.ok && info.kind) slot.kind = info.kind;
      } catch {
        // Оставляем как есть.
      }
    }
    if (panelTarget !== target) return;
    if (target === "master") {
      // Мастер-слот работает только как эффект.
      slot.kind = "effect";
      store.setMasterVst(slot);
    } else if (typeof target === "object") {
      // Слот группы тоже работает только как эффект.
      slot.kind = "effect";
      store.setGroupVst(target.groupId, slot);
    } else if (trackId) {
      store.setTrackVst(trackId, slot);
    } else {
      return;
    }
    resetSlotState();
    selected = plugin;
    renderList();
    renderDetails();
    void ensureParameters(slot);
    void ensurePrograms(slot);
  }

  async function ensureParameters(slot: VstSlot): Promise<void> {
    const key = slotKey(slot);
    if (parametersLoading && parametersFor === key) return;
    if (parametersFor === key && parameters.length > 0) return;

    parametersLoading = true;
    parametersFor = key;
    parametersError = "";
    renderDetails();

    const result = await loadVstParameters(slot);
    parametersLoading = false;
    parameters = result.parameters;
    parametersError = result.ok ? "" : result.error || "Не удалось загрузить параметры";
    renderDetails();
  }

  async function ensurePrograms(slot: VstSlot): Promise<void> {
    const result = await loadVstPrograms(slot);
    programs = result.ok && result.programs ? result.programs : [];
    programsError = result.ok ? "" : result.error || "Пресеты недоступны";
    renderDetails();
  }

  /** Секция выбора пресета/программы плагина. */
  function renderProgramSection(slot: VstSlot): HTMLElement {
    const wrap = el("div", "vst-programs");

    const row = el("div", "vst-param-top");
    const label = el("span", "", "Пресет");
    const refresh = el("button", "mini", "Обновить пресеты");
    row.append(label, refresh);
    refresh.addEventListener("click", () => void ensurePrograms(slot));

    wrap.append(row);

    if (programsError) {
      wrap.append(el("p", "vst-error", programsError));
      return wrap;
    }

    if (programs.length === 0) {
      wrap.append(el("p", "vst-empty", "Плагин не сообщает пресетов/программ."));
      return wrap;
    }

    const select = document.createElement("select");
    const noneOpt = document.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = "— без пресета —";
    select.append(noneOpt);

    const current = slot.program;
    for (const program of programs) {
      const opt = document.createElement("option");
      opt.value = String(program.programIndex);
      opt.dataset.unitId = String(program.unitId);
      opt.textContent = program.name;
      if (
        current &&
        current.programIndex === program.programIndex &&
        current.unitId === program.unitId
      ) {
        opt.selected = true;
      }
      select.append(opt);
    }

    select.addEventListener("change", () => {
      const value = select.value;
      if (!value) {
        setSlotProgram(null);
        return;
      }
      const unitId = Number(select.selectedOptions[0]?.dataset.unitId ?? programs[0]?.unitId);
      setSlotProgram({ unitId, programIndex: Number(value) });
    });

    wrap.append(select);
    return wrap;
  }

  function isCurrent(plugin: VstPluginInfo): boolean {
    const slot = targetSlot();
    return !!slot && samePlugin(plugin, pluginFromSlot(slot));
  }

  return { open, close };
}

function pluginFromSlot(slot: VstSlot): VstPluginInfo {
  return {
    path: slot.path,
    name: slot.name,
    vendor: slot.vendor,
    version: "",
    category: slot.category,
    subCategories: slot.subCategories,
    classId: slot.classId,
  };
}

function samePlugin(a: VstPluginInfo, b: VstPluginInfo): boolean {
  return (
    a.path.toLowerCase() === b.path.toLowerCase() &&
    a.classId.toLowerCase() === b.classId.toLowerCase()
  );
}

function slotKey(slot: VstSlot): string {
  return `${slot.path.toLowerCase()}|${slot.classId.toLowerCase()}`;
}

function matchesFilter(plugin: VstPluginInfo, filter: string): boolean {
  if (!filter) return true;
  const haystack = [plugin.name, plugin.vendor, plugin.category, plugin.subCategories, plugin.path]
    .join(" ")
    .toLowerCase();
  return haystack.includes(filter);
}

function formatNormalized(value: number): string {
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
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
