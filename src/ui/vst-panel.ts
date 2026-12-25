// Окно VST3/VST2: скан плагинов, назначение на выбранную дорожку, параметры и пресеты.
import { store, type VstSlotTarget } from "../state";
import { bridge } from "../bridge";
import { exportVstPresetsJson, parseVstPresetsJson } from "../vst-preset-io";
import {
  captureVstState,
  chooseVstDirectory,
  describeVstPlugin,
  loadVstParameters,
  loadVstPrograms,
  scanVstPlugins,
} from "../audio/vst";
import type {
  GroupBus,
  VstParameterInfo,
  VstPluginInfo,
  VstPreset,
  VstScanError,
  VstSlot,
} from "../types";
import type { VstProgram } from "../audio/vst";

export type VstPanelTarget = "track" | "master" | { groupId: string };

export interface VstPanel {
  open(target?: VstPanelTarget): void;
  close(): void;
}

const MAX_VISIBLE_PARAMS = 200;

type PresetSort = "default" | "name" | "plugin" | "favorite";

export function createVstPanel(): VstPanel {
  const overlay = el("div", "vst-overlay");
  const modal = el("div", "vst-modal");

  const head = el("div", "vst-head");
  const title = el("div", "vst-title");
  const titleMain = el("b", "", "VST-плагины");
  const titleSub = el(
    "span",
    "",
    "Эффекты и инструменты (VST3 и VST2) на дорожках · realtime-обработка и экспорт WAV"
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

  // Две категории библиотеки проекта: Voice и Instrumental.
  const categoryBar = el("div", "vst-categories");
  const categoryTabs: { value: "all" | "voice" | "instrumental"; label: string }[] = [
    { value: "all", label: "Все" },
    { value: "voice", label: "Voice" },
    { value: "instrumental", label: "Instrumental" },
  ];
  const categoryButtons: Partial<Record<"all" | "voice" | "instrumental", HTMLButtonElement>> = {};
  for (const tab of categoryTabs) {
    const btn = el("button", "mini vst-category", tab.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      categoryFilter = tab.value;
      updateCategoryTabs();
      renderList();
    });
    categoryButtons[tab.value] = btn;
    categoryBar.append(btn);
  }

  const body = el("div", "vst-body");
  const listPane = el("div", "vst-list-pane");
  const list = el("div", "vst-list");
  const listHint = el("div", "vst-list-hint", "Сканирую стандартные папки VST3 и VST2…");
  listPane.append(list, listHint);

  const details = el("div", "vst-details");
  body.append(listPane, details);

  const footer = el("div", "vst-footer");
  footer.textContent =
    "VST3/VST2 — нативный код. Устанавливайте только доверенные плагины. " +
    "Эффекты обрабатывают сигнал дорожки, VSTi-инструменты озвучиваются из MIDI. " +
    "При воспроизведении плагин обрабатывает звук в реальном времени; параметры, программы и пресеты проекта применяются на лету.";
  modal.append(head, target, toolbar, categoryBar, body, footer);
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
  let categoryFilter: "all" | "voice" | "instrumental" = "all";
  let panelTarget: VstPanelTarget = "track";
  let presetQuery = "";
  let presetOnlyCurrent = true;
  let presetNameDraft = "";
  let presetStatus = "";
  let presetStatusKind: "info" | "ok" | "error" = "info";
  let presetSaving = false;
  let presetRenamingId: string | null = null;
  let presetRenameDraft = "";
  let presetFavoriteOnly = false;
  let presetSort: PresetSort = "default";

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

  function targetDescriptor(): VstSlotTarget | null {
    if (panelTarget === "master") return "master";
    if (typeof panelTarget === "object") return { groupId: panelTarget.groupId };
    const track = store.selectedTrack;
    return track ? { trackId: track.id } : null;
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
    presetQuery = "";
    presetNameDraft = "";
    presetStatus = "";
    presetStatusKind = "info";
    presetSaving = false;
    presetRenamingId = null;
    presetRenameDraft = "";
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
      status.textContent = "VST-хостинг доступен только в Electron.";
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

  function updateCategoryTabs(): void {
    const counts: Record<string, number> = { all: plugins.length, voice: 0, instrumental: 0 };
    for (const plugin of plugins) {
      if (plugin.pluginCategory === "voice") counts.voice++;
      else if (plugin.pluginCategory === "instrumental") counts.instrumental++;
    }
    for (const [value, btn] of Object.entries(categoryButtons) as [string, HTMLButtonElement][]) {
      btn.classList.toggle("active", value === categoryFilter);
      const label = value === "all" ? "Все" : value === "voice" ? "Voice" : "Instrumental";
      btn.textContent = `${label} (${counts[value] ?? 0})`;
    }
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
    const visible = plugins.filter(
      (plugin) =>
        matchesFilter(plugin, filter) &&
        (categoryFilter === "all" || plugin.pluginCategory === categoryFilter)
    );
    updateCategoryTabs();

    if (!scanned && !scanning) {
      listHint.textContent = "Нажмите «Сканировать», чтобы найти установленные VST3/VST2.";
      listHint.style.display = "block";
      return;
    }

    if (scanning) {
      listHint.textContent = "Сканирую стандартные папки VST3 и VST2…";
      listHint.style.display = "block";
      return;
    }

    if (visible.length === 0) {
      listHint.textContent =
        plugins.length === 0
          ? "VST-плагины не найдены. Укажите папку вручную."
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
      const formatLabel = plugin.format === "vst2" ? "VST2" : "VST3";
      const kind = plugin.hintedKind ?? "unknown";
      const kindLabel =
        kind === "instrument"
          ? "Инструмент"
          : kind === "unknown"
            ? "Тип определится при назначении"
            : "Эффект";
      const kindLine = `${formatLabel} · ${kindLabel}`;
      if (plugin.pluginCategory) {
        const catLabel = plugin.pluginCategory === "voice" ? "Voice" : "Instrumental";
        item.append(el("small", "vst-kind", kindLine));
        item.append(
          el(
            "small",
            `vst-cat vst-cat-${plugin.pluginCategory}`,
            `${catLabel}${plugin.bundled ? " · библиотека" : ""}`
          )
        );
      } else {
        item.append(el("small", "vst-kind", kindLine));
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
      details.append(el("p", "vst-empty", "Выберите дорожку в арранжировке, затем откройте VST."));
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
      const selectedFormat = selected.format === "vst2" ? "VST2" : "VST3";
      info.append(
        el("h3", "", selected.name),
        el("div", "vst-info-line", selected.vendor || "Без вендора"),
        el(
          "div",
          "vst-info-line",
          `${selectedFormat} · ${selected.subCategories || selected.category || "плагин"}`
        ),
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
                `VST-инструменты нельзя вставить на ${where} — только эффекты.`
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

    // Программы плагина (IUnitInfo) и библиотека собственных пресетов проекта.
    section.append(renderProgramSection(slot));
    section.append(renderProjectPresetSection(slot));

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
      format: plugin.format ?? "vst3",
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
    programsError = result.ok ? "" : result.error || "Программы недоступны";
    renderDetails();
  }

  async function captureSlotStateForPreset(
    slot: VstSlot,
    busyText: string
  ): Promise<{ state: string; suffix: string } | null> {
    const targetAtStart = panelTarget;
    const state = slot.state;
    if (!bridge()?.vst) return { state, suffix: " (без состояния плагина)" };
    presetSaving = true;
    presetStatus = busyText;
    presetStatusKind = "info";
    renderDetails();
    const result = await captureVstState(slot);
    presetSaving = false;
    if (panelTarget !== targetAtStart || targetSlot() !== slot) return null;
    if (result.ok && result.state) return { state: result.state, suffix: "" };
    if (state) {
      return { state, suffix: " (состояние плагина не снято — сохранено прежнее)" };
    }
    return { state, suffix: " (без состояния плагина)" };
  }

  async function saveProjectPreset(slot: VstSlot): Promise<void> {
    const trimmed = presetNameDraft.trim();
    if (!trimmed) {
      presetStatus = "Введите название пресета";
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    if (presetSaving) return;
    const captured = await captureSlotStateForPreset(slot, "Снимаю состояние плагина для пресета…");
    if (!captured) return;
    const created = store.saveVstPreset(trimmed, slot, captured.state);
    if (!created) {
      presetStatus = "Не удалось сохранить пресет";
      presetStatusKind = "error";
    } else {
      presetNameDraft = "";
      presetStatus = `Пресет «${created.name}» сохранён в проект${captured.suffix}`;
      presetStatusKind = captured.suffix ? "info" : "ok";
    }
    renderDetails();
  }

  async function updateProjectPresetFromSlot(preset: VstPreset, slot: VstSlot): Promise<void> {
    if (!sameSlotPlugin(slot, preset)) {
      presetStatus = `Пресет создан для другого плагина (${preset.pluginName || "VST"})`;
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    if (presetSaving) return;
    const captured = await captureSlotStateForPreset(
      slot,
      "Снимаю состояние плагина для обновления пресета…"
    );
    if (!captured) return;
    const error = store.updateVstPresetFromSlot(preset.id, slot, captured.state);
    if (error) {
      presetStatus = error;
      presetStatusKind = "error";
    } else {
      presetStatus = `Пресет «${preset.name}» обновлён из текущего слота${captured.suffix}`;
      presetStatusKind = captured.suffix ? "info" : "ok";
    }
    renderDetails();
  }

  function applyProjectPreset(preset: VstPreset): void {
    const target = targetDescriptor();
    if (!target) {
      presetStatus = "VST-слот не найден";
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    const error = store.applyVstPreset(preset.id, target);
    presetStatus = error ?? `Пресет «${preset.name}» применён`;
    presetStatusKind = error ? "error" : "ok";
    if (!error) stateStatus = "";
    renderDetails();
  }

  function deleteProjectPreset(preset: VstPreset): void {
    if (presetRenamingId === preset.id) {
      presetRenamingId = null;
      presetRenameDraft = "";
    }
    store.deleteVstPreset(preset.id);
    presetStatus = `Пресет «${preset.name}» удалён (можно отменить через Undo)`;
    presetStatusKind = "ok";
    renderDetails();
  }

  function toggleProjectPresetFavorite(preset: VstPreset): void {
    const updated = store.toggleVstPresetFavorite(preset.id);
    if (!updated) {
      presetStatus = "Не удалось изменить избранное";
      presetStatusKind = "error";
    } else {
      presetStatus = updated.favorite
        ? `Пресет «${updated.name}» добавлен в избранное`
        : `Пресет «${updated.name}» убран из избранного`;
      presetStatusKind = "ok";
    }
    renderDetails();
  }

  function exportPresetFile(preset: VstPreset): void {
    const blob = new Blob([exportVstPresetsJson([preset])], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `sexyswag-vst-preset-${safeFileName(preset.name)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    presetStatus = `Пресет «${preset.name}» экспортирован в JSON`;
    presetStatusKind = "ok";
    renderDetails();
  }

  function clearProjectPresets(): void {
    const count = store.project.vstPresets.length;
    if (count === 0) return;
    if (
      !window.confirm(`Удалить все пресеты проекта (${count})? Действие можно отменить через Undo.`)
    ) {
      return;
    }
    const removed = store.clearVstPresets();
    presetRenamingId = null;
    presetRenameDraft = "";
    presetStatus = `Удалено пресетов: ${removed} (можно отменить через Undo)`;
    presetStatusKind = "ok";
    renderDetails();
  }

  function duplicateProjectPreset(preset: VstPreset): void {
    const copy = store.duplicateVstPreset(preset.id);
    if (!copy) {
      presetStatus = "Не удалось дублировать пресет";
      presetStatusKind = "error";
    } else {
      presetStatus = `Пресет «${preset.name}» дублирован как «${copy.name}»`;
      presetStatusKind = "ok";
    }
    renderDetails();
  }

  function startPresetRename(preset: VstPreset): void {
    presetRenamingId = preset.id;
    presetRenameDraft = preset.name;
    renderDetails();
  }

  function cancelPresetRename(): void {
    presetRenamingId = null;
    presetRenameDraft = "";
    renderDetails();
  }

  function commitPresetRename(preset: VstPreset): void {
    const oldName = preset.name;
    const renamed = store.renameVstPreset(preset.id, presetRenameDraft);
    if (!renamed) {
      presetStatus = "Введите название пресета";
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    presetRenamingId = null;
    presetRenameDraft = "";
    presetStatus = `Пресет «${oldName}» переименован в «${renamed.name}»`;
    presetStatusKind = "ok";
    renderDetails();
  }

  function exportProjectPresets(): void {
    const presets = store.project.vstPresets;
    if (presets.length === 0) {
      presetStatus = "В библиотеке проекта пока нет пресетов для экспорта";
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    const blob = new Blob([exportVstPresetsJson(presets)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "sexyswag-vst-presets.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    presetStatus = `Экспортировано пресетов: ${presets.length}`;
    presetStatusKind = "ok";
    renderDetails();
  }

  function importProjectPresetsText(text: string): void {
    const parsed = parseVstPresetsJson(text);
    if (parsed.error) {
      presetStatus = `Ошибка импорта: ${parsed.error}`;
      presetStatusKind = "error";
      renderDetails();
      return;
    }
    const result = store.importVstPresets(parsed.presets);
    const skipped = parsed.skipped + result.skipped;
    if (parsed.presets.length === 0) {
      presetStatus =
        skipped > 0
          ? `В файле нет корректных пресетов (пропущено: ${skipped})`
          : "В файле нет пресетов";
      presetStatusKind = "error";
    } else {
      presetStatus = `Импортировано пресетов: ${result.imported}${skipped ? `, пропущено: ${skipped}` : ""}`;
      presetStatusKind = result.imported > 0 ? "ok" : "info";
    }
    renderDetails();
  }

  /** Браузер собственных VST-пресетов, сохранённых в проекте. */
  function renderProjectPresetSection(slot: VstSlot): HTMLElement {
    const wrap = el("div", "vst-presets");
    const head = el("div", "vst-params-head");
    head.append(el("h3", "", "Пресеты проекта"));
    wrap.append(head);
    wrap.append(
      el(
        "p",
        "vst-empty",
        "Библиотека хранится в проекте (.swagzip): параметры, выбранная программа и состояние плагина. ★ — избранное, ⟳ — обновить из текущего слота, ⧉ — дубль, ✎ — имя, ↓ — экспорт, × — удаление."
      )
    );

    const saveRow = el("div", "vst-preset-save");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.placeholder = "Название пресета";
    nameInput.maxLength = 60;
    nameInput.value = presetNameDraft;
    nameInput.setAttribute("aria-label", "Название пресета VST");
    nameInput.addEventListener("input", () => {
      presetNameDraft = nameInput.value;
    });
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void saveProjectPreset(slot);
      }
    });
    const saveBtn = el("button", "mini", presetSaving ? "Сохраняю…" : "Сохранить пресет");
    saveBtn.disabled = presetSaving;
    saveBtn.title = "Сохранить параметры, программу и состояние плагина в библиотеку проекта";
    saveBtn.addEventListener("click", () => void saveProjectPreset(slot));
    saveRow.append(nameInput, saveBtn);
    wrap.append(saveRow);

    const ioRow = el("div", "vst-preset-io");
    const exportBtn = el("button", "mini", "Экспорт JSON");
    exportBtn.title = "Скачать все пресеты проекта в JSON-файл";
    exportBtn.addEventListener("click", () => exportProjectPresets());
    const importBtn = el("button", "mini", "Импорт JSON");
    importBtn.title = "Загрузить пресеты из JSON-файла в текущий проект";
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.style.display = "none";
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void file
        .text()
        .then((text) => {
          fileInput.value = "";
          importProjectPresetsText(text);
        })
        .catch((error: unknown) => {
          presetStatus = `Ошибка чтения файла: ${String(error)}`;
          presetStatusKind = "error";
          renderDetails();
        });
    });
    const clearBtn = el("button", "mini danger", "Очистить");
    clearBtn.title = "Удалить все пресеты проекта (можно отменить через Undo)";
    clearBtn.disabled = store.project.vstPresets.length === 0;
    clearBtn.addEventListener("click", () => clearProjectPresets());
    ioRow.append(exportBtn, importBtn, clearBtn, fileInput);
    wrap.append(ioRow);

    const filters = el("div", "vst-preset-filters");
    const search = document.createElement("input");
    search.type = "search";
    search.className = "vst-preset-search";
    search.placeholder = "Поиск по названию или плагину…";
    search.value = presetQuery;
    const scopeLabel = el("label", "vst-preset-scope");
    const scope = document.createElement("input");
    scope.type = "checkbox";
    scope.checked = presetOnlyCurrent;
    scopeLabel.append(scope, el("span", "", "Только этот плагин"));
    const favoriteLabel = el("label", "vst-preset-scope");
    const favoriteOnly = document.createElement("input");
    favoriteOnly.type = "checkbox";
    favoriteOnly.checked = presetFavoriteOnly;
    favoriteLabel.append(favoriteOnly, el("span", "", "Избранные"));
    const sortSelect = document.createElement("select");
    sortSelect.className = "vst-preset-sort";
    sortSelect.title = "Сортировка пресетов";
    const sortChoices: Array<[PresetSort, string]> = [
      ["default", "По порядку"],
      ["name", "По имени"],
      ["plugin", "По плагину"],
      ["favorite", "Избранные сверху"],
    ];
    for (const [value, label] of sortChoices) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      if (presetSort === value) option.selected = true;
      sortSelect.append(option);
    }
    filters.append(search, scopeLabel, favoriteLabel, sortSelect);
    wrap.append(filters);

    const list = el("div", "vst-preset-list");
    wrap.append(list);

    const status = el(
      "p",
      presetStatusKind === "error"
        ? "vst-error"
        : presetStatusKind === "ok"
          ? "vst-ok"
          : "vst-empty",
      presetStatus
    );
    if (!presetStatus) status.style.display = "none";
    wrap.append(status);

    const refreshList = (): void => {
      list.replaceChildren();
      const all = store.project.vstPresets;
      const query = presetQuery.trim().toLowerCase();
      const visible = all
        .filter((preset) => {
          if (presetOnlyCurrent && !sameSlotPlugin(slot, preset)) return false;
          if (presetFavoriteOnly && !preset.favorite) return false;
          if (!query) return true;
          return `${preset.name} ${preset.pluginName}`.toLowerCase().includes(query);
        })
        .sort((a, b) => {
          if (presetSort === "name") return a.name.localeCompare(b.name, "ru");
          if (presetSort === "plugin") {
            return (
              (a.pluginName || "VST").localeCompare(b.pluginName || "VST", "ru") ||
              a.name.localeCompare(b.name, "ru")
            );
          }
          if (presetSort === "favorite") return Number(b.favorite) - Number(a.favorite);
          return 0;
        });
      if (all.length === 0) {
        list.append(
          el(
            "p",
            "vst-empty",
            "Сохранённых пресетов пока нет — настройте плагин и сохраните первый."
          )
        );
        return;
      }
      if (visible.length === 0) {
        list.append(el("p", "vst-empty", "Ничего не найдено по выбранным фильтрам."));
        return;
      }
      for (const preset of visible) {
        if (presetRenamingId === preset.id) {
          const row = el("div", "vst-preset-item renaming");
          const input = document.createElement("input");
          input.type = "text";
          input.className = "vst-preset-rename-input";
          input.maxLength = 60;
          input.value = presetRenameDraft;
          input.setAttribute("aria-label", `Новое имя пресета ${preset.name}`);
          input.addEventListener("input", () => {
            presetRenameDraft = input.value;
          });
          input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              commitPresetRename(preset);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelPresetRename();
            }
          });
          const save = el("button", "mini vst-preset-rename-save", "✓");
          save.title = "Сохранить название";
          save.addEventListener("click", () => commitPresetRename(preset));
          const cancel = el("button", "mini vst-preset-rename-cancel", "✕");
          cancel.title = "Отменить переименование";
          cancel.addEventListener("click", () => cancelPresetRename());
          row.append(input, save, cancel);
          list.append(row);
          queueMicrotask(() => {
            if (input.isConnected) {
              input.focus();
              input.select();
            }
          });
          continue;
        }

        const row = el("div", "vst-preset-item");
        const compatible = sameSlotPlugin(slot, preset);
        const meta: string[] = [];
        if (preset.program) meta.push("программа");
        if (preset.state) meta.push("состояние");

        const star = el(
          "button",
          `mini vst-preset-star${preset.favorite ? " active" : ""}`,
          preset.favorite ? "★" : "☆"
        );
        star.title = preset.favorite ? "Убрать из избранного" : "Добавить в избранное";
        star.setAttribute("aria-pressed", preset.favorite ? "true" : "false");
        star.setAttribute(
          "aria-label",
          `${preset.favorite ? "Убрать из избранного" : "Добавить в избранное"}: ${preset.name}`
        );
        star.addEventListener("click", () => toggleProjectPresetFavorite(preset));
        row.append(star);

        const apply = el("button", "mini vst-preset-apply", preset.name);
        apply.disabled = !compatible;
        apply.title = compatible
          ? `Применить пресет${meta.length ? ` (${meta.join(", ")})` : ""}`
          : `Создан для другого плагина: ${preset.pluginName || "VST"}`;
        apply.addEventListener("click", () => applyProjectPreset(preset));
        row.append(apply);
        if (!presetOnlyCurrent) {
          row.append(el("span", "vst-preset-plugin", preset.pluginName || "VST"));
        }

        const update = el("button", "mini vst-preset-update", "⟳");
        update.disabled = !compatible || presetSaving;
        update.title = compatible
          ? "Обновить пресет из текущего слота (параметры, программа и состояние)"
          : `Создан для другого плагина: ${preset.pluginName || "VST"}`;
        update.setAttribute("aria-label", `Обновить пресет ${preset.name} из текущего слота`);
        update.addEventListener("click", () => void updateProjectPresetFromSlot(preset, slot));
        row.append(update);

        const duplicate = el("button", "mini vst-preset-duplicate", "⧉");
        duplicate.title = "Дублировать пресет";
        duplicate.setAttribute("aria-label", `Дублировать пресет ${preset.name}`);
        duplicate.addEventListener("click", () => duplicateProjectPreset(preset));
        row.append(duplicate);

        const rename = el("button", "mini vst-preset-rename", "✎");
        rename.title = "Переименовать пресет";
        rename.setAttribute("aria-label", `Переименовать пресет ${preset.name}`);
        rename.addEventListener("click", () => startPresetRename(preset));
        row.append(rename);

        const exportOne = el("button", "mini vst-preset-export", "↓");
        exportOne.title = "Экспортировать пресет в JSON-файл";
        exportOne.setAttribute("aria-label", `Экспортировать пресет ${preset.name}`);
        exportOne.addEventListener("click", () => exportPresetFile(preset));
        row.append(exportOne);

        const remove = el("button", "mini danger vst-preset-delete", "×");
        remove.title = "Удалить пресет из проекта (можно отменить через Undo)";
        remove.setAttribute("aria-label", `Удалить пресет ${preset.name}`);
        remove.addEventListener("click", () => deleteProjectPreset(preset));
        row.append(remove);
        list.append(row);
      }
    };

    search.addEventListener("input", () => {
      presetQuery = search.value;
      refreshList();
    });
    scope.addEventListener("change", () => {
      presetOnlyCurrent = scope.checked;
      refreshList();
    });
    favoriteOnly.addEventListener("change", () => {
      presetFavoriteOnly = favoriteOnly.checked;
      refreshList();
    });
    sortSelect.addEventListener("change", () => {
      presetSort = sortSelect.value as PresetSort;
      refreshList();
    });
    refreshList();
    return wrap;
  }

  /** Секция выбора программы плагина (IUnitInfo). */
  function renderProgramSection(slot: VstSlot): HTMLElement {
    const wrap = el("div", "vst-programs");

    const row = el("div", "vst-param-top");
    const label = el("span", "", "Программа плагина");
    const refresh = el("button", "mini", "Обновить программы");
    row.append(label, refresh);
    refresh.addEventListener("click", () => void ensurePrograms(slot));

    wrap.append(row);

    if (programsError) {
      wrap.append(el("p", "vst-error", programsError));
      return wrap;
    }

    if (programs.length === 0) {
      wrap.append(el("p", "vst-empty", "Плагин не сообщает программ."));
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
    format: slot.format,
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
    (a.format ?? "vst3") === (b.format ?? "vst3") &&
    a.path.toLowerCase() === b.path.toLowerCase() &&
    a.classId.toLowerCase() === b.classId.toLowerCase()
  );
}

function slotKey(slot: VstSlot): string {
  return `${slot.path.toLowerCase()}|${slot.classId.toLowerCase()}`;
}

function sameSlotPlugin(
  slot: Pick<VstSlot, "path" | "classId"> & { format?: string },
  preset: Pick<VstPreset, "path" | "classId"> & { format?: string }
): boolean {
  return (
    (slot.format ?? "vst3") === (preset.format ?? "vst3") &&
    slot.path.toLowerCase() === preset.path.toLowerCase() &&
    slot.classId.toLowerCase() === preset.classId.toLowerCase()
  );
}

function safeFileName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .slice(0, 80);
  return cleaned || "preset";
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
