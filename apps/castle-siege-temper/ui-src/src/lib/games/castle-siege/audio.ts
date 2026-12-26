/**
 * Castle Siege audio: a tiny typed Web Audio engine for the curated CC0 sound effects, a few synthesized layers and
 * two continuous ambient loops.
 *
 *   - One shared AudioContext, created lazily and unlocked on the first user gesture (browsers block autoplay before
 *     that; iOS also needs a silent buffer played inside the gesture).
 *   - Every sound routes through one master bus: DynamicsCompressor -> master gain -> speakers, so stacked impacts
 *     never clip and the loudness-normalized (-16 LUFS, mono 64 kbps) .mp3 samples sit at one consistent level.
 *   - Samples are fetched + decoded once and cached; overlapping plays each get their own source node.
 *   - Synthesized layers: heavy catapult launch thump, tornado deflection whoosh, middle-dragon hit punch, victory horn.
 *   - Ambient loops (Heavy Storm rain, River Vortex wind) are looped noise buffers that fade in/out smoothly and stop
 *     on mute and on unmount (stopAmbient).
 *   - Mute is persisted in localStorage and shared across tabs/components through a subscribe() listener.
 *   - Every failure (no Web Audio, decode error, blocked storage) is swallowed: sound is never allowed to break play.
 *
 * Pure of React/Next so it can be unit-tested with fakes.
 */

export const SOUND_EVENTS = [
  "launch_arrow",
  "launch_boulder",
  "launch_fireball",
  "launch_dragon",
  "catapult_heavy",
  "impact_stone",
  "impact_crumble",
  "impact_splash",
  "impact_fireball",
  "vortex_hit",
  "dragon_hit",
  "ui_ready",
  "ui_tick",
  "ui_switch",
  "victory_fanfare",
  "blood_moon",
  "weather_shift",
  "vortex_eject",
  "dark_moon",
  "effect_out",
  "mist_in",
  "wind_gust",
  "timer_tick",
  "timer_tick_hi",
  "lightning_strike",
  "core_ko",
  "earthquake_rumble",
  "dragon_wind_rush",
  "dragon_swoop_roar",
  "dragon_charge",
  "dragon_firebreath",
  "tower_crack",
  "castle_explode",
] as const;
export type SoundEvent = (typeof SOUND_EVENTS)[number];

/** Events produced only by synthesis (no sample files). */
export const SYNTH_EVENTS = ["victory_fanfare", "catapult_heavy", "dragon_hit", "blood_moon", "weather_shift", "vortex_eject", "dark_moon", "effect_out", "mist_in", "wind_gust", "timer_tick", "timer_tick_hi", "lightning_strike", "core_ko", "earthquake_rumble", "dragon_wind_rush", "dragon_swoop_roar", "dragon_charge", "dragon_firebreath", "tower_crack", "castle_explode"] as const;
type SynthEvent = (typeof SYNTH_EVENTS)[number];
export type SampledEvent = Exclude<SoundEvent, SynthEvent>;

export const AUDIO_BASE = "/games/castle-siege/audio/";

/** Sample file(s) per event (all loudness-normalized .mp3, which Safari/iOS and Chrome both decode). */
export const SOUND_FILES: Readonly<Record<SampledEvent, readonly string[]>> = {
  launch_arrow: ["arrow-launch.mp3"],
  launch_boulder: ["catapult-creak.mp3", "catapult-launch.mp3"],
  launch_fireball: ["fireball-cast.mp3"],
  launch_dragon: ["fireball-impact.mp3"],
  impact_stone: ["stone-impact.mp3"],
  impact_crumble: ["stone-crumble.mp3"],
  impact_splash: ["river-splash.mp3"],
  impact_fireball: ["fireball-impact.mp3"],
  vortex_hit: ["stone-impact.mp3"],
  ui_ready: ["ui-ready.mp3"],
  ui_tick: ["ui-tick.mp3"],
  ui_switch: ["ui-switch.mp3"],
};

/** Per-event mix level (UI clicks sit under the action). */
const EVENT_LEVEL: Partial<Record<SoundEvent, number>> = { ui_switch: 0.5, ui_tick: 0.5, ui_ready: 0.7, vortex_hit: 0.9 };
const SAMPLE_LEVEL = 0.8;

export const AMBIENT_KINDS = ["rain", "wind"] as const;
export type AmbientKind = (typeof AMBIENT_KINDS)[number];
/** Target loop gain when active (rain = Heavy Storm, wind = River Vortex). */
export const AMBIENT_LEVEL: Readonly<Record<AmbientKind, number>> = { wind: 0.2, rain: 0.17 };

export const MUTE_KEY = "playground.games.muted";

/** Minimal structural types so tests can inject fakes without a real Web Audio implementation. */
export interface ParamLike {
  value: number;
  setValueAtTime(v: number, t: number): unknown;
  linearRampToValueAtTime(v: number, t: number): unknown;
  exponentialRampToValueAtTime(v: number, t: number): unknown;
  setTargetAtTime(v: number, t: number, timeConstant: number): unknown;
  cancelScheduledValues(t: number): unknown;
}
export interface NodeLike {
  connect(dest: unknown): unknown;
  disconnect?(): void;
}
export interface GainLike extends NodeLike {
  gain: ParamLike;
}
export interface SourceLike extends NodeLike {
  buffer: unknown;
  loop?: boolean;
  start(when?: number): void;
  stop?(when?: number): void;
}
export interface OscillatorLike extends NodeLike {
  type: string;
  frequency: ParamLike;
  start(when?: number): void;
  stop(when?: number): void;
}
export interface FilterLike extends NodeLike {
  type: string;
  frequency: ParamLike;
  Q: ParamLike;
}
export interface CompressorLike extends NodeLike {
  threshold: ParamLike;
  knee: ParamLike;
  ratio: ParamLike;
  attack: ParamLike;
  release: ParamLike;
}
export interface BufferLike {
  getChannelData(channel: number): Float32Array;
}
export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  readonly sampleRate?: number;
  resume(): Promise<void>;
  decodeAudioData(data: ArrayBuffer): Promise<unknown>;
  createGain(): GainLike;
  createBufferSource(): SourceLike;
  createOscillator(): OscillatorLike;
  /** Optional so minimal fakes / very old engines still work (the master bus then skips the compressor). */
  createDynamicsCompressor?(): CompressorLike;
  /** Optional: noise layers and ambient loops need filters + buffers. */
  createBiquadFilter?(): FilterLike;
  createBuffer?(channels: number, length: number, sampleRate: number): BufferLike;
}
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type AudioDeps = {
  createContext?: () => AudioContextLike | null;
  fetchBytes?: (url: string) => Promise<ArrayBuffer>;
  storage?: () => StorageLike | null;
  /** Noise source (tests pass a deterministic one). */
  random?: () => number;
};

type Note = { readonly freq: number; readonly at: number; readonly dur: number };

/** Brass victory horn: G4 C5 E5 G5, E5, held G5 (frequencies in Hz, seconds). Each note is two detuned saws. */
export const FANFARE: readonly Note[] = [
  { freq: 392.0, at: 0, dur: 0.18 },
  { freq: 523.25, at: 0.18, dur: 0.18 },
  { freq: 659.25, at: 0.36, dur: 0.18 },
  { freq: 783.99, at: 0.54, dur: 0.55 },
  { freq: 659.25, at: 0.78, dur: 0.16 },
  { freq: 783.99, at: 0.94, dur: 0.9 },
];

type AmbientLoop = { readonly out: GainLike; readonly sources: readonly (SourceLike | OscillatorLike)[]; target: number };

function browserContext(): AudioContextLike | null {
  // Looked up through globalThis so this file also typechecks under the Worker tsconfig (no DOM lib).
  const g = globalThis as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  return Ctor ? new Ctor() : null;
}

function browserStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

export class GameAudio {
  private ctx: AudioContextLike | null = null;
  /** Entry of the master bus (compressor, or the master gain when no compressor exists). */
  private bus: NodeLike | null = null;
  private master: GainLike | null = null;
  private muted: boolean;
  private readonly buffers = new Map<string, Promise<unknown | null>>();
  private readonly listeners = new Set<(muted: boolean) => void>();
  private readonly ambient: Record<AmbientKind, AmbientLoop | null> = { rain: null, wind: null };
  private readonly ambientWanted: Record<AmbientKind, boolean> = { rain: false, wind: false };
  private readonly noiseCache = new Map<string, unknown>();

  constructor(private readonly deps: AudioDeps = {}) {
    this.muted = this.readMuted();
  }

  get isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    if (muted === this.muted) return;
    this.muted = muted;
    try {
      (this.deps.storage ?? browserStorage)()?.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {
      /* storage unavailable: keep the in-memory preference */
    }
    if (this.master) this.master.gain.value = muted ? 0 : MASTER_LEVEL;
    this.syncAmbient();
    for (const l of this.listeners) l(muted);
  }

  toggleMuted(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  subscribe(listener: (muted: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Call from a user gesture (pointerdown/click/key) to create/resume the context so later sounds can play. */
  unlock(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    // iOS: playing a silent 1-sample buffer inside the gesture fully unlocks output.
    try {
      if (ctx.createBuffer) {
        const silent = ctx.createBufferSource();
        silent.buffer = ctx.createBuffer(1, 1, 22050);
        silent.connect(ctx.destination);
        silent.start(0);
      }
    } catch {
      /* ignore */
    }
    this.preload();
    this.syncAmbient();
  }

  /** Pre-decode every sample (cheap, ~120 KB total). Safe to call before unlock; decoding does not need playback. */
  preload(): void {
    if (!this.ensureContext()) return;
    for (const files of Object.values(SOUND_FILES)) for (const f of files) void this.load(f);
  }

  /** Plays an event. Resolves true if at least one sound was started. Never throws. */
  async play(event: SoundEvent, volume = 1): Promise<boolean> {
    if (this.muted) return false;
    const ctx = this.ensureContext();
    if (!ctx || !this.bus) return false;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    if (event === "victory_fanfare") return this.fanfare(ctx, volume);
    if (event === "catapult_heavy") return this.catapultHeavy(ctx, volume);
    if (event === "dragon_hit") return this.dragonHit(ctx, volume);
    if (event === "blood_moon") return this.bloodMoon(ctx, volume);
    if (event === "weather_shift") return this.weatherShift(ctx, volume);
    if (event === "dark_moon") return this.darkMoon(ctx, volume);
    if (event === "effect_out") return this.effectOut(ctx, volume);
    if (event === "mist_in") return this.mistIn(ctx, volume);
    if (event === "wind_gust") return this.windGust(ctx, volume);
    if (event === "timer_tick") return this.timerTick(ctx, volume, false);
    if (event === "timer_tick_hi") return this.timerTick(ctx, volume, true);
    if (event === "vortex_eject") return this.vortexEject(ctx, volume);
    if (event === "lightning_strike") return this.lightningStrike(ctx, volume);
    if (event === "core_ko") return this.coreKo(ctx, volume);
    if (event === "earthquake_rumble") return this.earthquakeRumble(ctx, volume);
    if (event === "dragon_wind_rush") return this.dragonWindRush(ctx, volume);
    if (event === "dragon_swoop_roar") return this.dragonSwoopRoar(ctx, volume);
    if (event === "dragon_charge") return this.dragonCharge(ctx, volume);
    if (event === "dragon_firebreath") return this.dragonFirebreath(ctx, volume);
    if (event === "tower_crack") return this.towerCrack(ctx, volume);
    if (event === "castle_explode") return this.castleExplode(ctx, volume);
    const files = SOUND_FILES[event];
    const level = (EVENT_LEVEL[event] ?? SAMPLE_LEVEL) * volume;
    let started = false;
    if (event === "vortex_hit") started = this.vortexWhoosh(ctx, volume) || started;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file) continue;
      const buf = await this.load(file);
      if (!buf || this.muted || !this.bus) continue;
      try {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const g = ctx.createGain();
        g.gain.value = level;
        src.connect(g);
        g.connect(this.bus);
        // Second layer of a two-part sound (boulder: creak → launch) starts after the first.
        src.start(i === 0 ? undefined : ctx.currentTime + 0.45 * i);
        started = true;
      } catch {
        /* ignore playback errors */
      }
    }
    return started;
  }

  /**
   * Desired ambient loops for the current match state. Loops fade in/out smoothly (and stay silent while muted).
   * Safe to call every frame: only a change of target schedules a new fade.
   */
  setAmbient(wanted: Readonly<Record<AmbientKind, boolean>>): void {
    this.ambientWanted.rain = wanted.rain;
    this.ambientWanted.wind = wanted.wind;
    this.syncAmbient();
  }

  /** Stops and disconnects both ambient loops (call on unmount / leaving the match). */
  stopAmbient(): void {
    this.ambientWanted.rain = false;
    this.ambientWanted.wind = false;
    for (const kind of AMBIENT_KINDS) {
      const loop = this.ambient[kind];
      if (!loop) continue;
      for (const s of loop.sources) {
        try {
          s.stop?.();
        } catch {
          /* already stopped */
        }
        try {
          s.disconnect?.();
        } catch {
          /* ignore */
        }
      }
      try {
        loop.out.disconnect?.();
      } catch {
        /* ignore */
      }
      this.ambient[kind] = null;
    }
  }

  /** Current fade target per loop (0 = silent / not built). For tests and diagnostics. */
  ambientTargets(): Record<AmbientKind, number> {
    return { rain: this.ambient.rain?.target ?? 0, wind: this.ambient.wind?.target ?? 0 };
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────────────────────────

  private syncAmbient(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running" || !this.bus) return;
    for (const kind of AMBIENT_KINDS) {
      const want = this.ambientWanted[kind] && !this.muted;
      let loop = this.ambient[kind];
      if (!loop && want) {
        loop = this.buildAmbient(ctx, kind);
        this.ambient[kind] = loop;
      }
      if (!loop) continue;
      const target = want ? AMBIENT_LEVEL[kind] : 0;
      if (target === loop.target) continue;
      loop.target = target;
      try {
        loop.out.gain.cancelScheduledValues(ctx.currentTime);
        loop.out.gain.setTargetAtTime(target, ctx.currentTime, target > 0 ? 0.6 : 0.45);
      } catch {
        loop.out.gain.value = target;
      }
    }
  }

  private buildAmbient(ctx: AudioContextLike, kind: AmbientKind): AmbientLoop | null {
    if (!this.bus || !ctx.createBiquadFilter) return null;
    const noise = this.noise(ctx, 4, kind === "rain");
    if (!noise) return null;
    try {
      const out = ctx.createGain();
      out.gain.value = 0;
      out.connect(this.bus);
      const src = ctx.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      const lfo = (freq: number, depth: number, target: ParamLike): OscillatorLike => {
        const o = ctx.createOscillator();
        o.frequency.value = freq;
        const d = ctx.createGain();
        d.gain.value = depth;
        o.connect(d);
        d.connect(target);
        o.start();
        return o;
      };
      const body = ctx.createGain();
      const sources: (SourceLike | OscillatorLike)[] = [src];
      if (kind === "wind") {
        // Swirling howl: band-passed noise whose centre sweeps slowly, plus a slower gust swell.
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.value = 480;
        bp.Q.value = 1.6;
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = 1400;
        body.gain.value = 0.75;
        src.connect(bp);
        bp.connect(lp);
        lp.connect(body);
        sources.push(lfo(0.11, 260, bp.frequency), lfo(0.23, 0.25, body.gain));
      } else {
        // Steady patter: high-passed pink noise with a gentle fast patter + slow swell.
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 900;
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.value = 3200;
        bp.Q.value = 0.6;
        body.gain.value = 0.8;
        src.connect(hp);
        hp.connect(bp);
        bp.connect(body);
        sources.push(lfo(6.5, 0.12, body.gain), lfo(0.17, 0.08, body.gain));
      }
      body.connect(out);
      src.start();
      return { out, sources, target: 0 };
    } catch {
      return null;
    }
  }

  /** Looping white/pink noise buffer with a crossfaded seam (cached per length + colour). */
  private noise(ctx: AudioContextLike, seconds: number, pink: boolean): unknown | null {
    if (!ctx.createBuffer) return null;
    const key = seconds + (pink ? "p" : "w");
    const hit = this.noiseCache.get(key);
    if (hit) return hit;
    try {
      const rate = ctx.sampleRate ?? 44100;
      const len = Math.max(2, Math.floor(rate * seconds));
      const buf = ctx.createBuffer(1, len, rate);
      const d = buf.getChannelData(0);
      const rnd = this.deps.random ?? Math.random;
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < len; i++) {
        const w = rnd() * 2 - 1;
        if (!pink) {
          d[i] = w * 0.6;
          continue;
        }
        b0 = 0.99765 * b0 + w * 0.099046;
        b1 = 0.963 * b1 + w * 0.2965164;
        b2 = 0.57 * b2 + w * 1.0526913;
        d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
      }
      const fade = Math.min(Math.floor(rate * 0.25), Math.floor(len / 2));
      for (let i = 0; i < fade; i++) {
        const k = i / fade;
        d[i] = (d[i] ?? 0) * k + (d[len - fade + i] ?? 0) * (1 - k);
      }
      this.noiseCache.set(key, buf);
      return buf;
    } catch {
      return null;
    }
  }

  private tone(ctx: AudioContextLike, type: string, f0: number, f1: number, dur: number, vol: number, delay = 0): boolean {
    if (!this.bus) return false;
    try {
      const t0 = ctx.currentTime + delay;
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(f0, t0);
      o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      g.connect(this.bus);
      o.start(t0);
      o.stop(t0 + dur + 0.02);
      return true;
    } catch {
      return false;
    }
  }

  private noiseBurst(ctx: AudioContextLike, dur: number, vol: number, type: string, f0: number, f1: number, q: number, delay = 0): boolean {
    if (!this.bus || !ctx.createBiquadFilter) return false;
    const buf = this.noise(ctx, 1, false);
    if (!buf) return false;
    try {
      const t0 = ctx.currentTime + delay;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const flt = ctx.createBiquadFilter();
      flt.type = type;
      flt.Q.value = q;
      flt.frequency.setValueAtTime(f0, t0);
      flt.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(flt);
      flt.connect(g);
      g.connect(this.bus);
      src.start(t0);
      src.stop?.(t0 + dur + 0.02);
      return true;
    } catch {
      return false;
    }
  }

  /** Heavy siege thump + wood creak/snap, layered over the catapult samples on a Boulder power shot. */
  private catapultHeavy(ctx: AudioContextLike, volume: number): boolean {
    const a = this.tone(ctx, "sine", 130, 38, 0.42, 0.85 * volume);
    const b = this.tone(ctx, "triangle", 70, 30, 0.3, 0.35 * volume);
    this.noiseBurst(ctx, 0.16, 0.45 * volume, "bandpass", 900, 260, 3.5);
    this.noiseBurst(ctx, 0.05, 0.5 * volume, "highpass", 1800, 1200, 0.7, 0.02);
    return a || b;
  }

  /** Gust whoosh at the tornado deflection moment (the stone-impact sample is layered by play()). */
  private vortexWhoosh(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 0.45, 0.55 * volume, "bandpass", 400, 1800, 1.2);
    const b = this.noiseBurst(ctx, 0.35, 0.35 * volume, "bandpass", 1600, 300, 1.6, 0.08);
    return a || b;
  }

  /**
   * Blood Moon rising: a slow, eerie low swell (sub sine + detuned minor-second shimmer gliding UP, the "low gravity"
   * cue) with an airy breath. Quiet, long attack so it never startles; the master compressor keeps it in level.
   */
  private bloodMoon(ctx: AudioContextLike, volume: number): boolean {
    if (!this.bus) return false;
    let ok = false;
    try {
      const t0 = ctx.currentTime + 0.02;
      const voices: readonly [string, number, number, number][] = [
        ["sine", 55, 82.5, 0.34],
        ["triangle", 220, 330, 0.07],
        ["triangle", 233, 349, 0.05],
        ["sine", 440, 660, 0.035],
      ];
      for (const [type, f0, f1, vol] of voices) {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f0, t0);
        o.frequency.exponentialRampToValueAtTime(f1, t0 + 1.5);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol * volume), t0 + 0.5);
        g.gain.setValueAtTime(Math.max(0.0002, vol * volume), t0 + 1.0);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.9);
        o.connect(g);
        g.connect(this.bus);
        o.start(t0);
        o.stop(t0 + 1.95);
        ok = true;
      }
    } catch {
      /* ignore */
    }
    this.noiseBurst(ctx, 1.4, 0.12 * volume, "bandpass", 300, 1400, 0.9, 0.1);
    return ok;
  }

  /** Dark Moon: a deep falling gravity-well drone (sub bass sliding down) with a low rumble. */
  private darkMoon(ctx: AudioContextLike, volume: number): boolean {
    const a = this.tone(ctx, "sine", 110, 41, 1.8, 0.36 * volume, 0.02);
    const b = this.tone(ctx, "triangle", 165, 61.5, 1.6, 0.08 * volume, 0.05);
    const c = this.tone(ctx, "sine", 55, 36, 2.0, 0.22 * volume, 0.25);
    const d = this.noiseBurst(ctx, 1.5, 0.16 * volume, "lowpass", 600, 120, 0.7, 0.05);
    return a || b || c || d;
  }

  /** An effect leaving: a soft descending airy sweep. */
  private effectOut(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 0.9, 0.18 * volume, "bandpass", 1400, 300, 0.9);
    const b = this.tone(ctx, "sine", 392, 196, 0.8, 0.09 * volume, 0.05);
    return a || b;
  }

  /** Last-10-seconds countdown: a crisp wooden "tock"; higher and brighter on 3, 2, 1. */
  private timerTick(ctx: AudioContextLike, volume: number, urgent: boolean): boolean {
    const f = urgent ? 1568 : 1046.5;
    const a = this.tone(ctx, "triangle", f, f * 0.94, 0.09, (urgent ? 0.24 : 0.18) * volume);
    const b = this.tone(ctx, "sine", f * 2, f * 2, 0.05, 0.05 * volume);
    return a || b;
  }

  /** Match wind: two rising-and-falling airy gusts (a whoosh that swells past and trails off). */
  private windGust(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 1.6, 0.26 * volume, "bandpass", 300, 1400, 0.7);
    const b = this.noiseBurst(ctx, 1.2, 0.16 * volume, "bandpass", 1800, 600, 1.1);
    const c = this.tone(ctx, "sine", 220, 165, 1.2, 0.04 * volume, 0.2);
    return a || b || c;
  }

  /** Arcane Mist rolling in: an airy chime over a soft whoosh. */
  private mistIn(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 1.2, 0.16 * volume, "bandpass", 500, 1800, 0.6);
    const b = this.tone(ctx, "sine", 880, 880, 0.9, 0.05 * volume, 0.1);
    const c = this.tone(ctx, "sine", 1318.5, 1318.5, 0.8, 0.035 * volume, 0.28);
    return a || b || c;
  }

  /** Soft weather-change swell (storm / tornado / dragon announcements). */
  private weatherShift(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 0.9, 0.3 * volume, "bandpass", 250, 1600, 0.8);
    const b = this.tone(ctx, "sine", 98, 147, 0.9, 0.22 * volume, 0.05);
    return a || b;
  }

  /** Whoosh as the tornado flings a captured shot back out. */
  private vortexEject(ctx: AudioContextLike, volume: number): boolean {
    const a = this.noiseBurst(ctx, 0.32, 0.5 * volume, "bandpass", 2200, 500, 1.4);
    const b = this.tone(ctx, "triangle", 420, 140, 0.25, 0.12 * volume);
    return a || b;
  }

  /** Crisp sky-lightning crack + rising high-voltage power-up hum/zap when a shot threads a lightning bubble. */
  private lightningStrike(ctx: AudioContextLike, volume: number): boolean {
    const snap = this.noiseBurst(ctx, 0.08, 0.85 * volume, "highpass", 2400, 900, 0.9, 0);
    const crack = this.noiseBurst(ctx, 0.34, 0.58 * volume, "bandpass", 1900, 320, 1.3, 0.015);
    const thump = this.tone(ctx, "sine", 165, 42, 0.28, 0.48 * volume, 0);
    const zap = this.tone(ctx, "sawtooth", 240, 1180, 0.24, 0.16 * volume, 0.025);
    const shimmer = this.tone(ctx, "triangle", 520, 1760, 0.22, 0.14 * volume, 0.035);
    return snap || crack || thump || zap || shimmer;
  }

  /** Center Core INSTANT KO: resonant bronze gong + deep sub impact + heroic harmonic ring. */
  private coreKo(ctx: AudioContextLike, volume: number): boolean {
    const boom = this.tone(ctx, "sine", 135, 34, 0.7, 0.75 * volume, 0);
    const gongA = this.tone(ctx, "triangle", 293.66, 288, 1.1, 0.32 * volume, 0.01);
    const gongB = this.tone(ctx, "sine", 440, 436, 1.0, 0.24 * volume, 0.02);
    const gongC = this.tone(ctx, "triangle", 587.33, 584, 0.95, 0.18 * volume, 0.03);
    const crack = this.noiseBurst(ctx, 0.22, 0.55 * volume, "bandpass", 1600, 400, 1.1, 0);
    return boom || gongA || gongB || gongC || crack;
  }

  /** Deep seismic earthquake rumble shaking the entire map right before the Victory Dragon charges in. */
  private earthquakeRumble(ctx: AudioContextLike, volume: number): boolean {
    const subA = this.tone(ctx, "sine", 52, 28, 1.45, 0.78 * volume, 0);
    const subB = this.tone(ctx, "sawtooth", 64, 34, 1.35, 0.34 * volume, 0.04);
    const quake = this.noiseBurst(ctx, 1.45, 0.82 * volume, "lowpass", 340, 110, 0.8, 0);
    const grind = this.noiseBurst(ctx, 1.2, 0.44 * volume, "bandpass", 520, 180, 1.2, 0.14);
    this.noiseBurst(ctx, 0.22, 0.38 * volume, "bandpass", 1100, 380, 1.3, 0.36);
    this.noiseBurst(ctx, 0.25, 0.42 * volume, "bandpass", 980, 320, 1.3, 0.78);
    return subA || subB || quake || grind;
  }

  /** Howling supersonic wind-shear + rhythmic heavy dragon wingbeats during the rapid mid-valley charge. */
  private dragonWindRush(ctx: AudioContextLike, volume: number): boolean {
    const gale = this.noiseBurst(ctx, 1.75, 0.64 * volume, "bandpass", 240, 1650, 0.9, 0);
    const whistle = this.noiseBurst(ctx, 1.65, 0.36 * volume, "bandpass", 900, 2400, 1.8, 0.08);
    const flap1 = this.noiseBurst(ctx, 0.24, 0.56 * volume, "lowpass", 720, 180, 0.9, 0.05);
    const flap2 = this.noiseBurst(ctx, 0.24, 0.6 * volume, "lowpass", 780, 190, 0.9, 0.42);
    const flap3 = this.noiseBurst(ctx, 0.26, 0.64 * volume, "lowpass", 840, 200, 0.9, 0.82);
    const flap4 = this.noiseBurst(ctx, 0.28, 0.68 * volume, "lowpass", 920, 210, 0.9, 1.24);
    const sub = this.tone(ctx, "sine", 74, 48, 1.65, 0.38 * volume, 0);
    return gale || whistle || flap1 || flap2 || flap3 || flap4 || sub;
  }

  /** Victory Dragon swoop-in roar: fierce descending sawtooth growl + wind-shear rush. */
  private dragonSwoopRoar(ctx: AudioContextLike, volume: number): boolean {
    const whoosh = this.noiseBurst(ctx, 0.72, 0.52 * volume, "bandpass", 280, 1400, 0.9, 0);
    const roarA = this.tone(ctx, "sawtooth", 210, 68, 0.68, 0.34 * volume, 0.06);
    const roarB = this.tone(ctx, "sawtooth", 142, 48, 0.62, 0.32 * volume, 0.1);
    const sub = this.tone(ctx, "sine", 110, 36, 0.65, 0.5 * volume, 0.05);
    return whoosh || roarA || roarB || sub;
  }

  /** 2-second escalating dragon firebreath charge-up: deep furnace rumble + rising plasma whine + fire crackles. */
  private dragonCharge(ctx: AudioContextLike, volume: number): boolean {
    if (!this.bus) return false;
    let ok = false;
    try {
      const t0 = ctx.currentTime + 0.02;
      const dur = 1.96;
      const voices: readonly [string, number, number, number][] = [
        ["sine", 48, 162, 0.56],
        ["sawtooth", 96, 390, 0.24],
        ["triangle", 192, 820, 0.17],
        ["sine", 384, 1440, 0.1],
      ];
      for (const [type, f0, f1, vol] of voices) {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f0, t0);
        o.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol * 0.35 * volume), t0 + 0.42);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol * volume), t0 + dur - 0.06);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur + 0.05);
        o.connect(g);
        g.connect(this.bus);
        o.start(t0);
        o.stop(t0 + dur + 0.08);
        ok = true;
      }
    } catch {
      /* ignore */
    }
    const roar = this.noiseBurst(ctx, 1.9, 0.42 * volume, "bandpass", 220, 2600, 1.0, 0.03);
    const sizzle = this.noiseBurst(ctx, 1.55, 0.24 * volume, "highpass", 1400, 2800, 0.9, 0.35);
    this.noiseBurst(ctx, 0.16, 0.32 * volume, "bandpass", 900, 2200, 1.4, 0.65);
    this.noiseBurst(ctx, 0.18, 0.38 * volume, "bandpass", 1100, 2600, 1.3, 1.18);
    this.noiseBurst(ctx, 0.2, 0.46 * volume, "bandpass", 1300, 3000, 1.2, 1.62);
    return ok || roar || sizzle;
  }

  /** 1.5-second roaring dragon demolition firebreath inferno jet + hail-of-fire impacts. */
  private dragonFirebreath(ctx: AudioContextLike, volume: number): boolean {
    const jet = this.noiseBurst(ctx, 1.5, 0.85 * volume, "bandpass", 1600, 320, 0.7, 0);
    const body = this.noiseBurst(ctx, 1.48, 0.65 * volume, "lowpass", 920, 210, 0.75, 0);
    const sizzle = this.noiseBurst(ctx, 1.4, 0.52 * volume, "highpass", 2100, 950, 0.8, 0.03);
    const furnace = this.tone(ctx, "sawtooth", 108, 48, 1.45, 0.42 * volume, 0);
    const sub = this.tone(ctx, "sine", 86, 34, 1.48, 0.68 * volume, 0);
    this.noiseBurst(ctx, 0.26, 0.52 * volume, "lowpass", 1050, 220, 0.85, 0.28);
    this.noiseBurst(ctx, 0.28, 0.56 * volume, "lowpass", 1100, 240, 0.85, 0.66);
    this.noiseBurst(ctx, 0.3, 0.6 * volume, "lowpass", 1150, 220, 0.85, 1.05);
    return jet || body || sizzle || furnace || sub;
  }

  /** Sharp stone tower cracking & splitting masonry fissures right before collapse. */
  private towerCrack(ctx: AudioContextLike, volume: number): boolean {
    const snap1 = this.noiseBurst(ctx, 0.09, 0.88 * volume, "highpass", 2500, 850, 1.0, 0);
    const split1 = this.noiseBurst(ctx, 0.24, 0.68 * volume, "bandpass", 1850, 420, 1.3, 0.02);
    const snap2 = this.noiseBurst(ctx, 0.1, 0.82 * volume, "highpass", 2200, 750, 1.1, 0.19);
    const split2 = this.noiseBurst(ctx, 0.26, 0.66 * volume, "bandpass", 1600, 340, 1.25, 0.22);
    const snap3 = this.noiseBurst(ctx, 0.11, 0.9 * volume, "highpass", 2600, 820, 1.0, 0.39);
    const grind = this.tone(ctx, "sawtooth", 122, 42, 0.58, 0.34 * volume, 0.04);
    const groan = this.tone(ctx, "sine", 92, 30, 0.62, 0.56 * volume, 0.02);
    const rubble = this.noiseBurst(ctx, 0.45, 0.52 * volume, "bandpass", 780, 190, 1.1, 0.28);
    return snap1 || split1 || snap2 || split2 || snap3 || grind || groan || rubble;
  }

  /** Massive castle demolition explosion, stone shatter snaps & rubble collapse boom. */
  private castleExplode(ctx: AudioContextLike, volume: number): boolean {
    const snap = this.noiseBurst(ctx, 0.1, 0.86 * volume, "highpass", 2400, 700, 0.9, 0);
    const crack = this.noiseBurst(ctx, 0.24, 0.72 * volume, "bandpass", 1750, 360, 1.2, 0.06);
    const sub = this.tone(ctx, "sine", 148, 24, 1.05, 0.92 * volume, 0);
    const punch = this.tone(ctx, "triangle", 102, 26, 0.7, 0.54 * volume, 0);
    const blast = this.noiseBurst(ctx, 0.92, 0.88 * volume, "lowpass", 2000, 130, 0.7, 0);
    const crumble1 = this.noiseBurst(ctx, 0.6, 0.58 * volume, "bandpass", 760, 180, 1.1, 0.14);
    const crumble2 = this.noiseBurst(ctx, 0.52, 0.46 * volume, "bandpass", 560, 130, 1.3, 0.38);
    return snap || crack || sub || punch || blast || crumble1 || crumble2;
  }

  /** Low roar punch when a shot hits the middle dragon. */
  private dragonHit(ctx: AudioContextLike, volume: number): boolean {
    const a = this.tone(ctx, "sawtooth", 160, 55, 0.5, 0.35 * volume);
    const b = this.tone(ctx, "sine", 110, 40, 0.35, 0.6 * volume);
    this.noiseBurst(ctx, 0.3, 0.3 * volume, "lowpass", 1200, 300, 0.8);
    return a || b;
  }

  private fanfare(ctx: AudioContextLike, volume: number): boolean {
    if (!this.bus) return false;
    try {
      const t0 = ctx.currentTime + 0.05;
      for (const n of FANFARE) {
        for (const detune of [-6, 6]) {
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          osc.frequency.setValueAtTime(n.freq * Math.pow(2, detune / 1200), t0 + n.at);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, t0 + n.at);
          g.gain.exponentialRampToValueAtTime(0.12 * volume, t0 + n.at + 0.04);
          g.gain.setValueAtTime(0.12 * volume, t0 + n.at + n.dur * 0.7);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.dur);
          if (ctx.createBiquadFilter) {
            const f = ctx.createBiquadFilter();
            f.type = "lowpass";
            f.frequency.value = 1800;
            osc.connect(f);
            f.connect(g);
          } else {
            osc.connect(g);
          }
          g.connect(this.bus);
          osc.start(t0 + n.at);
          osc.stop(t0 + n.at + n.dur + 0.05);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private ensureContext(): AudioContextLike | null {
    if (this.ctx) return this.ctx;
    try {
      this.ctx = (this.deps.createContext ?? browserContext)();
    } catch {
      this.ctx = null;
    }
    if (this.ctx) {
      try {
        // Master bus: compressor -> master gain -> destination. Every sound routes here.
        this.master = this.ctx.createGain();
        this.master.gain.value = this.muted ? 0 : MASTER_LEVEL;
        this.master.connect(this.ctx.destination);
        const comp = this.ctx.createDynamicsCompressor?.() ?? null;
        if (comp) {
          comp.threshold.value = -14;
          comp.knee.value = 12;
          comp.ratio.value = 4;
          comp.attack.value = 0.004;
          comp.release.value = 0.18;
          comp.connect(this.master);
          this.bus = comp;
        } else {
          this.bus = this.master;
        }
      } catch {
        this.bus = null;
      }
    }
    return this.ctx;
  }

  private load(file: string): Promise<unknown | null> {
    const cached = this.buffers.get(file);
    if (cached) return cached;
    const p = (async (): Promise<unknown | null> => {
      const ctx = this.ctx;
      if (!ctx) return null;
      try {
        const bytes = await (this.deps.fetchBytes ?? defaultFetchBytes)(AUDIO_BASE + file);
        return await ctx.decodeAudioData(bytes);
      } catch {
        return null;
      }
    })();
    this.buffers.set(file, p);
    return p;
  }

  private readMuted(): boolean {
    try {
      return (this.deps.storage ?? browserStorage)()?.getItem(MUTE_KEY) === "1";
    } catch {
      return false;
    }
  }
}

const MASTER_LEVEL = 0.9;

async function defaultFetchBytes(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("audio " + res.status);
  return res.arrayBuffer();
}

let shared: GameAudio | null = null;
/** App-wide singleton (created on first use in the browser). */
export function gameAudio(): GameAudio {
  shared ??= new GameAudio();
  return shared;
}
