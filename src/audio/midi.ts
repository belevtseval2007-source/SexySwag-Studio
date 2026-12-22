import { Midi } from "@tonejs/midi";
import type { DrumVoice, Project, Track } from "../types";
import { makeInstrumentTrack, makeDrumTrack, TRACK_COLORS } from "../types";
import { store } from "../state";

// Карта соответствия MIDI-нот и ваших барабанов (GM Drum Map, канал 10)
const DRUM_MAP: Record<number, DrumVoice> = {
  36: "kick",
  38: "snare",
  39: "clap",
  42: "hihat",
  46: "openhat",
  45: "tom",
  37: "rim",
  56: "cowbell",
};

/**
 * Экспортирует текущий активный паттерн в MIDI-файл.
 */
export function exportProjectToMidi(project: Project): Uint8Array {
  const midi = new Midi();
  midi.header.setTempo(project.bpm);

  const pattern =
    project.patterns.find((p) => p.id === project.activePatternId) || project.patterns[0];
  if (!pattern) return new Uint8Array();

  // Шаги в MIDI-время (в секундах). Один шаг = 1/16 ноты.
  const stepDuration = 60 / project.bpm / 4;

  for (const track of pattern.tracks) {
    if (track.kind === "drum") {
      const midiTrack = midi.addTrack();
      midiTrack.name = track.name;
      // В MIDI канал 10 (индекс 9) зарезервирован для ударных
      midiTrack.channel = 9;

      for (let step = 0; step < pattern.length; step++) {
        if (track.steps[step]) {
          // Ищем MIDI-ноту для этого барабана (по умолчанию 36 - Kick)
          let noteNum = 36;
          for (const [num, voice] of Object.entries(DRUM_MAP)) {
            if (voice === track.voice) noteNum = Number(num);
          }

          midiTrack.addNote({
            midi: noteNum,
            time: step * stepDuration,
            duration: stepDuration * 0.5, // Короткий удар
            velocity: track.volume, // Используем громкость дорожки как velocity
          });
        }
      }
    } else if (track.kind === "instrument" || track.kind === "sampler") {
      // Синтезаторы и Сэмплеры
      const midiTrack = midi.addTrack();
      midiTrack.name = track.name;

      for (const note of track.notes) {
        midiTrack.addNote({
          midi: note.pitch,
          time: note.step * stepDuration,
          duration: note.length * stepDuration,
          velocity: note.velocity,
        });
      }
    }
  }

  return midi.toArray();
}

/**
 * Импортирует MIDI-файл и добавляет новые дорожки в активный паттерн.
 */
export function importMidiToProject(bytes: ArrayBuffer): { tracks: Track[]; bpm: number } | null {
  try {
    const midi = new Midi(bytes);
    const newTracks: Track[] = [];

    // Пытаемся угадать BPM из MIDI (если есть)
    const bpm = midi.header.tempos.length > 0 ? midi.header.tempos[0].bpm : store.project.bpm;
    const stepDuration = 60 / bpm / 4;

    for (const midiTrack of midi.tracks) {
      // Если это канал 10 (ударные), создаем барабанную дорожку
      if (midiTrack.channel === 9) {
        const track = makeDrumTrack(
          midiTrack.name || "Ударные",
          "kick",
          store.length,
          TRACK_COLORS[Math.floor(Math.random() * TRACK_COLORS.length)] as string
        );

        for (const note of midiTrack.notes) {
          const step = Math.round(note.time / stepDuration);
          const voice = DRUM_MAP[note.midi];

          if (voice && step >= 0 && step < store.length) {
            track.voice = voice;
            track.steps[step] = true;
          }
        }
        newTracks.push(track);
      } else {
        // Обычная мелодия - делаем синтезатор
        const track = makeInstrumentTrack(
          midiTrack.name || "Импорт",
          TRACK_COLORS[Math.floor(Math.random() * TRACK_COLORS.length)] as string
        );

        for (const note of midiTrack.notes) {
          const step = Math.round(note.time / stepDuration);
          const length = Math.max(1, Math.round(note.duration / stepDuration));

          if (step >= 0 && step < store.length) {
            track.notes.push({
              step,
              pitch: note.midi,
              length,
              velocity: note.velocity,
            });
          }
        }

        // Если нот не было, не добавляем пустую дорожку
        if (track.notes.length > 0) {
          newTracks.push(track);
        }
      }
    }

    return { tracks: newTracks, bpm };
  } catch (error) {
    console.error("Ошибка парсинга MIDI:", error);
    return null;
  }
}
