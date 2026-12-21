// Микшер: горизонтальные стрипы дорожек плюс мастер-канал.
import { store } from "../state";
import type { AudioEngine } from "../audio/engine";

export interface Mixer {
  element: HTMLElement;
  render(): void;
}

export function createMixer(engine: AudioEngine): Mixer {
  const root = document.createElement("section");
  root.className = "panel mixer";

  const head = document.createElement("div");
  head.className = "panel-head";
  const title = document.createElement("b");
  title.textContent = "Микшер";
  const hint = document.createElement("span");
  hint.textContent = "громкость, панорама, M — мьют, S — соло";
  head.append(title, hint);

  const strips = document.createElement("div");
  strips.className = "strips";
  root.append(head, strips);

  function render(): void {
    strips.replaceChildren();
    for (const track of store.tracks)
      strips.append(
        strip(track.id, track.name, track.color, track.volume, track.pan, track.mute, track.solo)
      );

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
    master.append(label, slider, value);
    strips.append(master);
  }

  function strip(
    id: string,
    name: string,
    color: string,
    volume: number,
    pan: number,
    mute: boolean,
    solo: boolean
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = `strip${id === store.selectedTrackId ? " selected" : ""}`;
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
    buttons.append(muteBtn, soloBtn);

    card.append(title, volumeSlider, volumeValue, panSlider, panValue, buttons);
    return card;
  }

  return { element: root, render };
}

function panLabel(pan: number): string {
  if (Math.abs(pan) < 0.02) return "центр";
  return `${pan < 0 ? "L" : "R"} ${Math.round(Math.abs(pan) * 100)}`;
}
