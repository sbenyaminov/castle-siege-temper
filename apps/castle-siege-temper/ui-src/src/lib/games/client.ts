import type { RoomState, ServerEvent, ShotRecord, TeamIdT } from "./castle-siege/protocol";
import type { WeaponId } from "./castle-siege/weapons";
import { buildWorld, type Point, type World } from "./castle-siege/world-map";

/**
 * Client-side view model for a Castle Siege room: a pure reducer over authoritative server events. The renderer
 * (canvas, coming with the approved sprites) only READS this; it never decides HP, turns or hits.
 *
 *   - Version gating: anything older than the state we already have is ignored (no flicker on reordered frames).
 *   - Shots: SHOT_RESOLVED queues an animation; the post-shot state is applied when the animation ends
 *     (or immediately if another snapshot supersedes it), so castle damage appears exactly on impact.
 *   - Reconnects: a single STATE_SNAPSHOT replaces everything. No history replay, no physics catch-up.
 */

export type ShotAnimation = { readonly shot: ShotRecord; readonly startedAtLocal: number; readonly after: RoomState };
export type RemoteAim = { readonly userId: string; readonly angleDeg: number; readonly power: number; readonly weapon: WeaponId; readonly atLocal: number };

export type ClientView = {
  readonly state: RoomState | null;
  readonly you: string | null;
  /** serverTime - localTime, for turn countdowns. */
  readonly serverOffsetMs: number;
  readonly animation: ShotAnimation | null;
  readonly remoteAim: RemoteAim | null;
  readonly lastError: Extract<ServerEvent, { type: "ERROR" }> | null;
};

export const initialView: ClientView = { state: null, you: null, serverOffsetMs: 0, animation: null, remoteAim: null, lastError: null };

/** Newest state the view knows about, including one waiting behind a shot animation. */
export const latestVersion = (v: ClientView): number => Math.max(v.state?.version ?? -1, v.animation?.after.version ?? -1);

export function applyServerEvent(v: ClientView, e: ServerEvent, localNow: number): ClientView {
  switch (e.type) {
    case "STATE_SNAPSHOT": {
      if (e.state.version < latestVersion(v) && e.reason !== "sync") return v;
      return {
        ...v,
        state: e.state,
        you: e.you ?? v.you,
        serverOffsetMs: e.serverTime - localNow,
        animation: null,
        remoteAim: e.state.turn && v.remoteAim?.userId === e.state.turn.shooterId ? v.remoteAim : null,
      };
    }
    case "SHOT_RESOLVED": {
      if (e.state.version <= latestVersion(v)) return v;
      // A newer shot arriving mid-animation: settle the previous one first.
      const base = v.animation ? v.animation.after : v.state;
      return { ...v, state: base, serverOffsetMs: e.serverTime - localNow, animation: { shot: e.shot, startedAtLocal: localNow, after: e.state }, remoteAim: null };
    }
    case "PLAYER_AIMING":
      return { ...v, remoteAim: { userId: e.userId, angleDeg: e.angleDeg, power: e.power, weapon: e.weapon, atLocal: localNow } };
    case "PLAYER_STATUS": {
      const s = v.state;
      if (!s || e.version <= s.version) return v;
      return { ...v, state: { ...s, players: s.players.map((p) => (p.userId === e.userId ? { ...p, connected: e.connected } : p)) } };
    }
    case "ERROR":
      return { ...v, lastError: e };
    case "ACK":
      return v;
  }
}

/** Renderer calls this every frame; once the shot's flight time has elapsed the post-shot state takes over. */
export function tickAnimation(v: ClientView, localNow: number): ClientView {
  const a = v.animation;
  if (!a || localNow - a.startedAtLocal < a.shot.durationMs) return v;
  return { ...v, state: a.after, animation: null };
}

export function isMyTurn(v: ClientView): boolean {
  return Boolean(v.state?.phase === "playing" && v.you && v.state.turn?.shooterId === v.you && !v.animation);
}

/** Seconds left on the turn clock, in server time. */
export function turnSecondsLeft(v: ClientView, localNow: number): number {
  const t = v.state?.turn;
  if (!t) return 0;
  return Math.max(0, Math.ceil((t.endsAt - (localNow + v.serverOffsetMs)) / 1000));
}

/** "Player X reconnecting" banners: offline players in a live match (the game keeps going without them). */
export function reconnectingNames(v: ClientView): string[] {
  const s = v.state;
  if (!s || s.phase !== "playing") return [];
  return s.players.filter((p) => !p.connected).map((p) => p.name);
}

export function worldOf(v: ClientView): World | null {
  return v.state ? buildWorld(v.state.map) : null;
}

/** Where "reset camera" points: the active shooter's firing platform (or the mid-river overview between turns). */
export function cameraFocus(v: ClientView): Point {
  const s = v.state;
  if (!s?.turn) return { x: 800, y: 250 };
  return buildWorld(s.map).castles[s.turn.team].origin;
}

export function canStart(v: ClientView): boolean {
  const s = v.state;
  if (!s || s.phase !== "lobby" || s.ownerId !== v.you) return false;
  return s.players.length > 0 && s.players.every((p) => p.ready && p.connected);
}

/** Lobby: the side the server AI will play if the match starts now (exactly one team empty), else null. */
export function lobbyAiSide(state: Pick<RoomState, "phase" | "players"> | null): TeamIdT | null {
  if (!state || state.phase !== "lobby" || state.players.length === 0) return null;
  const a = state.players.some((p) => p.team === "A");
  const b = state.players.some((p) => p.team === "B");
  return a && !b ? "B" : b && !a ? "A" : null;
}

/** Owner start button label: "Start vs AI" when one side is empty, else "Start Match". */
export function startLabel(v: ClientView): string {
  return lobbyAiSide(v.state) ? "Start vs AI" : "Start Match";
}
