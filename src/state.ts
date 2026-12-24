// Хранилище состояния проекта. Использует снимки (Memento) для Undo/Redo.
import {
  LENGTHS,
  MAX_BPM,
  MIN_BPM,
  TRACK_COLORS,
  demoProject,
  emptyProject,
  makeDrumTrack,
  makeInstrumentTrack,
  makeSamplerTrack,
  makeBeatTrack,
  makeAudioTrack,
  makeId,
  type AutomationParam,
  type AudioClip,
  type AudioTrack,
  type BeatTrack,
  type DrumTrack,
  type DrumVoice,
  type InstrumentTrack,
  type SamplerTrack,
  type Note,
  type Pattern,
  type Project,
  type SynthParams,
  type Track,
  type TrackEffects,
  type VstSlot,
  type VstPreset,
  type GroupBus,
} from "./types";
import { parseProject } from "./schemas";
import { history } from "./history";
import { packProjectToZip } from "./zip";
import { collectProjectSampleIds, getSampleBase64, hasSample } from "./audio/sampler";
import { syncPersistedSamples } from "./audio/sample-storage";
import type { TrackPreset } from "./presets";

const STORAGE_KEY = "sexyswag:autosave";

type Listener = () => void;

/** Куда применить сохранённый пресет VST3. */
export type VstSlotTarget = "master" | { trackId: string } | { groupId: string };

export function isInstrument(track: Track | null | undefined): track is InstrumentTrack {
  return !!track && track.kind === "instrument";
}

export function isSampler(track: Track | null | undefined): track is SamplerTrack {
  return !!track && track.kind === "sampler";
}

export function isBeat(track: Track | null | undefined): track is BeatTrack {
  return !!track && track.kind === "beat";
}

export function isAudio(track: Track | null | undefined): track is AudioTrack {
  return !!track && track.kind === "audio";
}

export class Store {
  project: Project;
  selectedTrackId: string;
  drawLength = 1;
  /** Дорожка, которую одиночно прослушивают (null — прослушивание выключено). */
  auditionTrackId: string | null = null;

  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private isApplyingHistory = false;
  /** Вызывается после изменений, затрагивающих VST3 (слот/параметры/пресет/состояние). */
  onVstChange: (() => void) | null = null;

  constructor() {
    this.project = loadSaved() ?? demoProject();
    this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
  }

  get activePattern(): Pattern {
    return (
      this.project.patterns.find((p) => p.id === this.project.activePatternId) ||
      this.project.patterns[0]!
    );
  }

  get tracks(): Track[] {
    return this.activePattern.tracks;
  }

  get length(): number {
    return this.activePattern.length;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        const projectCopy = { ...this.project, samples: {} };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(projectCopy));
      } catch {
        // localStorage может быть недоступен или переполнен — не прерываем работу
      }
      this.persistSamples();
    }, 600);
  }

  /**
   * Сохраняет Base64 используемых сэмплов в IndexedDB, чтобы звук дорожек
   * (бит, аудиоклипы, сэмплер) пережил перезапуск приложения вместе с
   * автосохранением проекта.
   */
  private persistSamples(): void {
    const ids = collectProjectSampleIds(this.project);
    const keepIds = new Set(ids);
    const entries: Array<[string, string]> = [];
    for (const id of ids) {
      const base64 = getSampleBase64(id);
      if (base64) entries.push([id, base64]);
    }
    syncPersistedSamples(entries, keepIds);
  }

  private snapshot(): void {
    if (!this.isApplyingHistory) {
      history.push(this.project);
    }
  }

  undo(): void {
    this.isApplyingHistory = true;
    history.setEnabled(false);
    const prev = history.undo(this.project);
    if (prev) {
      this.project = prev;
      this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
      this.changed();
    }
    history.setEnabled(true);
    this.isApplyingHistory = false;
  }

  redo(): void {
    this.isApplyingHistory = true;
    history.setEnabled(false);
    const next = history.redo(this.project);
    if (next) {
      this.project = next;
      this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
      this.changed();
    }
    history.setEnabled(true);
    this.isApplyingHistory = false;
  }

  trackById(id: string): Track | undefined {
    return this.tracks.find((track) => track.id === id);
  }

  get selectedTrack(): Track | undefined {
    return this.trackById(this.selectedTrackId);
  }

  select(id: string): void {
    this.selectedTrackId = id;
    this.changed();
  }

  /** Включает/выключает одиночное прослушивание дорожки; при повторном вызове выключает. */
  toggleAudition(trackId: string): void {
    this.auditionTrackId = this.auditionTrackId === trackId ? null : trackId;
    this.changed();
  }

  /** Снимает одиночное прослушивание (если оно было включено). */
  clearAudition(): void {
    if (this.auditionTrackId === null) return;
    this.auditionTrackId = null;
    this.changed();
  }

  replaceProject(project: Project): void {
    this.project = project;
    this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
    history.clear();
    this.changed();
  }

  setBpm(bpm: number): void {
    this.snapshot();
    this.project.bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(bpm)));
    this.changed();
  }

  setLength(length: number): void {
    if (!LENGTHS.includes(length as (typeof LENGTHS)[number])) return;
    this.snapshot();
    const old = this.length;
    this.activePattern.length = length;
    for (const track of this.tracks) {
      if (track.kind === "drum") {
        const steps = new Array<boolean>(length).fill(false);
        for (let i = 0; i < Math.min(old, length); i++) steps[i] = track.steps[i] ?? false;
        track.steps = steps;
      } else if (track.kind === "instrument" || track.kind === "sampler") {
        track.notes = track.notes.filter((note) => note.step < length);
      }
    }
    this.changed();
  }

  setSwing(swing: number): void {
    this.snapshot();
    this.project.swing = Math.min(0.5, Math.max(0, swing));
    this.changed();
  }

  setMaster(master: number): void {
    this.snapshot();
    this.project.master = Math.min(1, Math.max(0, master));
    this.changed();
  }

  setName(name: string): void {
    this.snapshot();
    this.project.name = name;
    this.changed();
  }

  addDrumTrack(voice: DrumVoice): void {
    this.snapshot();
    const color = TRACK_COLORS[this.tracks.length % TRACK_COLORS.length] as string;
    const track = makeDrumTrack(voiceName(voice), voice, this.length, color);
    this.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
  }

  addInstrumentTrack(params?: Partial<SynthParams>): void {
    this.snapshot();
    const color = TRACK_COLORS[this.tracks.length % TRACK_COLORS.length] as string;
    const track = makeInstrumentTrack(`Синт ${this.countInstruments() + 1}`, color, params);
    this.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
  }

  addSamplerTrack(name: string, sampleId: string): void {
    this.snapshot();
    const color = TRACK_COLORS[this.tracks.length % TRACK_COLORS.length] as string;
    const track = makeSamplerTrack(name, color, sampleId, name);
    this.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
  }

  /** Добавляет дорожку готового бита и возвращает её ID. */
  addBeatTrack(
    name: string,
    sampleId: string,
    sampleName = name,
    loop = true,
    startStep = 0
  ): string {
    this.snapshot();
    const color = TRACK_COLORS[this.tracks.length % TRACK_COLORS.length] as string;
    const track = makeBeatTrack(name, color, sampleId, sampleName, loop, startStep);
    this.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
    return track.id;
  }

  /** Создаёт аудиодорожку для записи голоса и возвращает её ID. */
  addAudioTrack(name?: string): string {
    this.snapshot();
    const color = TRACK_COLORS[this.tracks.length % TRACK_COLORS.length] as string;
    const title = name?.trim() || `Вокал ${this.countAudio() + 1}`;
    const track = makeAudioTrack(title, color);
    this.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
    return track.id;
  }

  private countAudio(): number {
    return this.tracks.filter((track) => track.kind === "audio").length;
  }

  /** Добавляет клип на аудиодорожку и возвращает его ID. */
  addAudioClip(trackId: string, clip: AudioClip): string | null {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio") return null;
    this.snapshot();
    const next: AudioClip = {
      ...clip,
      id: clip.id || makeId(),
      startStep: Math.max(0, clip.startStep),
      offsetSteps: Math.max(0, clip.offsetSteps),
      lengthSteps: Math.max(0.01, clip.lengthSteps),
    };
    track.clips.push(next);
    this.changed();
    return next.id;
  }

  /** Перемещает клип аудиодорожки по таймлайну (в шагах). */
  moveAudioClip(trackId: string, clipId: string, startStep: number): void {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio") return;
    const clip = track.clips.find((item) => item.id === clipId);
    if (!clip) return;
    const next = Math.min(4096, Math.max(0, startStep));
    if (Math.abs(clip.startStep - next) < 1e-6) return;
    this.snapshot();
    clip.startStep = next;
    this.changed();
  }

  /** Меняет границы клипа (обрезка слева/справа). */
  trimAudioClip(
    trackId: string,
    clipId: string,
    patch: Partial<Pick<AudioClip, "startStep" | "offsetSteps" | "lengthSteps">>
  ): void {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio") return;
    const clip = track.clips.find((item) => item.id === clipId);
    if (!clip) return;

    const nextStart = Math.max(0, patch.startStep ?? clip.startStep);
    const nextOffset = Math.max(0, patch.offsetSteps ?? clip.offsetSteps);
    const nextLength = Math.max(0.01, patch.lengthSteps ?? clip.lengthSteps);
    if (
      Math.abs(nextStart - clip.startStep) < 1e-6 &&
      Math.abs(nextOffset - clip.offsetSteps) < 1e-6 &&
      Math.abs(nextLength - clip.lengthSteps) < 1e-6
    ) {
      return;
    }
    this.snapshot();
    clip.startStep = nextStart;
    clip.offsetSteps = nextOffset;
    clip.lengthSteps = nextLength;
    this.changed();
  }

  /**
   * Режет клип в позиции atStep (шаг таймлайна): левая часть остаётся
   * исходным клипом, правая становится новым клипом с тем же сэмплом.
   * Возвращает ID нового клипа или null, если резать нечего.
   */
  sliceAudioClip(trackId: string, clipId: string, atStep: number): string | null {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio") return null;
    const clip = track.clips.find((item) => item.id === clipId);
    if (!clip) return null;
    const local = atStep - clip.startStep;
    if (local <= 0.02 || local >= clip.lengthSteps - 0.02) return null;

    this.snapshot();
    const right: AudioClip = {
      ...clip,
      id: makeId(),
      startStep: clip.startStep + local,
      offsetSteps: clip.offsetSteps + local,
      lengthSteps: clip.lengthSteps - local,
    };
    clip.lengthSteps = local;
    track.clips.push(right);
    this.changed();
    return right.id;
  }

  removeAudioClip(trackId: string, clipId: string): void {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio") return;
    const index = track.clips.findIndex((item) => item.id === clipId);
    if (index === -1) return;
    this.snapshot();
    track.clips.splice(index, 1);
    this.changed();
  }

  clearAudioClips(trackId: string): void {
    const track = this.trackById(trackId);
    if (!track || track.kind !== "audio" || track.clips.length === 0) return;
    this.snapshot();
    track.clips = [];
    this.changed();
  }

  /** Включает или выключает зацикливание готового бита. */
  setBeatLoop(id: string, loop: boolean): void {
    const track = this.trackById(id);
    if (!track || track.kind !== "beat" || track.loop === loop) return;
    this.snapshot();
    track.loop = loop;
    this.changed();
  }

  /** Меняет позицию готового бита на таймлайне (в шагах от начала). */
  setBeatStartStep(id: string, startStep: number): void {
    const track = this.trackById(id);
    if (!track || track.kind !== "beat") return;
    const next = Math.min(4096, Math.max(0, Math.round(startStep)));
    if (track.startStep === next) return;
    this.snapshot();
    track.startStep = next;
    this.changed();
  }

  addTracksFromMidi(newTracks: Track[]): void {
    if (newTracks.length === 0) return;
    this.snapshot();
    this.tracks.push(...newTracks);
    this.selectedTrackId = newTracks[0]!.id;
    this.changed();
  }

  private countInstruments(): number {
    return this.tracks.filter((track) => track.kind === "instrument").length;
  }

  removeTrack(id: string): void {
    const index = this.tracks.findIndex((track) => track.id === id);
    if (index === -1 || this.tracks.length <= 1) return;
    this.snapshot();
    this.tracks.splice(index, 1);
    if (this.selectedTrackId === id) this.selectedTrackId = this.tracks[0]?.id ?? "";
    if (this.auditionTrackId === id) this.auditionTrackId = null;
    this.changed();
  }

  moveTrack(id: string, direction: -1 | 1): void {
    const index = this.tracks.findIndex((track) => track.id === id);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= this.tracks.length) return;
    this.snapshot();
    const [track] = this.tracks.splice(index, 1);
    if (track) this.tracks.splice(target, 0, track);
    this.changed();
  }

  updateTrack(id: string, patch: Partial<Track>): void {
    const track = this.trackById(id);
    if (!track) return;
    this.snapshot();
    Object.assign(track, patch);
    this.changed();
  }

  setTrackName(id: string, name: string): void {
    this.updateTrack(id, { name });
  }

  setVolume(id: string, volume: number): void {
    this.updateTrack(id, { volume: Math.min(1, Math.max(0, volume)) });
  }

  setPan(id: string, pan: number): void {
    this.updateTrack(id, { pan: Math.min(1, Math.max(-1, pan)) });
  }

  toggleMute(id: string): void {
    const track = this.trackById(id);
    if (track) this.updateTrack(id, { mute: !track.mute });
  }

  toggleSolo(id: string): void {
    const track = this.trackById(id);
    if (track) this.updateTrack(id, { solo: !track.solo });
  }

  setDrumVoice(id: string, voice: DrumVoice): void {
    const track = this.trackById(id);
    if (track && track.kind === "drum") this.updateTrack(id, { voice } as Partial<Track>);
  }

  toggleStep(id: string, step: number): void {
    const track = this.trackById(id);
    if (!track || track.kind !== "drum") return;
    this.snapshot();
    track.steps[step] = !track.steps[step];
    this.changed();
  }

  clearTrackSteps(id: string): void {
    const track = this.trackById(id) as DrumTrack | undefined;
    if (track && track.kind === "drum") {
      this.snapshot();
      track.steps = new Array(this.length).fill(false);
      this.changed();
    }
  }

  updateSynth(id: string, patch: Partial<SynthParams>): void {
    const track = this.trackById(id);
    if (!track || track.kind !== "instrument") return;
    this.snapshot();
    track.params = { ...track.params, ...patch };
    this.changed();
  }

  /**
   * Применяет пользовательский пресет к дорожке одним шагом истории.
   * Возвращает предупреждение, если пресет применён не полностью.
   */
  applyTrackPreset(id: string, preset: TrackPreset): string | null {
    const track = this.trackById(id);
    if (!track) return "Дорожка не найдена";
    if (track.kind !== preset.kind) return "Пресет предназначен для другого типа дорожки";

    this.snapshot();
    track.volume = preset.volume;
    track.pan = preset.pan;
    track.effects = JSON.parse(JSON.stringify(preset.effects)) as TrackEffects;

    let warning: string | null = null;
    if (track.kind === "instrument" && preset.kind === "instrument") {
      track.params = { ...track.params, ...preset.params };
    } else if (track.kind === "drum" && preset.kind === "drum") {
      track.voice = preset.voice;
    } else if (track.kind === "sampler" && preset.kind === "sampler") {
      if (!preset.sampleId) {
        warning = "В пресете нет сэмпла — сэмпл не изменён";
      } else if (hasSample(preset.sampleId)) {
        track.sampleId = preset.sampleId;
        track.sampleName = preset.sampleName;
      } else {
        warning = "Сэмпл пресета не загружен в текущий проект — сэмпл не изменён";
      }
    } else if (track.kind === "beat" && preset.kind === "beat") {
      if (!preset.sampleId) {
        warning = "В пресете нет бита — бит не изменён";
      } else if (hasSample(preset.sampleId)) {
        track.sampleId = preset.sampleId;
        track.sampleName = preset.sampleName;
        track.loop = preset.loop;
        track.startStep = preset.startStep;
      } else {
        warning = "Бит пресета не загружен в текущий проект — бит не изменён";
      }
    }

    this.changed();
    return warning;
  }

  updateTrackEffects(id: string, patch: Partial<TrackEffects>): void {
    const track = this.trackById(id);
    if (!track) return;
    this.snapshot();
    track.effects = { ...track.effects, ...patch } as TrackEffects;
    this.changed();
  }

  /** Назначает или снимает VST3-вставку дорожки. */
  setTrackVst(id: string, vst: VstSlot | null): void {
    const track = this.trackById(id);
    if (!track) return;
    this.snapshot();
    track.vst = vst;
    this.changed();
    this.onVstChange?.();
  }

  /** Меняет один нормализованный параметр VST3 (0..1). */
  setTrackVstParam(id: string, paramId: string, value: number): void {
    const track = this.trackById(id);
    if (!track?.vst) return;
    this.snapshot();
    track.vst.params[paramId] = Math.min(1, Math.max(0, value));
    this.changed();
    this.onVstChange?.();
  }

  /** Выбирает пресет/программу плагина. */
  setTrackVstProgram(id: string, program: VstSlot["program"]): void {
    const track = this.trackById(id);
    if (!track?.vst) return;
    this.snapshot();
    track.vst.program = program;
    this.changed();
    this.onVstChange?.();
  }

  /** Включает или выключает VST3-вставку без удаления настроек. */
  setTrackVstEnabled(id: string, enabled: boolean): void {
    const track = this.trackById(id);
    if (!track?.vst) return;
    this.snapshot();
    track.vst.enabled = enabled;
    this.changed();
    this.onVstChange?.();
  }

  /** Сохраняет бинарное состояние плагина (Base64) в проект. */
  setTrackVstState(id: string, state: string): void {
    const track = this.trackById(id);
    if (!track?.vst) return;
    this.snapshot();
    track.vst.state = state;
    this.changed();
    this.onVstChange?.();
  }

  // --- VST3 на мастер-шине ---

  /** Назначает или снимает VST3-эффект на мастер-шине. */
  setMasterVst(vst: VstSlot | null): void {
    this.snapshot();
    this.project.masterVst = vst;
    this.changed();
    this.onVstChange?.();
  }

  /** Меняет один нормализованный параметр мастер-VST (0..1). */
  setMasterVstParam(paramId: string, value: number): void {
    const vst = this.project.masterVst;
    if (!vst) return;
    this.snapshot();
    vst.params[paramId] = Math.min(1, Math.max(0, value));
    this.changed();
    this.onVstChange?.();
  }

  /** Выбирает пресет/программу мастер-VST. */
  setMasterVstProgram(program: VstSlot["program"]): void {
    const vst = this.project.masterVst;
    if (!vst) return;
    this.snapshot();
    vst.program = program;
    this.changed();
    this.onVstChange?.();
  }

  /** Включает или выключает мастер-VST без удаления настроек. */
  setMasterVstEnabled(enabled: boolean): void {
    const vst = this.project.masterVst;
    if (!vst) return;
    this.snapshot();
    vst.enabled = enabled;
    this.changed();
    this.onVstChange?.();
  }

  /** Сохраняет бинарное состояние мастер-VST (Base64) в проект. */
  setMasterVstState(state: string): void {
    const vst = this.project.masterVst;
    if (!vst) return;
    this.snapshot();
    vst.state = state;
    this.changed();
    this.onVstChange?.();
  }

  // --- Групповые шины ---

  groupById(groupId: string): GroupBus | undefined {
    return this.project.groups.find((group) => group.id === groupId);
  }

  /** Создаёт новую групповую шину и возвращает её ID. */
  addGroup(): string {
    const index = this.project.groups.length + 1;
    let name = `Группа ${index}`;
    let suffix = index;
    while (this.project.groups.some((group) => group.name === name)) {
      suffix += 1;
      name = `Группа ${suffix}`;
    }
    const group: GroupBus = {
      id: makeId(),
      name,
      color: TRACK_COLORS[this.project.groups.length % TRACK_COLORS.length] ?? "#4dc9ff",
      parentId: null,
      volume: 0.8,
      pan: 0,
      mute: false,
      vst: null,
    };
    this.snapshot();
    this.project.groups.push(group);
    this.changed();
    return group.id;
  }

  removeGroup(groupId: string): void {
    const index = this.project.groups.findIndex((group) => group.id === groupId);
    if (index < 0) return;
    this.snapshot();
    this.project.groups.splice(index, 1);
    for (const group of this.project.groups) {
      if (group.parentId === groupId) group.parentId = null;
    }
    for (const pattern of this.project.patterns) {
      for (const track of pattern.tracks) {
        if (track.groupId === groupId) track.groupId = null;
      }
    }
    this.changed();
    this.onVstChange?.();
  }

  /**
   * Назначает родительскую группу (вложенность) или null — напрямую в мастер.
   * Циклы (группа внутри себя или своих потомков) отклоняются.
   */
  setGroupParent(groupId: string, parentId: string | null): void {
    const group = this.groupById(groupId);
    if (!group) return;
    let nextParent: string | null = null;
    if (parentId && parentId !== groupId && this.groupById(parentId)) {
      let cursor: string | null = parentId;
      const seen = new Set<string>();
      while (cursor) {
        if (cursor === groupId) return; // цикл
        if (seen.has(cursor)) return;
        seen.add(cursor);
        cursor = this.groupById(cursor)?.parentId ?? null;
      }
      nextParent = parentId;
    }
    if (group.parentId === nextParent) return;
    this.snapshot();
    group.parentId = nextParent;
    this.changed();
    this.onVstChange?.();
  }

  setGroupVolume(groupId: string, volume: number): void {
    const group = this.groupById(groupId);
    if (!group) return;
    this.snapshot();
    group.volume = Math.min(1, Math.max(0, volume));
    this.changed();
  }

  setGroupPan(groupId: string, pan: number): void {
    const group = this.groupById(groupId);
    if (!group) return;
    this.snapshot();
    group.pan = Math.min(1, Math.max(-1, pan));
    this.changed();
  }

  toggleGroupMute(groupId: string): void {
    const group = this.groupById(groupId);
    if (!group) return;
    this.snapshot();
    group.mute = !group.mute;
    this.changed();
  }

  /** Маршрутизирует дорожку в группу (groupId = null — напрямую в мастер). */
  setTrackGroup(trackId: string, groupId: string | null): void {
    const track = this.trackById(trackId);
    if (!track) return;
    this.snapshot();
    track.groupId = groupId && this.groupById(groupId) ? groupId : null;
    this.changed();
    this.onVstChange?.();
  }

  setGroupVst(groupId: string, vst: VstSlot | null): void {
    const group = this.groupById(groupId);
    if (!group) return;
    this.snapshot();
    group.vst = vst;
    this.changed();
    this.onVstChange?.();
  }

  setGroupVstParam(groupId: string, paramId: string, value: number): void {
    const vst = this.groupById(groupId)?.vst;
    if (!vst) return;
    this.snapshot();
    vst.params[paramId] = Math.min(1, Math.max(0, value));
    this.changed();
    this.onVstChange?.();
  }

  setGroupVstProgram(groupId: string, program: VstSlot["program"]): void {
    const vst = this.groupById(groupId)?.vst;
    if (!vst) return;
    this.snapshot();
    vst.program = program;
    this.changed();
    this.onVstChange?.();
  }

  setGroupVstEnabled(groupId: string, enabled: boolean): void {
    const vst = this.groupById(groupId)?.vst;
    if (!vst) return;
    this.snapshot();
    vst.enabled = enabled;
    this.changed();
    this.onVstChange?.();
  }

  setGroupVstState(groupId: string, state: string): void {
    const vst = this.groupById(groupId)?.vst;
    if (!vst) return;
    this.snapshot();
    vst.state = state;
    this.changed();
    this.onVstChange?.();
  }

  // --- Библиотека VST3-пресетов проекта ---

  vstPresetById(presetId: string): VstPreset | undefined {
    return this.project.vstPresets.find((preset) => preset.id === presetId);
  }

  /** Сохраняет снимок текущего слота VST3 в библиотеку проекта. */
  saveVstPreset(name: string, slot: VstSlot, stateOverride?: string): VstPreset | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const uniqueName = uniqueVstPresetName(
      this.project.vstPresets,
      vstPresetPluginKey(slot),
      trimmed
    );
    const preset: VstPreset = {
      id: makeId(),
      name: uniqueName,
      format: slot.format,
      path: slot.path,
      classId: slot.classId,
      pluginName: slot.name,
      program: slot.program ? { ...slot.program } : null,
      params: { ...slot.params },
      state: stateOverride ?? slot.state,
      favorite: false,
    };
    this.snapshot();
    this.project.vstPresets.push(preset);
    this.changed();
    return preset;
  }

  /**
   * Переименовывает пресет в библиотеке проекта.
   * Пустое имя отклоняется; совпадение имени у того же плагина получает суффикс.
   */
  renameVstPreset(presetId: string, name: string): VstPreset | null {
    const preset = this.vstPresetById(presetId);
    if (!preset) return null;
    const trimmed = name.trim();
    if (!trimmed) return null;
    const uniqueName = uniqueVstPresetName(
      this.project.vstPresets,
      vstPresetPluginKey(preset),
      trimmed,
      presetId
    );
    if (preset.name === uniqueName) return preset;
    this.snapshot();
    preset.name = uniqueName;
    this.changed();
    return preset;
  }

  /**
   * Создаёт независимую копию пресета с новым id и уникальным именем
   * (при совпадении имени у того же плагина — суффикс « (2)»).
   */
  duplicateVstPreset(presetId: string): VstPreset | null {
    const preset = this.vstPresetById(presetId);
    if (!preset) return null;
    const uniqueName = uniqueVstPresetName(
      this.project.vstPresets,
      vstPresetPluginKey(preset),
      preset.name
    );
    const copy: VstPreset = {
      ...preset,
      id: makeId(),
      name: uniqueName,
      program: preset.program ? { ...preset.program } : null,
      params: { ...preset.params },
    };
    this.snapshot();
    this.project.vstPresets.push(copy);
    this.changed();
    return copy;
  }

  /** Переключает пометку «избранное» у пресета проекта. */
  toggleVstPresetFavorite(presetId: string): VstPreset | null {
    const preset = this.vstPresetById(presetId);
    if (!preset) return null;
    this.snapshot();
    preset.favorite = !preset.favorite;
    this.changed();
    return preset;
  }

  /** Обновляет параметры/программу/состояние пресета из текущего слота VST3. */
  updateVstPresetFromSlot(presetId: string, slot: VstSlot, stateOverride?: string): string | null {
    const preset = this.vstPresetById(presetId);
    if (!preset) return "Пресет не найден";
    if (!sameVstPlugin(slot, preset)) {
      return `Пресет создан для другого плагина (${preset.pluginName})`;
    }
    this.snapshot();
    preset.pluginName = slot.name;
    preset.program = slot.program ? { ...slot.program } : null;
    preset.params = { ...slot.params };
    preset.state = stateOverride ?? slot.state;
    this.changed();
    return null;
  }

  /** Применяет пресет из библиотеки к слоту VST3 (только для его плагина). */
  applyVstPreset(presetId: string, target: VstSlotTarget): string | null {
    const preset = this.vstPresetById(presetId);
    if (!preset) return "Пресет не найден";
    const slot: VstSlot | null =
      target === "master"
        ? this.project.masterVst
        : "groupId" in target
          ? (this.groupById(target.groupId)?.vst ?? null)
          : (this.trackById(target.trackId)?.vst ?? null);
    if (!slot) return "VST3-слот не найден";
    if (!sameVstPlugin(slot, preset)) {
      return `Пресет создан для другого плагина (${preset.pluginName})`;
    }
    this.snapshot();
    slot.program = preset.program ? { ...preset.program } : null;
    slot.params = { ...preset.params };
    slot.state = preset.state;
    this.changed();
    this.onVstChange?.();
    return null;
  }

  deleteVstPreset(presetId: string): void {
    const index = this.project.vstPresets.findIndex((preset) => preset.id === presetId);
    if (index < 0) return;
    this.snapshot();
    this.project.vstPresets.splice(index, 1);
    this.changed();
  }

  /** Удаляет все VST-пресеты проекта и возвращает их количество. */
  clearVstPresets(): number {
    const count = this.project.vstPresets.length;
    if (count === 0) return 0;
    this.snapshot();
    this.project.vstPresets.splice(0, count);
    this.changed();
    return count;
  }

  /**
   * Добавляет пресеты из импортированного файла в библиотеку проекта.
   * Записи с уже существующим id (в проекте или в этом же файле) пропускаются.
   */
  importVstPresets(presets: VstPreset[]): { imported: number; skipped: number } {
    const seen = new Set(this.project.vstPresets.map((preset) => preset.id));
    const toAdd: VstPreset[] = [];
    let skipped = 0;
    for (const preset of presets) {
      if (seen.has(preset.id)) {
        skipped++;
        continue;
      }
      seen.add(preset.id);
      toAdd.push({
        ...preset,
        program: preset.program ? { ...preset.program } : null,
        params: { ...preset.params },
      });
    }
    if (toAdd.length > 0) {
      this.snapshot();
      this.project.vstPresets.push(...toAdd);
      this.changed();
    }
    return { imported: toAdd.length, skipped };
  }

  addNote(id: string, note: Note): void {
    const track = this.trackById(id);
    if (!track || (track.kind !== "instrument" && track.kind !== "sampler")) return;
    this.snapshot();
    track.notes.push(note);
    this.changed();
  }

  updateNote(id: string, index: number, patch: Partial<Note>): void {
    const track = this.trackById(id);
    if (!track || (track.kind !== "instrument" && track.kind !== "sampler")) return;
    if (!track.notes[index]) return;
    this.snapshot();
    Object.assign(track.notes[index], patch);
    this.changed();
  }

  removeNote(id: string, index: number): void {
    const track = this.trackById(id);
    if (!track || (track.kind !== "instrument" && track.kind !== "sampler")) return;
    this.snapshot();
    track.notes.splice(index, 1);
    this.changed();
  }

  clearNotes(id: string): void {
    const track = this.trackById(id);
    if (track && (track.kind === "instrument" || track.kind === "sampler")) {
      this.snapshot();
      track.notes = [];
      this.changed();
    }
  }

  setDrawLength(length: number): void {
    this.drawLength = length;
    this.changed();
  }

  /**
   * Сериализация для сохранения в файл.
   * Собирает Base64 всех используемых сэмплов, пакует их в project.samples
   * и сжимает результат в ZIP-архив.
   */
  toArchive(): Uint8Array {
    const samplesData: Record<string, string> = {};
    for (const id of collectProjectSampleIds(this.project)) {
      const b64 = getSampleBase64(id);
      if (b64) samplesData[id] = b64;
    }

    const projectToSave = {
      ...this.project,
      samples: samplesData,
    };

    const json = JSON.stringify(projectToSave);
    return packProjectToZip(json);
  }

  // --- Паттерны ---

  switchPattern(patternId: string): void {
    if (this.project.patterns.some((p) => p.id === patternId)) {
      this.project.activePatternId = patternId;
      this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
      this.changed();
    }
  }

  addPattern(): void {
    this.snapshot();
    const newId = makeId();
    this.project.patterns.push({
      id: newId,
      name: `Паттерн ${this.project.patterns.length + 1}`,
      length: 16,
      tracks: [makeDrumTrack("Кик", "kick", 16, TRACK_COLORS[0] as string)],
    });
    this.switchPattern(newId);
  }

  removePattern(patternId: string): void {
    if (this.project.patterns.length <= 1) return;
    const index = this.project.patterns.findIndex((p) => p.id === patternId);
    if (index === -1) return;
    this.snapshot();
    this.project.patterns.splice(index, 1);
    for (const scene of this.project.scenes) {
      scene.sequence = scene.sequence.filter((id) => id !== patternId);
    }
    if (this.project.activePatternId === patternId) {
      this.project.activePatternId = this.project.patterns[0]!.id;
      this.selectedTrackId = this.activePattern.tracks[0]?.id ?? "";
    }
    this.changed();
  }

  // --- Сцены ---

  switchScene(sceneId: string): void {
    if (this.project.scenes.some((s) => s.id === sceneId)) {
      this.project.activeSceneId = sceneId;
      this.changed();
    }
  }

  addScene(): void {
    this.snapshot();
    const newId = makeId();
    this.project.scenes.push({
      id: newId,
      name: `Сцена ${this.project.scenes.length + 1}`,
      sequence: [this.project.activePatternId],
    });
    this.switchScene(newId);
  }

  // --- Автоматизация ---

  addAutomationPoint(trackId: string, param: AutomationParam, step: number, value: number): void {
    const track = this.trackById(trackId);
    if (!track) return;
    if (!track.automation[param]) track.automation[param] = [];
    const list = track.automation[param]!;
    const existingIndex = list.findIndex((p) => p.step === step);
    if (existingIndex === -1 || list[existingIndex].value !== value) {
      this.snapshot();
    }
    if (existingIndex !== -1) {
      list[existingIndex].value = Math.min(1, Math.max(0, value));
    } else {
      list.push({ step, value: Math.min(1, Math.max(0, value)) });
    }
    list.sort((a, b) => a.step - b.step);
    this.changed();
  }

  removeAutomationPoint(trackId: string, param: AutomationParam, step: number): void {
    const track = this.trackById(trackId);
    if (!track || !track.automation[param]) return;
    if (!track.automation[param]!.some((p) => p.step === step)) return;
    this.snapshot();
    track.automation[param] = track.automation[param]!.filter((p) => p.step !== step);
    this.changed();
  }

  clearAutomation(trackId: string, param: AutomationParam): void {
    const track = this.trackById(trackId);
    if (!track) return;
    this.snapshot();
    track.automation[param] = [];
    this.changed();
  }
}

function sameVstPlugin(
  slot: Pick<VstSlot, "format" | "path" | "classId">,
  preset: Pick<VstPreset, "format" | "path" | "classId">
): boolean {
  return vstPresetPluginKey(slot) === vstPresetPluginKey(preset);
}

function vstPresetPluginKey(item: { format: string; path: string; classId: string }): string {
  return `${item.format}|${item.path.toLowerCase()}|${item.classId.toLowerCase()}`;
}

function uniqueVstPresetName(
  presets: readonly VstPreset[],
  pluginKey: string,
  requested: string,
  excludeId?: string
): string {
  let uniqueName = requested;
  let suffix = 2;
  while (
    presets.some(
      (preset) =>
        preset.id !== excludeId &&
        preset.name.toLowerCase() === uniqueName.toLowerCase() &&
        vstPresetPluginKey(preset) === pluginKey
    )
  ) {
    uniqueName = `${requested} (${suffix})`;
    suffix += 1;
  }
  return uniqueName;
}

function voiceName(voice: DrumVoice): string {
  const found = {
    kick: "Кик",
    snare: "Снейр",
    clap: "Хлопок",
    hihat: "Хэт",
    openhat: "Открытый хэт",
    tom: "Том",
    rim: "Рим",
    cowbell: "Ковбел",
  } as Record<DrumVoice, string>;
  return found[voice];
}

function loadSaved(): Project | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const result = parseProject(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export const store = new Store();
export { emptyProject };
