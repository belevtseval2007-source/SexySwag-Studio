// Хранилище состояния проекта. Простое: один объект + подписчики + автосохранение в localStorage.
import {
  LENGTHS,
  MAX_BPM,
  MIN_BPM,
  TRACK_COLORS,
  demoProject,
  emptyProject,
  makeDrumTrack,
  makeInstrumentTrack,
  sanitizeProject,
  type DrumTrack,
  type DrumVoice,
  type InstrumentTrack,
  type Note,
  type Project,
  type SynthParams,
  type Track,
} from './types';

const STORAGE_KEY = 'sexyswag:autosave';

type Listener = () => void;

/** Утилита для типового сужения вида дорожки в обработчиках. */
export function isInstrument(track: Track | null | undefined): track is InstrumentTrack {
  return !!track && track.kind === 'instrument';
}

export class Store {
  project: Project;
  selectedTrackId: string;
  /** Длительность ноты при рисовании в piano roll, в шагах. */
  drawLength = 1;

  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.project = loadSaved() ?? demoProject();
    this.selectedTrackId = this.project.tracks[0]?.id ?? '';
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Любое изменение проходит через этот метод: уведомляем UI и откладываем автосохранение. */
  private changed(): void {
    for (const listener of this.listeners) listener();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.project));
      } catch {
        // Переполнение хранилища не должно ломать работу.
      }
    }, 600);
  }

  get tracks(): Track[] {
    return this.project.tracks;
  }

  get length(): number {
    return this.project.length;
  }

  trackById(id: string): Track | undefined {
    return this.project.tracks.find((track) => track.id === id);
  }

  get selectedTrack(): Track | undefined {
    return this.trackById(this.selectedTrackId);
  }

  select(id: string): void {
    this.selectedTrackId = id;
    this.changed();
  }

  replaceProject(project: Project): void {
    this.project = project;
    this.selectedTrackId = project.tracks[0]?.id ?? '';
    this.changed();
  }

  setBpm(bpm: number): void {
    this.project.bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(bpm)));
    this.changed();
  }

  setLength(length: number): void {
    if (!LENGTHS.includes(length as (typeof LENGTHS)[number])) return;
    const old = this.project.length;
    this.project.length = length;
    for (const track of this.project.tracks) {
      if (track.kind === 'drum') {
        const steps = new Array<boolean>(length).fill(false);
        for (let i = 0; i < Math.min(old, length); i++) steps[i] = track.steps[i] ?? false;
        track.steps = steps;
      } else {
        track.notes = track.notes.filter((note) => note.step < length);
      }
    }
    this.changed();
  }

  setSwing(swing: number): void {
    this.project.swing = Math.min(0.5, Math.max(0, swing));
    this.changed();
  }

  setMaster(master: number): void {
    this.project.master = Math.min(1, Math.max(0, master));
    this.changed();
  }

  setName(name: string): void {
    this.project.name = name;
    this.changed();
  }

  addDrumTrack(voice: DrumVoice): void {
    const color = TRACK_COLORS[this.project.tracks.length % TRACK_COLORS.length] as string;
    const track = makeDrumTrack(voiceName(voice), voice, this.project.length, color);
    this.project.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
  }

  addInstrumentTrack(params?: Partial<SynthParams>): void {
    const color = TRACK_COLORS[this.project.tracks.length % TRACK_COLORS.length] as string;
    const track = makeInstrumentTrack(`Синт ${this.countInstruments() + 1}`, color, params);
    this.project.tracks.push(track);
    this.selectedTrackId = track.id;
    this.changed();
  }

  private countInstruments(): number {
    return this.project.tracks.filter((track) => track.kind === 'instrument').length;
  }

  removeTrack(id: string): void {
    const index = this.project.tracks.findIndex((track) => track.id === id);
    if (index === -1 || this.project.tracks.length <= 1) return;
    this.project.tracks.splice(index, 1);
    if (this.selectedTrackId === id) this.selectedTrackId = (this.project.tracks[0] as Track).id;
    this.changed();
  }

  moveTrack(id: string, direction: -1 | 1): void {
    const index = this.project.tracks.findIndex((track) => track.id === id);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= this.project.tracks.length) return;
    const [track] = this.project.tracks.splice(index, 1);
    if (track) this.project.tracks.splice(target, 0, track);
    this.changed();
  }

  updateTrack(id: string, patch: Partial<Track>): void {
    const track = this.trackById(id);
    if (!track) return;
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
    if (track && track.kind === 'drum') this.updateTrack(id, { voice } as Partial<Track>);
  }

  toggleStep(id: string, step: number): void {
    const track = this.trackById(id);
    if (!track || track.kind !== 'drum') return;
    track.steps[step] = !track.steps[step];
    this.changed();
  }

  clearTrackSteps(id: string): void {
    const track = this.trackById(id) as DrumTrack | undefined;
    if (track && track.kind === 'drum') {
      track.steps = new Array(this.project.length).fill(false);
      this.changed();
    }
  }

  updateSynth(id: string, patch: Partial<SynthParams>): void {
    const track = this.trackById(id);
    if (!track || track.kind !== 'instrument') return;
    track.params = { ...track.params, ...patch };
    this.changed();
  }

  addNote(id: string, note: Note): void {
    const track = this.trackById(id);
    if (!track || track.kind !== 'instrument') return;
    track.notes.push(note);
    this.changed();
  }

  updateNote(id: string, index: number, patch: Partial<Note>): void {
    const track = this.trackById(id);
    if (!track || track.kind !== 'instrument' || !track.notes[index]) return;
    Object.assign(track.notes[index], patch);
    this.changed();
  }

  removeNote(id: string, index: number): void {
    const track = this.trackById(id);
    if (!track || track.kind !== 'instrument') return;
    track.notes.splice(index, 1);
    this.changed();
  }

  clearNotes(id: string): void {
    const track = this.trackById(id);
    if (track && track.kind === 'instrument') {
      track.notes = [];
      this.changed();
    }
  }

  setDrawLength(length: number): void {
    this.drawLength = length;
    this.changed();
  }

  /** Сериализация для сохранения в файл. */
  toJSON(): string {
    return JSON.stringify(this.project, null, 2);
  }
}

function voiceName(voice: DrumVoice): string {
  const found = {
    kick: 'Кик',
    snare: 'Снейр',
    clap: 'Хлопок',
    hihat: 'Хэт',
    openhat: 'Открытый хэт',
    tom: 'Том',
    rim: 'Рим',
    cowbell: 'Ковбел',
  } as Record<DrumVoice, string>;
  return found[voice];
}

function loadSaved(): Project | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return sanitizeProject(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const store = new Store();
export { emptyProject };
