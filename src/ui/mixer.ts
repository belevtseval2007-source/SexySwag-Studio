// Микшер: горизонтальные стрипы дорожек, групповые шины и мастер-канал.
import { store } from "../state";
import type { AudioEngine } from "../audio/engine";
import type { GroupBus } from "../types";

export interface Mixer {
  element: HTMLElement;
  render(): void;
}

export interface MixerActions {
  onOpenMasterVst?: () => void;
  onOpenGroupVst?: (groupId: string) => void;
  onToggleAudition?: (trackId: string) => void;
}

export function createMixer(engine: AudioEngine, actions: MixerActions = {}): Mixer {
  const root = document.createElement("section");
  root.className = "panel mixer";

  const head = document.createElement("div");
  head.className = "panel-head";
  const title = document.createElement("b");
  title.textContent = "Микшер";
  const hint = document.createElement("span");
  hint.textContent = "громкость, панорама, M — мьют, S — соло";

  const addGroupBtn = document.createElement("button");
  addGroupBtn.className = "mini";
  addGroupBtn.textContent = "+ Группа";
  addGroupBtn.title = "Создать групповую шину с собственным VST-слотом";
  addGroupBtn.addEventListener("click", () => store.addGroup());

  head.append(title, hint, addGroupBtn);

  const strips = document.createElement("div");
  strips.className = "strips";
  root.append(head, strips);

  function render(): void {
    strips.replaceChildren();
    for (const track of store.tracks) {
      strips.append(
        strip(
          track.id,
          track.name,
          track.color,
          track.volume,
          track.pan,
          track.mute,
          track.solo,
          track.groupId ?? ""
        )
      );
    }

    for (const group of store.project.groups) {
      strips.append(groupStrip(group));
    }

    const master = document.createElement("div");
    master.className = "strip master";
    const label = document.createElement("div");
    label.className = "title";
    label.textContent = "Мастер";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.01";
    slider.value = String(store.project.master);
    slider.addEventListener("input", () => {
      store.setMaster(Number(slider.value));
      engine.setMasterVolume(store.project.master);
    });
    const value = document.createElement("div");
    value.className = "value";
    value.innerHTML = `<span>уровень</span><b>${Math.round(store.project.master * 100)}%</b>`;

    const masterVst = store.project.masterVst;
    const activeMasterVst = masterVst && masterVst.enabled ? masterVst : null;
    const vstBtn = document.createElement("button");
    vstBtn.className = `mini${activeMasterVst ? " active" : ""}`;
    vstBtn.textContent = "VST";
    vstBtn.title = activeMasterVst
      ? `Мастер-шина: ${activeMasterVst.name}`
      : "Назначить VST3/VST2-эффект на мастер-шину";
    vstBtn.addEventListener("click", () => actions.onOpenMasterVst?.());

    master.append(label, slider, value, vstBtn);
    strips.append(master);
  }

  function strip(
    id: string,
    name: string,
    color: string,
    volume: number,
    pan: number,
    mute: boolean,
    solo: boolean,
    groupId: string
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = `strip${id === store.selectedTrackId ? " selected" : ""}`;
    card.dataset.trackId = id;
    card.addEventListener("click", () => store.select(id));

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = name;
    title.style.color = color;

    const volumeSlider = document.createElement("input");
    volumeSlider.type = "range";
    volumeSlider.min = "0";
    volumeSlider.max = "1";
    volumeSlider.step = "0.01";
    volumeSlider.value = String(volume);
    volumeSlider.addEventListener("input", () => store.setVolume(id, Number(volumeSlider.value)));

    const panSlider = document.createElement("input");
    panSlider.type = "range";
    panSlider.min = "-1";
    panSlider.max = "1";
    panSlider.step = "0.02";
    panSlider.value = String(pan);
    panSlider.addEventListener("input", () => store.setPan(id, Number(panSlider.value)));

    const volumeValue = document.createElement("div");
    volumeValue.className = "value";
    volumeValue.innerHTML = `<span>громк.</span><b>${Math.round(volume * 100)}%</b>`;

    const panValue = document.createElement("div");
    panValue.className = "value";
    panValue.innerHTML = `<span>пан.</span><b>${panLabel(pan)}</b>`;

    const buttons = document.createElement("div");
    buttons.className = "row2";
    const muteBtn = document.createElement("button");
    muteBtn.className = `mini${mute ? " active" : ""}`;
    muteBtn.textContent = "M";
    muteBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      store.toggleMute(id);
    });
    const soloBtn = document.createElement("button");
    soloBtn.className = `mini${solo ? " active" : ""}`;
    soloBtn.textContent = "S";
    soloBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      store.toggleSolo(id);
    });
    const auditioning = store.auditionTrackId === id;
    const auditionBtn = document.createElement("button");
    auditionBtn.className = `mini audition${auditioning ? " active" : ""}`;
    auditionBtn.textContent = "♪";
    auditionBtn.title = auditioning
      ? "Идёт прослушивание только этой дорожки — клик, чтобы вернуться к общему миксу"
      : "Прослушать только эту дорожку";
    auditionBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.onToggleAudition?.(id);
    });
    buttons.append(muteBtn, soloBtn, auditionBtn);

    const groupSelect = document.createElement("select");
    groupSelect.className = "group-select";
    groupSelect.title = "Групповая шина дорожки";
    const masterOption = document.createElement("option");
    masterOption.value = "";
    masterOption.textContent = "→ Мастер";
    groupSelect.append(masterOption);
    for (const group of store.project.groups) {
      const option = document.createElement("option");
      option.value = group.id;
      option.textContent = group.name;
      if (group.id === groupId) option.selected = true;
      groupSelect.append(option);
    }
    groupSelect.addEventListener("click", (event) => event.stopPropagation());
    groupSelect.addEventListener("change", () => {
      store.setTrackGroup(id, groupSelect.value || null);
    });

    card.append(title, volumeSlider, volumeValue, panSlider, panValue, buttons, groupSelect);
    return card;
  }

  function groupStrip(group: GroupBus): HTMLElement {
    const card = document.createElement("div");
    card.className = "strip group";

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = group.name;
    title.style.color = group.color;

    const volumeSlider = document.createElement("input");
    volumeSlider.type = "range";
    volumeSlider.min = "0";
    volumeSlider.max = "1";
    volumeSlider.step = "0.01";
    volumeSlider.value = String(group.volume);
    volumeSlider.addEventListener("input", () =>
      store.setGroupVolume(group.id, Number(volumeSlider.value))
    );

    const panSlider = document.createElement("input");
    panSlider.type = "range";
    panSlider.min = "-1";
    panSlider.max = "1";
    panSlider.step = "0.02";
    panSlider.value = String(group.pan);
    panSlider.addEventListener("input", () => store.setGroupPan(group.id, Number(panSlider.value)));

    const volumeValue = document.createElement("div");
    volumeValue.className = "value";
    volumeValue.innerHTML = `<span>громк.</span><b>${Math.round(group.volume * 100)}%</b>`;

    const panValue = document.createElement("div");
    panValue.className = "value";
    panValue.innerHTML = `<span>пан.</span><b>${panLabel(group.pan)}</b>`;

    const buttons = document.createElement("div");
    buttons.className = "row2";
    const muteBtn = document.createElement("button");
    muteBtn.className = `mini${group.mute ? " active" : ""}`;
    muteBtn.textContent = "M";
    muteBtn.title = "Мьют группы";
    muteBtn.addEventListener("click", () => store.toggleGroupMute(group.id));

    const activeVst = group.vst && group.vst.enabled ? group.vst : null;
    const vstBtn = document.createElement("button");
    vstBtn.className = `mini${activeVst ? " active" : ""}`;
    vstBtn.textContent = "VST";
    vstBtn.title = activeVst
      ? `Группа ${group.name}: ${activeVst.name}`
      : `Назначить VST3/VST2-эффект на группу ${group.name}`;
    vstBtn.addEventListener("click", () => actions.onOpenGroupVst?.(group.id));

    buttons.append(muteBtn, vstBtn);

    const removeBtn = document.createElement("button");
    removeBtn.className = "mini danger";
    removeBtn.textContent = "Удалить";
    removeBtn.title = "Удалить группу (дорожки и дочерние группы вернутся в мастер)";
    removeBtn.addEventListener("click", () => store.removeGroup(group.id));

    const parentSelect = document.createElement("select");
    parentSelect.className = "group-select";
    parentSelect.title = "Родительская группа (куда идёт выход шины)";
    const masterOption = document.createElement("option");
    masterOption.value = "";
    masterOption.textContent = "→ Мастер";
    parentSelect.append(masterOption);
    for (const candidate of store.project.groups) {
      if (candidate.id === group.id) continue;
      if (isGroupDescendant(candidate.id, group.id, store.project.groups)) continue;
      const option = document.createElement("option");
      option.value = candidate.id;
      option.textContent = `→ ${candidate.name}`;
      if (candidate.id === group.parentId) option.selected = true;
      parentSelect.append(option);
    }
    parentSelect.addEventListener("click", (event) => event.stopPropagation());
    parentSelect.addEventListener("change", () => {
      store.setGroupParent(group.id, parentSelect.value || null);
    });

    card.append(
      title,
      volumeSlider,
      volumeValue,
      panSlider,
      panValue,
      buttons,
      removeBtn,
      parentSelect
    );
    return card;
  }

  return { element: root, render };
}

/** true, если candidate — потомок ancestor (проверка для исключения циклов). */
function isGroupDescendant(candidateId: string, ancestorId: string, groups: GroupBus[]): boolean {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const seen = new Set<string>();
  let cursor: string | null = byId.get(candidateId)?.parentId ?? null;
  while (cursor) {
    if (cursor === ancestorId) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}

function panLabel(pan: number): string {
  if (Math.abs(pan) < 0.02) return "центр";
  return `${pan < 0 ? "L" : "R"} ${Math.round(Math.abs(pan) * 100)}`;
}
