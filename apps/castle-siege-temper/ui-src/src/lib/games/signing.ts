/**
 * Cross-cloud authz primitives, shared verbatim by Vercel (Next.js routes) and Cloudflare (Worker + Durable Objects).
 * Pure Web Crypto (crypto.subtle), so it runs in browsers, Node 20+ and workerd with no dependencies.
 *
 *   Vercel -> Cloudflare: POST /api/games/token mints a 2-minute, single-use (jti) HS256 JWT with GAME_JWT_SECRET.
 *                         The GameRoom DO verifies it on the first WebSocket AUTH frame and burns the jti.
 *   Cloudflare -> Vercel: the GameRoom DO signs its match result with GAME_WEBHOOK_SECRET (a SEPARATE key):
 *                         X-Game-Timestamp + X-Game-Signature = "v1=" + hex(HMAC(secret, "v1." + ts + "." + body)).
 *                         /api/games/results accepts it only within a 5-minute window and upserts by matchId.
 */

export const GAME_TOKEN_TTL_SECONDS = 120;
export const WEBHOOK_TOLERANCE_MS = 5 * 60_000;
export const SIGNATURE_HEADER = "x-game-signature";
export const TIMESTAMP_HEADER = "x-game-timestamp";
export const JWT_ISSUER = "playground";
export const JWT_AUDIENCE = "playground-games";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error("Game secrets must be at least 32 characters");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(data));
  return new Uint8Array(sig);
}

/** Constant-time comparison of two strings (no early exit on the first differing byte). */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ── JWT (HS256) ──────────────────────────────────────────────────────────────────────────────────────────────────

export type GameTokenClaims = {
  /** Better Auth user id (from the verified session only). */
  readonly sub: string;
  readonly name: string;
  readonly email: string;
  /** Single-use token id: the Durable Object rejects any second use. */
  readonly jti: string;
  /** The only room this token opens ("lobby" for the LobbyRoom). */
  readonly roomId: string;
  readonly iat: number;
  readonly exp: number;
  readonly iss: typeof JWT_ISSUER;
  readonly aud: typeof JWT_AUDIENCE;
};

export async function signGameToken(
  secret: string,
  input: { userId: string; name: string; email: string; roomId: string; jti: string; nowMs: number; ttlSeconds?: number },
): Promise<{ token: string; claims: GameTokenClaims }> {
  const iat = Math.floor(input.nowMs / 1000);
  const claims: GameTokenClaims = {
    sub: input.userId,
    name: input.name,
    email: input.email,
    jti: input.jti,
    roomId: input.roomId,
    iat,
    exp: iat + (input.ttlSeconds ?? GAME_TOKEN_TTL_SECONDS),
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
  };
  const head = base64UrlEncode(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64UrlEncode(enc.encode(JSON.stringify(claims)));
  const sig = base64UrlEncode(await hmacSha256(secret, head + "." + body));
  return { token: head + "." + body + "." + sig, claims };
}

export type VerifyFailure = "malformed" | "bad_signature" | "expired" | "wrong_room" | "bad_claims";
export type VerifyResult = { ok: true; claims: GameTokenClaims } | { ok: false; reason: VerifyFailure };

const str = (v: unknown, max = 256): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** Signature, header, issuer/audience, expiry (≤ 5 s skew) and room binding. The jti burn happens in the DO. */
export async function verifyGameToken(secret: string, token: string, opts: { nowMs: number; roomId: string }): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [h, b, s] = parts as [string, string, string];
  let header: unknown;
  let payload: unknown;
  let sig: Uint8Array<ArrayBuffer>;
  try {
    header = JSON.parse(dec.decode(base64UrlDecode(h)));
    payload = JSON.parse(dec.decode(base64UrlDecode(b)));
    sig = base64UrlDecode(s);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!header || typeof header !== "object" || (header as { alg?: unknown }).alg !== "HS256") return { ok: false, reason: "malformed" };
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), sig, enc.encode(h + "." + b));
  if (!valid) return { ok: false, reason: "bad_signature" };
  const c = payload as Record<string, unknown>;
  if (!str(c.sub) || !str(c.name, 64) || typeof c.email !== "string" || !str(c.jti, 128) || !str(c.roomId, 64)) return { ok: false, reason: "bad_claims" };
  if (typeof c.exp !== "number" || typeof c.iat !== "number" || c.iss !== JWT_ISSUER || c.aud !== JWT_AUDIENCE) return { ok: false, reason: "bad_claims" };
  if (c.exp * 1000 <= opts.nowMs - 5_000) return { ok: false, reason: "expired" };
  if (c.iat * 1000 > opts.nowMs + 5_000) return { ok: false, reason: "bad_claims" };
  if (c.roomId !== opts.roomId) return { ok: false, reason: "wrong_room" };
  return { ok: true, claims: c as unknown as GameTokenClaims };
}

// ── Webhook signature (Cloudflare -> Vercel) ─────────────────────────────────────────────────────────────────────

export async function signWebhook(secret: string, body: string, nowMs: number): Promise<Record<string, string>> {
  const ts = String(Math.floor(nowMs / 1000));
  const sig = toHex(await hmacSha256(secret, "v1." + ts + "." + body));
  return { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: "v1=" + sig, "content-type": "application/json" };
}

export type WebhookVerifyResult = { ok: true } | { ok: false; reason: "missing" | "stale" | "bad_signature" };

export async function verifyWebhook(
  secret: string,
  input: { body: string; timestamp: string | null; signature: string | null; nowMs: number },
): Promise<WebhookVerifyResult> {
  if (!input.timestamp || !input.signature || !/^\d{9,12}$/.test(input.timestamp)) return { ok: false, reason: "missing" };
  const tsMs = Number(input.timestamp) * 1000;
  if (Math.abs(input.nowMs - tsMs) > WEBHOOK_TOLERANCE_MS) return { ok: false, reason: "stale" };
  const expected = "v1=" + toHex(await hmacSha256(secret, "v1." + input.timestamp + "." + input.body));
  return timingSafeEqual(expected, input.signature) ? { ok: true } : { ok: false, reason: "bad_signature" };
}
