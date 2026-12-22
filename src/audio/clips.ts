// Вспомогательные операции с клипами аудиодорожек.
import type { AudioClip } from "../types";

/** Перекрывается ли диапазон [startStep, startStep + lengthSteps) с клипами дорожки. */
export function overlapsExistingClip(
  clips: readonly Pick<AudioClip, "startStep" | "lengthSteps">[],
  startStep: number,
  lengthSteps: number
): boolean {
  const start = startStep;
  const end = startStep + lengthSteps;
  return clips.some(
    (clip) => clip.startStep < end - 1e-6 && clip.startStep + clip.lengthSteps > start + 1e-6
  );
}
