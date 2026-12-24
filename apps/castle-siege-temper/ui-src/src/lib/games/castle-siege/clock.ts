/**
 * Time and randomness are INJECTED into the engine so it stays pure and deterministic:
 *   - production uses SystemClock + a crypto-seeded PRNG,
 *   - tests use SimClock.advance(ms) + a fixed seed, so hours of play run in milliseconds and every run is identical.
 * Engine code must never call Date.now(), performance.now() or Math.random() directly.
 */

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

export class SimClock implements Clock {
  private t: number;
  constructor(startMs = Date.UTC(2026, 11, 23, 12, 0, 0)) {
    this.t = startMs;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) throw new Error("SimClock can only move forward");
    this.t += ms;
    return this.t;
  }
  set(ms: number): void {
    if (ms < this.t) throw new Error("SimClock can only move forward");
    this.t = ms;
  }
}

/**
 * mulberry32 as a PURE step function: (state) -> [value in [0, 1), nextState].
 * The state is a plain uint32, so it lives inside the persisted room snapshot and survives Durable Object hibernation.
 */
export function mulberry32Step(state: number): readonly [number, number] {
  const next = (state + 0x6d2b79f5) >>> 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return [value, next] as const;
}

/** Stateful convenience wrapper (tests and bots). */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    const [v, n] = mulberry32Step(s);
    s = n;
    return v;
  };
}

/** Pure PRNG cursor used by the reducer: draws values and returns the advanced state. */
export class Rng {
  constructor(public state: number) {
    this.state = state >>> 0;
  }
  next(): number {
    const [v, n] = mulberry32Step(this.state);
    this.state = n;
    return v;
  }
  int(minInclusive: number, maxInclusive: number): number {
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }
  /** RFC 4122-shaped v4 UUID from the PRNG (deterministic in tests, unique enough with a crypto seed). */
  uuid(): string {
    const hex = Array.from({ length: 32 }, () => this.int(0, 15).toString(16));
    hex[12] = "4";
    hex[16] = (8 + this.int(0, 3)).toString(16);
    const h = hex.join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
}

/** A crypto-quality uint32 seed for production rooms (Web Crypto exists in browsers, Node 20+ and workerd). */
export function randomSeed(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] ?? 0;
}
