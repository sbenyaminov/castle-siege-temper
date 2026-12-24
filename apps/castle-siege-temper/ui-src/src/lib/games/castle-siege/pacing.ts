/**
 * Castle Siege pacing: ONE place to tweak the rhythm of a match. Every beat derives from ACTION_BEAT_MS, and both the
 * authoritative server (turn start times, AI fire time) and the client choreography (camera, announcements) read it:
 *
 *   shot lands → POST_SHOT_DELAY → [effect departs → BETWEEN_EVENTS]* → [effect arrives → BETWEEN_EVENTS]*
 *   → camera glides to the next shooter, whose turn clock starts → (AI only) AI_FIRE_DELAY → AI shoots
 *
 * Pure constants and pure functions only (shared by the Durable Object, Vercel and the browser).
 */

/** The basic beat between two things happening on screen. */
export const ACTION_BEAT_MS = 2_000;

export const GAME_PACING = {
  ACTION_BEAT_MS,
  /** After a shot lands (hit or miss), before anything else happens. */
  POST_SHOT_DELAY_MS: ACTION_BEAT_MS,
  /** The AI waits this long into its turn before it fires. */
  AI_FIRE_DELAY_MS: ACTION_BEAT_MS,
  /** Pause after each effect announcement before the next event (next announcement or the camera move). */
  BETWEEN_EVENTS_MS: ACTION_BEAT_MS,
  /** Center-camera arrival showcase: title, 1-line explainer, animation and sound. */
  EFFECT_ENTER_MS: 4_800,
  /** A hit River Dragon's retaliation flight (his departure), before the next beat. */
  DRAGON_RETALIATION_MS: 2_800,
  /** Center-camera departure beat. */
  EFFECT_EXIT_MS: 2_200,
  /** Turn length. */
  TURN_MS: 60_000,
  /** The turn timer turns pulsing red at this many seconds left. */
  TURN_WARNING_S: 10,
} as const;

export type GamePacing = typeof GAME_PACING;

/**
 * Match-start run: the wind announcement (when wind is on) → BETWEEN_EVENTS → the opening effect's showcase run (each
 * followed by BETWEEN_EVENTS) → camera glides to the first shooter. effectRunMs = showcaseRunMs(0, arrivals).
 */
export function openingShowcaseMs(windOn: boolean, effectRunMs: number, p: GamePacing = GAME_PACING): number {
  return (windOn ? p.EFFECT_ENTER_MS + p.BETWEEN_EVENTS_MS : 0) + effectRunMs;
}

/** Server-side length of a run of effect showcases (each followed by BETWEEN_EVENTS_MS). */
export function showcaseRunMs(exits: number, arrivals: number, p: GamePacing = GAME_PACING): number {
  const n = exits + arrivals;
  if (n <= 0) return 0;
  return exits * p.EFFECT_EXIT_MS + arrivals * p.EFFECT_ENTER_MS + n * p.BETWEEN_EVENTS_MS;
}

export type ShowcaseStep = { readonly mode: "in" | "out" };
export type ShowcaseSlot = { readonly index: number; readonly startMs: number; readonly endMs: number };

/**
 * The choreography timeline the client plays (and the server waits for): ONE showcase at a time, in queue order, each
 * followed by a BETWEEN_EVENTS beat before the next step (the next showcase, or finally the camera glide). Returns each
 * step's [start, end) and the total, which equals showcaseRunMs for the same steps.
 */
export function showcaseTimeline(steps: readonly ShowcaseStep[], p: GamePacing = GAME_PACING): { readonly slots: readonly ShowcaseSlot[]; readonly totalMs: number } {
  const slots: ShowcaseSlot[] = [];
  let t = 0;
  steps.forEach((s, index) => {
    const dur = s.mode === "in" ? p.EFFECT_ENTER_MS : p.EFFECT_EXIT_MS;
    slots.push({ index, startMs: t, endMs: t + dur });
    t += dur + p.BETWEEN_EVENTS_MS;
  });
  return { slots, totalMs: t };
}
