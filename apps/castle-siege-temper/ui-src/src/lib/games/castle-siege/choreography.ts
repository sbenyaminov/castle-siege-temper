/**
 * Castle Siege client choreography rules, as pure functions (shared by the renderer, the arena and the tests):
 *  - canAimNow: the ONE authoritative gate for showing the aim ring, starting an aim drag and firing.
 *  - shooterCamX: where the camera parks for the active shooter (Team A: far left edge, Team B: far right edge).
 *  - announcementItems / reconcileAnnouncements: every effect change (global effects AND each team's Arcane Mist)
 *    becomes a center-camera showcase, departures first, then arrivals, one action at a time.
 */
import { effectTransitions, type EffectView, type GlobalEffectKind, type TeamId } from "./world-map";

export type AnnounceKind = GlobalEffectKind | "mist" | "wind";
export type AnnounceMode = "in" | "out";
export type ShowItem = { readonly kind: AnnounceKind; readonly mode: AnnounceMode; readonly team: TeamId | null };

/** Everything the aim gate looks at (a subset of the renderer's live model). */
export type AimGateState = {
  readonly myTeam: TeamId | null;
  readonly myTurn: boolean;
  readonly phase: string;
  readonly flight: unknown;
  readonly retaliation: unknown;
  readonly showcase: unknown;
  readonly showQueue: readonly unknown[];
  readonly showDelay: number;
  readonly camHold: number;
  /** Local ms when the server's turn clock starts (turn.startedAt in local time); null = unknown / already started. */
  readonly turnStartsAtLocal?: number | null;
};

/**
 * True ONLY when the local player may aim and shoot right now: it is their turn, nothing is flying, no dragon
 * retaliation, no announcement playing or queued (nor the beat before one), the post-shot / post-announcement pause is
 * over, and the server's turn clock has started. Everything else is downtime: no ring, no drag, no shot.
 */
export function canAimNow(g: AimGateState, localNow?: number): boolean {
  if (g.myTeam === null || !g.myTurn) return false;
  if (g.phase !== "aim") return false;
  if (g.flight !== null || g.retaliation !== null) return false;
  if (g.showcase !== null || g.showQueue.length > 0 || g.showDelay > 0) return false;
  if (g.camHold > 0) return false;
  if (localNow !== undefined && g.turnStartsAtLocal !== undefined && g.turnStartsAtLocal !== null && localNow < g.turnStartsAtLocal) return false;
  return true;
}

/** Camera x for the active shooter: Team A slides all the way to the far left edge, Team B to the far right edge. */
export function shooterCamX(team: TeamId, maxCam: number): number {
  return team === "A" ? 0 : Math.max(0, maxCam);
}

/**
 * Showcase items for one state change: every departure (global effect or a team's mist), then every arrival.
 * skipDragonExit: the dragon already left through his retaliation flight (no separate departure beat).
 */
export function announcementItems(prev: EffectView, next: EffectView, skipDragonExit = false): ShowItem[] {
  const tr = effectTransitions(prev, next);
  const items: ShowItem[] = [];
  for (const e of tr.exits) {
    if (e.kind === "dragon" && skipDragonExit) continue;
    items.push({ kind: e.kind, mode: "out", team: e.kind === "mist" ? e.team : null });
  }
  for (const e of tr.arrivals) items.push({ kind: e.kind, mode: "in", team: e.kind === "mist" ? e.team : null });
  return items;
}

/**
 * Safety net: the DRAWN Arcane Mist must never differ from the state without an announcement. Returns the mist
 * showcases needed to bring the drawn mist in line (nothing when a matching item is already playing or queued).
 */
export function reconcileMist(
  drawn: Readonly<Record<TeamId, boolean>>,
  next: EffectView,
  pending: readonly ShowItem[],
): ShowItem[] {
  const out: ShowItem[] = [];
  for (const t of ["A", "B"] as const) {
    const want = next.arcaneMist[t].activeTurnsLeft > 0;
    if (want === drawn[t]) continue;
    const mode: AnnounceMode = want ? "in" : "out";
    if (pending.some((p) => p.kind === "mist" && p.team === t && p.mode === mode)) continue;
    out.push({ kind: "mist", mode, team: t });
  }
  // Departures before arrivals.
  return [...out.filter((i) => i.mode === "out"), ...out.filter((i) => i.mode === "in")];
}
