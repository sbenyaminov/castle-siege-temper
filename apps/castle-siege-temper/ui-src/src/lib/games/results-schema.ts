import { z } from "zod";

/**
 * The ONE generic result shape every Playground game reports (NoSQL-style: Postgres stores `payload` as JSONB).
 * Cross-game convention so a single leaderboard query works for any game: payload.players[] with userId/name/won/score.
 * Everything else in payload is game-specific and only that game's UI reads it.
 */

export const GAME_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

export const ResultPlayerSchema = z.object({
  userId: z.string().min(1).max(128),
  name: z.string().min(1).max(64),
  team: z.string().max(16).optional(),
  won: z.boolean(),
  /** Game-defined score (Castle Siege: total damage dealt). */
  score: z.number().int(),
});

export const GameResultSchema = z.object({
  /** Idempotency key (the match id). Re-delivery of the same match is a no-op upsert. */
  matchId: z.uuid(),
  gameSlug: z.string().regex(GAME_SLUG_RE),
  payload: z.looseObject({ players: z.array(ResultPlayerSchema).min(1).max(8) }),
});

export type ResultPlayer = z.infer<typeof ResultPlayerSchema>;
export type GameResult = z.infer<typeof GameResultSchema>;
