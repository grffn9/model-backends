import { EFFORTS } from "./types.ts";
import type { Backend, Effort } from "./types.ts";

/**
 * The effort a call ran at: the level it was sent with; "default" when its model has levels but
 * was sent none, so it ran at a default the provider doesn't name; or "no-setting" when its model
 * has no effort setting.
 */
export type CallEffort = Effort | "default" | "no-setting";

/** Where a model id names its effort level, as in agy's "gemini-3.8-flash-{effort}". */
export const EFFORT_SLOT = "{effort}";

/**
 * The level a backend accepts closest to the one wanted. Halfway between two, the cheaper one
 * wins. Undefined when the backend takes no effort setting.
 */
export function nearestEffort(backend: Backend, wanted: Effort): Effort | undefined {
  const target = EFFORTS.indexOf(wanted);
  let best = backend.efforts[0];
  for (const level of backend.efforts) {
    const distance = Math.abs(EFFORTS.indexOf(level) - target);
    if (best === undefined || distance < Math.abs(EFFORTS.indexOf(best) - target)) best = level;
  }
  return best;
}

/**
 * The model id to request, and the effort still to send as a setting. A model id with an
 * {effort} slot carries the level itself, so nothing is left to send; with no effort asked
 * for, the slot gets the accepted level nearest "low".
 */
export function applyEffort(
  backend: Backend,
  effort: Effort | undefined,
): { model: string; effort?: Effort } {
  if (!backend.model.includes(EFFORT_SLOT)) {
    return effort ? { model: backend.model, effort } : { model: backend.model };
  }
  const level = effort ?? (nearestEffort(backend, "low") as Effort);
  return { model: backend.model.replaceAll(EFFORT_SLOT, level) };
}

/** What to record as a call's effort, from the effort its adapter was given (see CallEffort). */
export function callEffort(backend: Backend, sent: Effort | undefined): CallEffort {
  if (sent) return sent;
  if (!backend.efforts.length) return "no-setting";
  // A slot always names a level: applyEffort fills it with this one when none is asked for.
  if (backend.model.includes(EFFORT_SLOT)) return nearestEffort(backend, "low") as Effort;
  return "default";
}
