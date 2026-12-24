import { ROOM_ID_RE } from "./castle-siege/protocol";

/**
 * Small browser-safe helpers for the Games Hub / Castle Siege lobby pages: room codes, the configured game-server
 * host, and leaderboard parsing. Pure (no DOM), so they are unit-tested in Node.
 */

/** Unambiguous lowercase alphabet (no 0/o, 1/l/i) so codes are easy to read aloud and type. */
export const ROOM_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const ROOM_CODE_LENGTH = 6;

/** Random 6-character room code that always satisfies ROOM_ID_RE. */
export function generateRoomCode(random: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) out += ROOM_CODE_ALPHABET[Math.floor(random() * ROOM_CODE_ALPHABET.length)] ?? "a";
  return out;
}

/** Normalizes typed/pasted input: trims, lowercases, strips spaces, and accepts a full room link. */
export function normalizeRoomCode(input: string): string {
  let v = input.trim().toLowerCase();
  const link = /\/games\/castle-siege\/([^/?#\s]+)/.exec(v);
  if (link?.[1]) v = link[1];
  return v.replace(/\s+/g, "");
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_ID_RE.test(code) && code !== "lobby";
}

/**
 * Worker host from NEXT_PUBLIC_GAMES_HOST (e.g. "playground.<account>.workers.dev"). Accepts an optional
 * protocol prefix and trailing slash; returns null when unset or malformed (pages then show the offline state).
 */
export function parseGamesHost(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const v = raw.trim().replace(/^(wss?|https?):\/\//i, "").replace(/\/+$/, "");
  if (!v || /[\s/?#]/.test(v)) return null;
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(v)) return null;
  return v;
}

export type LeaderboardRow = { readonly userId: string; readonly name: string; readonly games: number; readonly wins: number; readonly score: number };

/** Validates GET /api/games/leaderboard JSON without trusting its shape. */
export function parseLeaderboard(json: unknown): LeaderboardRow[] | null {
  if (!json || typeof json !== "object" || !("rows" in json) || !Array.isArray(json.rows)) return null;
  const out: LeaderboardRow[] = [];
  for (const r of json.rows as unknown[]) {
    if (!r || typeof r !== "object") return null;
    const o = r as Record<string, unknown>;
    if (typeof o.userId !== "string" || typeof o.name !== "string") return null;
    if (typeof o.games !== "number" || typeof o.wins !== "number" || typeof o.score !== "number") return null;
    out.push({ userId: o.userId, name: o.name, games: o.games, wins: o.wins, score: o.score });
  }
  return out;
}
