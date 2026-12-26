"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import type { ClientView } from "@/lib/games/client";
import { isMyTurn, turnSecondsLeft } from "@/lib/games/client";
import { gameAudio } from "@/lib/games/castle-siege/audio";
import { clampAngle, clampPower } from "@/lib/games/castle-siege/physics";
import { resolveTeamName, type RoomState } from "@/lib/games/castle-siege/protocol";
import { AI_SHOOTER_ID } from "@/lib/games/castle-siege/ai";
import { AimStreamThrottle, type AimFrame } from "@/lib/games/castle-siege/aim-stream";
import { flingVelocity, isAimCancelled, pointerDownIntent, releaseFires, secondPointerCancels } from "@/lib/games/castle-siege/aim-zone";
import { damageFor, WEAPONS, type WeaponId } from "@/lib/games/castle-siege/weapons";
import { windAngleDeg, windToMph, type Point, type TeamId } from "@/lib/games/castle-siege/world-map";
import { GAME_PACING } from "@/lib/games/castle-siege/pacing";
import { TEAM_COLOR } from "./castle-siege/art";
import { EffectIcon, SoundIcon, WeaponIcon } from "./castle-siege/icons";
import { createArenaRenderer, fmtTime, type AnnounceInfo, type AnnounceKind, type ArenaFrameInput, type ArenaRenderer } from "./castle-siege/renderer";

/**
 * The live Castle Siege arena: full-bleed canvas renderer + ultra-condensed dark frosted-glass HUD.
 *
 *   - Top-left pill: both teams (color dot, name on wider screens, HP bar + number) and the mm:ss match clock.
 *   - Top-right: the ⓘ guide button and the sound toggle. While any effect is active the ⓘ button itself extends into a
 *     warm yellow pill naming it ("Blood Moon · Low Gravity", "+ Mist"); tapping it opens the full guide.
 *   - Center: an announcement card (icon, title, 1-line explainer, countdown bar) whenever an effect arrives or leaves,
 *     while the camera showcases the map center for every player.
 *   - Bottom: turn timer (pulsing red, plus a top-center red badge, for the last 10 s) and the icon-only weapon dock.
 *     No Fire button: on your turn, grab the gold Ranger circle (every weapon launches from it), pull back and release;
 *     drag back to the grab point (✕) or tap a second finger to cancel.
 *   - Every other drag (and the mouse wheel) pans the battlefield with momentum and never fires.
 *
 * Intentions only: aim updates go out through onAim (throttled) and a release goes out through onShoot. The server
 * resolves the shot; the renderer replays it from the authoritative state.
 */
export type CastleSiegeArenaProps = {
  readonly view: ClientView;
  /** Local clock (ms) from the room's animation loop, for the HUD timers. */
  readonly now: number;
  readonly onAim: (angleDeg: number, power: number, weapon: WeaponId) => void;
  readonly onShoot: (angleDeg: number, power: number, weapon: WeaponId) => void;
  readonly onLeave?: () => void;
};

const DOCK_ORDER: readonly WeaponId[] = ["ballista_arrow", "arcane_fireball", "catapult_boulder", "dragon_strike"];
/** Responsive full-power drag distance: effortless 100% pull on phones (120–165 CSS px). */
const fullPowerDragPx = (): number => {
  const w = typeof window !== "undefined" ? (window.visualViewport?.width ?? window.innerWidth) : 800;
  return Math.min(165, Math.max(120, Math.round(w * 0.22)));
};
const TAP_SLOP_PX = 6;
const MIN_SHOT_POWER = 0.08;

type Drag = { kind: "aim" | "pan"; pointerId: number; start: Point; cur: Point; lastX: number; moved: boolean; samples: { x: number; t: number }[] };
type EffectId = "vortex" | "dragon" | "bloodmoon" | "darkmoon" | "storm" | "lightning" | "mist";
type EffectChip = { readonly id: EffectId; readonly icon: string; readonly status: string };
type GuideTab = "effects" | "weapons" | "damage";

/** Plain-English copy for every effect: the ⓘ pill tag, and the arrival / departure announcement lines. */
type EffectCopy = { readonly name: string; readonly tag: string; readonly line: string; readonly outTitle: string; readonly outLine: string; readonly anim: string; readonly glow: string };
function effectCopy(kind: AnnounceKind, team: string, windMph = 0): EffectCopy {
  switch (kind) {
    case "wind":
      return { name: "Wind · " + windMph + " mph", tag: windMph + " mph", line: "Steady all match — pushes light arrows most, heavy boulders least", outTitle: "Wind Calms", outLine: "Shots fly on pure gravity", anim: "cs-chip-in", glow: "rgba(150,200,255,0.4)" };
    case "tornado":
      return { name: "Tornado", tag: "2× Damage", line: "Supercharges shots: faster, glowing, 2× damage", outTitle: "Tornado Dissipates", outLine: "Shots fly straight again", anim: "cs-spin-up", glow: "rgba(110,240,230,0.35)" };
    case "dragon":
      return { name: "River Dragon", tag: "Blocks Shots", line: "Patrols the river — hit it and it strikes back", outTitle: "River Dragon Leaves", outLine: "The sky over the river is clear", anim: "cs-swoop", glow: "rgba(255,150,80,0.35)" };
    case "blood_moon":
      return { name: "Blood Moon", tag: "Anti-Gravity", line: "Anti-Gravity (strong upward pull) — shots curve upward instead of dropping", outTitle: "Blood Moon Fades", outLine: "Gravity pulls downward again", anim: "cs-moon-rise", glow: "rgba(255,70,60,0.42)" };
    case "dark_moon":
      return { name: "Dark Moon", tag: "Heavy Gravity", line: "Heavy gravity — shots drop faster", outTitle: "Dark Moon Fades", outLine: "Gravity is back to normal", anim: "cs-moon-sink", glow: "rgba(140,100,255,0.45)" };
    case "heavy_storm":
      return { name: "Heavy Storm", tag: "Slows Shots", line: "Driving rain slows down light shots", outTitle: "Heavy Storm Clears", outLine: "Shots fly freely again", anim: "cs-flash", glow: "rgba(170,200,255,0.35)" };
    case "lightning_storm":
      return { name: "Lightning Storm", tag: "2× Charge", line: "Aim through 4–6 sky lightning orbs (+10% speed, stackable 2× dmg!)", outTitle: "Lightning Storm Clears", outLine: "The sky bubbles fade away", anim: "cs-flash", glow: "rgba(90,220,255,0.48)" };
    case "mist":
      return { name: "Arcane Mist", tag: "Hides " + team, line: "Hides " + team + "'s castle from enemy view", outTitle: "Arcane Mist Clears", outLine: team + "'s castle is visible again", anim: "cs-chip-in", glow: "rgba(200,180,255,0.4)" };
  }
}

/** The single active global effect (plus any Arcane Mist) for the extended yellow ⓘ pill. */
function activeGlobal(s: RoomState): Exclude<AnnounceKind, "mist" | "wind"> | null {
  if (s.worldEvent.kind !== "none") return s.worldEvent.kind;
  if (s.skyWeather.kind !== "clear") return s.skyWeather.kind;
  return null;
}
function mistTeams(s: RoomState): TeamId[] {
  return (["A", "B"] as const).filter((t) => s.arcaneMist[t].activeTurnsLeft > 0);
}
const TURN_MS = GAME_PACING.TURN_MS;
const TURN_WARNING_S = GAME_PACING.TURN_WARNING_S;

/**
 * Centered Apple-style announcement card: icon, title, one plain-English line and a slim countdown bar that shows how
 * long the center-camera showcase lasts. Departures are quieter (dimmer, no glow).
 */
function AnnounceCard({ announce, copy, windDeg, elapsed }: { readonly announce: AnnounceInfo; readonly copy: EffectCopy; readonly windDeg: number; readonly elapsed: () => number | null }) {
  const out = announce.mode === "out";
  // The countdown bar is driven by the renderer's own showcase clock (not an independent CSS timer), so it starts full
  // the frame the announcement starts and drains exactly as long as the center-camera showcase lasts.
  const barRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    let raf = 0;
    const tick = (): void => {
      const t = elapsed();
      const k = t === null ? 0 : Math.min(1, Math.max(0, 1 - t / announce.dur));
      if (barRef.current) barRef.current.style.transform = "scaleX(" + k.toFixed(4) + ")";
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [announce.key, announce.dur, elapsed]);
  const style: CSSProperties = {
    ...glass,
    background: out ? "rgba(14,16,30,0.6)" : "rgba(14,16,30,0.72)",
    boxShadow: out ? "0 10px 30px rgba(0,0,0,0.3)" : "0 12px 40px rgba(0,0,0,0.35), 0 0 38px " + copy.glow,
    ["--cs-dur" as string]: announce.dur + "s",
  };
  return (
    <div className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4" style={{ top: "30%" }}>
      <div key={announce.key} className="cs-announce relative flex max-w-[440px] items-center gap-3 overflow-hidden rounded-[22px] py-3.5 pl-3.5 pr-5" style={style} role="status" aria-live="polite">
        <span className={"grid h-12 w-12 shrink-0 place-items-center rounded-full bg-white/[0.08] " + (out ? "opacity-70" : copy.anim)}>
          <EffectIcon kind={announce.kind} size={30} />
        </span>
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="inline-flex items-center gap-2 text-[18px] font-semibold tracking-[-0.2px]">
            {out ? copy.outTitle : copy.name}
            {announce.kind === "wind" && !out ? <WindVector deg={windDeg} size={20} /> : null}
          </span>
          <span className="mt-0.5 text-[14px] font-medium opacity-80">{out ? copy.outLine : copy.line}</span>
        </span>
        <span ref={barRef} className="cs-progress absolute inset-x-0 bottom-0 h-[3px] origin-left" style={{ transform: "scaleX(1)", background: out ? "rgba(255,255,255,0.35)" : "rgba(255,214,130,0.9)" }} />
      </div>
    </div>
  );
}

/** Last 10 s of a turn: one crisp tick per second (higher on 3, 2, 1), in sync with the timer's visual pop. */
function CountdownTicks({ warn, secondsLeft }: { readonly warn: boolean; readonly secondsLeft: number }): null {
  const last = useRef<number | null>(null);
  useEffect(() => {
    if (!warn) {
      last.current = null;
      return;
    }
    if (last.current === secondsLeft) return;
    last.current = secondsLeft;
    void gameAudio().play(secondsLeft <= 3 ? "timer_tick_hi" : "timer_tick");
  }, [warn, secondsLeft]);
  return null;
}

/** Plain-English direction a screen-space wind blows toward (y down): "right", "up-left", ... */
function compass(x: number, y: number): string {
  const h = Math.abs(x) > Math.hypot(x, y) * 0.38 ? (x > 0 ? "right" : "left") : "";
  const v = Math.abs(y) > Math.hypot(x, y) * 0.38 ? (y > 0 ? "down" : "up") : "";
  return v && h ? v + "-" + h : v || h || "calm";
}

/** m:ss for the turn timer. */
const clock = (sec: number): string => Math.floor(sec / 60) + ":" + String(Math.max(0, Math.floor(sec % 60))).padStart(2, "0");

const glass: CSSProperties = {
  background: "rgba(12, 16, 28, 0.62)",
  backdropFilter: "blur(12px) saturate(140%)",
  WebkitBackdropFilter: "blur(12px) saturate(140%)",
  border: "1px solid rgba(255,255,255,0.14)",
  color: "#F1F5F9",
};

const roundsText = (turns: number): string => {
  const n = Math.max(1, Math.ceil(turns / 2));
  return n === 1 ? "1 round left" : n + " rounds left";
};

function effectChips(s: RoomState, names: Readonly<Record<TeamId, string>>): EffectChip[] {
  const out: EffectChip[] = [];
  if (s.worldEvent.kind === "tornado") out.push({ id: "vortex", icon: "🌪️", status: roundsText(s.worldEvent.turnsLeft) });
  if (s.worldEvent.kind === "dragon") out.push({ id: "dragon", icon: "🐉", status: roundsText(s.worldEvent.turnsLeft) });
  if (s.skyWeather.kind === "blood_moon") out.push({ id: "bloodmoon", icon: "🌕", status: roundsText(s.skyWeather.turnsLeft) });
  if (s.skyWeather.kind === "dark_moon") out.push({ id: "darkmoon", icon: "🌑", status: roundsText(s.skyWeather.turnsLeft) });
  if (s.skyWeather.kind === "heavy_storm") out.push({ id: "storm", icon: "🌧️", status: roundsText(s.skyWeather.turnsLeft) });
  if (s.skyWeather.kind === "lightning_storm") out.push({ id: "lightning", icon: "⚡", status: roundsText(s.skyWeather.turnsLeft) });
  for (const t of ["A", "B"] as const) {
    const m = s.arcaneMist[t];
    if (m.activeTurnsLeft > 0) out.push({ id: "mist", icon: "🌫️", status: names[t] + " · " + roundsText(m.activeTurnsLeft) });
  }
  return out;
}

/** One global effect at a time, each for 2–3 rounds; Arcane Mist is the only thing that can overlap. */
const EFFECT_GUIDE: readonly (readonly [EffectId, string, string])[] = [
  ["vortex", "🌪️ Tornado", "Inhales shots, whirls them 1–2 loops, then slingshots them forward (0–5° up), faster and glowing, for 2× damage."],
  ["dragon", "🐉 River Dragon", "Patrols the river and blocks shots — hit him and he strikes your castle back."],
  ["bloodmoon", "🌕 Blood Moon", "Anti-Gravity (strong upward pull) — shots curve sharply upward. Aim lower to arc up into the enemy castle."],
  ["darkmoon", "🌑 Dark Moon", "Heavy gravity — shots drop faster. Aim higher or harder."],
  ["storm", "🌧️ Heavy Storm", "Driving rain slows light shots; Boulders punch through."],
  ["lightning", "⚡ Lightning Storm", "4–6 sky lightning orbs (+10% speed, stackable 2× dmg — hit multiple orbs for 4×, 8×+!)."],
  ["mist", "🌫️ Arcane Mist", "Hides a trailing castle from enemy view."],
];

const WEAPON_GUIDE: Readonly<Record<WeaponId, { readonly name: string; readonly perch: string; readonly tip: string }>> = {
  ballista_arrow: { name: "Ballista Arrow", perch: "Light", tip: "Fast, flattest arc — wind pushes it most." },
  arcane_fireball: { name: "Arcane Fireball", perch: "Medium", tip: "Classic arc, splash and Burn chance." },
  catapult_boulder: { name: "Catapult Boulder", perch: "Heavy", tip: "Steep heavy drop, shrugs off wind and storms." },
  dragon_strike: { name: "Dragon Strike", perch: "Medium-heavy", tip: "Finisher — skips your next turn." },
};

function hpColor(pct: number): string {
  return pct > 0.65 ? "#6CCB5F" : pct >= 0.3 ? "#F2B33D" : "#EE5A4A";
}

/** Crisp 2D wind unit vector: an arrow rotated to the exact screen-space wind direction (0° = right, 90° = down). */
function WindVector({ deg, size = 14 }: { readonly deg: number; readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false" className="shrink-0" style={{ transform: `rotate(${deg}deg)`, transition: "transform 0.6s cubic-bezier(0.22,1,0.36,1)" }}>
      <path d="M2 8 H13.2" stroke="#9CC8FF" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M9.4 4 L13.6 8 L9.4 12" stroke="#9CC8FF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function WindGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M1.5 6 H10 a2.2 2.2 0 1 0 -2.2 -2.2" stroke="#9CC8FF" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M1.5 10 H12.5 a2 2 0 1 1 -2 2" stroke="#9CC8FF" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function CastleSiegeArena({ view, now, onAim, onShoot, onLeave }: CastleSiegeArenaProps) {
  const s = view.state;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<ArenaRenderer | null>(null);
  const [vv, setVv] = useState<{ height: number; offsetTop: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const canFullscreen = typeof document !== "undefined" && Boolean(document.fullscreenEnabled);
  const dragRef = useRef<Drag | null>(null);
  const aimThrottleRef = useRef<AimStreamThrottle | null>(null);
  const aimTrailingRef = useRef<number | null>(null);
  const onAimRef = useRef(onAim);
  useEffect(() => {
    onAimRef.current = onAim;
  }, [onAim]);
  const [weapon, setWeapon] = useState<WeaponId>("ballista_arrow");
  // Aim posture and the cancel-hover flag live in refs: pointermove must never re-render React (the canvas reads them).
  const aimRef = useRef<{ angleDeg: number; power: number }>({ angleDeg: 45, power: 0.6 });
  const aimCancelRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [announce, setAnnounce] = useState<AnnounceInfo | null>(null);
  /** Seconds into the live announcement on the renderer's clock (null when none is playing). */
  const announceElapsed = useCallback((): number | null => rendererRef.current?.hud().announce?.t ?? null, []);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<GuideTab>("effects");
  const muted = useSyncExternalStore(
    (cb) => gameAudio().subscribe(cb),
    () => gameAudio().isMuted,
    () => false,
  );

  const me = s?.players.find((p) => p.userId === view.you) ?? null;
  const myTeam: TeamId | null = me?.team ?? null;
  const names = useMemo<Record<TeamId, string>>(() => (s ? { A: resolveTeamName(s, "A"), B: resolveTeamName(s, "B") } : { A: "Team A", B: "Team B" }), [s]);
  const myTurn = isMyTurn(view);
  const dragonLocked = s?.worldEvent.kind === "dragon";
  const activeWeapon: WeaponId = dragonLocked && weapon === "dragon_strike" ? "ballista_arrow" : weapon;
  const activeWeaponRef = useRef(activeWeapon);
  useEffect(() => {
    activeWeaponRef.current = activeWeapon;
  });

  // Everything the renderer reads each frame (refreshed after every React render).
  const inputRef = useRef<ArenaFrameInput | null>(null);
  const dragScreenRef = useRef<{ origin: Point | null; point: Point | null }>({ origin: null, point: null });
  useEffect(() => {
    if (!s) return;
    inputRef.current = {
      state: s,
      animation: view.animation,
      serverOffsetMs: view.serverOffsetMs,
      myTeam,
      names,
      myWeapon: activeWeapon,
      myAim: aimRef.current,
      remoteAim:
        view.remoteAim && s.turn && view.remoteAim.userId !== view.you && view.remoteAim.userId === s.turn.shooterId
          ? { angleDeg: view.remoteAim.angleDeg, power: view.remoteAim.power, weapon: view.remoteAim.weapon }
          : null,
      dragging,
      dragOriginScreen: dragScreenRef.current.origin,
      dragPointScreen: dragScreenRef.current.point,
      myTurn: isMyTurn(view),
      aimCancel: aimCancelRef.current,
    };
  });

  const hasState = s !== null;
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!hasState || !canvas || !wrap || !inputRef.current) return;
    const r = createArenaRenderer(
      canvas,
      wrap,
      () => {
        const inp = inputRef.current;
        if (!inp) throw new Error("arena input missing");
        return { ...inp, myAim: aimRef.current, aimCancel: aimCancelRef.current, dragOriginScreen: dragScreenRef.current.origin, dragPointScreen: dragScreenRef.current.point };
      },
      setAnnounce,
    );
    rendererRef.current = r;
    return () => {
      r.destroy();
      rendererRef.current = null;
    };
  }, [hasState]);

  // Lock document scroll & theme-color while the arena is mounted, and keep root synced to visualViewport on iOS.
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    html.setAttribute("data-cs-arena", "true");
    body.setAttribute("data-cs-arena", "true");

    let themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    let createdMeta = false;
    const prevThemeColor = themeMeta?.getAttribute("content") ?? null;
    if (!themeMeta) {
      themeMeta = document.createElement("meta");
      themeMeta.name = "theme-color";
      document.head.appendChild(themeMeta);
      createdMeta = true;
    }
    themeMeta.setAttribute("content", "#0E1230");

    const updateViewport = (): void => {
      const vp = window.visualViewport;
      if (vp) {
        const nextH = Math.round(vp.height);
        const nextTop = Math.round(vp.offsetTop);
        setVv((prev) => (prev && prev.height === nextH && prev.offsetTop === nextTop ? prev : { height: nextH, offsetTop: nextTop }));
      } else {
        setVv(null);
      }
    };
    const syncAndNudge = (): void => {
      updateViewport();
      window.scrollTo(0, 1);
    };

    syncAndNudge();
    const vp = window.visualViewport;
    vp?.addEventListener("resize", syncAndNudge);
    vp?.addEventListener("scroll", updateViewport);
    window.addEventListener("orientationchange", syncAndNudge);
    window.addEventListener("resize", updateViewport);

    return () => {
      html.removeAttribute("data-cs-arena");
      body.removeAttribute("data-cs-arena");
      if (createdMeta) {
        themeMeta?.remove();
      } else if (themeMeta) {
        if (prevThemeColor !== null) themeMeta.setAttribute("content", prevThemeColor);
        else themeMeta.removeAttribute("content");
      }
      vp?.removeEventListener("resize", syncAndNudge);
      vp?.removeEventListener("scroll", updateViewport);
      window.removeEventListener("orientationchange", syncAndNudge);
      window.removeEventListener("resize", updateViewport);
    };
  }, []);

  // Block rubber-band scroll and iOS pinch-zoom gestures on the arena root, except inside the scrollable guide body.
  useEffect(() => {
    const root = rootRef.current;
    if (!hasState || !root) return;
    const onTouchMove = (e: TouchEvent): void => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('button, [role="tab"], [role="button"], a, input, [data-guide-scroll="true"]')) return;
      if (e.cancelable) e.preventDefault();
    };
    const onGestureStart = (e: Event): void => {
      if (e.cancelable) e.preventDefault();
    };
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    root.addEventListener("gesturestart", onGestureStart, { passive: false });
    return () => {
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("gesturestart", onGestureStart);
    };
  }, [hasState]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onFsChange = (): void => setIsFullscreen(Boolean(document.fullscreenElement));
    onFsChange();
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback((): void => {
    if (typeof document === "undefined" || !document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      const el = rootRef.current ?? document.documentElement;
      void el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  // Unlock Web Audio on the first gesture anywhere (iOS needs it inside a real gesture).
  useEffect(() => {
    const unlock = (): void => gameAudio().unlock();
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("touchend", unlock, true);
    window.addEventListener("keydown", unlock, true);
    return () => {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("touchend", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    };
  }, []);

  const localPoint = (e: ReactPointerEvent<HTMLElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  // Live aim streaming (~180 ms leading + trailing throttle). Ephemeral: the server relays it, never stores it.
  const clearTrailing = useCallback((): void => {
    if (aimTrailingRef.current !== null) {
      window.clearTimeout(aimTrailingRef.current);
      aimTrailingRef.current = null;
    }
  }, []);

  const streamAim = useCallback(
    (frame: AimFrame, immediate: boolean): void => {
      const throttle = (aimThrottleRef.current ??= new AimStreamThrottle());
      const out = throttle.offer(frame, performance.now(), immediate);
      if (out.send) {
        clearTrailing();
        onAimRef.current(out.send.angleDeg, out.send.power, out.send.weapon);
        return;
      }
      if (out.trailingInMs !== null && aimTrailingRef.current === null) {
        const fire = (): void => {
          aimTrailingRef.current = null;
          const t = aimThrottleRef.current;
          if (!t) return;
          const f = t.flush(performance.now());
          if (f.send) onAimRef.current(f.send.angleDeg, f.send.power, f.send.weapon);
          else if (f.trailingInMs !== null) aimTrailingRef.current = window.setTimeout(fire, f.trailingInMs);
        };
        aimTrailingRef.current = window.setTimeout(fire, out.trailingInMs);
      }
    },
    [clearTrailing],
  );

  useEffect(() => () => clearTrailing(), [clearTrailing]);

  // Announce the current weapon as soon as my turn starts, so everyone sees my perch before I drag.
  const turnKey = myTurn && s?.turn ? s.turn.number : null;
  useEffect(() => {
    if (turnKey === null) {
      aimThrottleRef.current?.cancelPending();
      clearTrailing();
      return;
    }
    streamAim({ angleDeg: aimRef.current.angleDeg, power: aimRef.current.power, weapon: activeWeaponRef.current }, true);
    // Only when the turn itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnKey]);

  // If the Dragon locks mid-turn and my selection falls back to the Ballista, tell everyone.
  const prevActiveWeaponRef = useRef(activeWeapon);
  useEffect(() => {
    const prev = prevActiveWeaponRef.current;
    prevActiveWeaponRef.current = activeWeapon;
    if (prev !== activeWeapon && myTurn) streamAim({ angleDeg: aimRef.current.angleDeg, power: aimRef.current.power, weapon: activeWeapon }, true);
  }, [activeWeapon, myTurn, streamAim]);

  const updateAim = useCallback(
    (d: Drag): { angleDeg: number; power: number } => {
      const dir = myTeam === "B" ? -1 : 1;
      // Relative aiming: the vector from the touch start to the pointer. Pull back + down = shoot forward + up.
      const back = (d.start.x - d.cur.x) * dir;
      const up = d.cur.y - d.start.y;
      const angle = (Math.atan2(up, Math.abs(back)) * 180) / Math.PI;
      const next = { angleDeg: Math.round(clampAngle(angle)), power: Math.round(clampPower(Math.hypot(back, up) / fullPowerDragPx()) * 100) / 100 };
      dragScreenRef.current = { origin: d.start, point: d.cur };
      aimRef.current = next;
      streamAim({ ...next, weapon: activeWeapon }, false);
      return next;
    },
    [myTeam, streamAim, activeWeapon],
  );

  /** Abort the aim in progress: no shot, the first finger's release is ignored, the trailing aim frame is dropped. */
  const cancelAim = (): void => {
    dragRef.current = null;
    aimCancelRef.current = false;
    dragScreenRef.current = { origin: null, point: null };
    setDragging(false);
    aimThrottleRef.current?.cancelPending();
    clearTrailing();
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // A second finger anywhere while aiming cancels the shot at once.
    if (secondPointerCancels(dragRef.current, e.pointerId)) {
      cancelAim();
      void gameAudio().play("ui_switch");
      return;
    }
    if (e.button !== 0 && e.pointerType === "mouse") return;
    // One drag at a time (a second finger never hijacks a pan in progress).
    if (dragRef.current) return;
    const p = localPoint(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    const r = rendererRef.current;
    // Aim only when the drag starts on your own castle / active perch; everything else pans and can never fire.
    // Downtime (flights, post-shot beat, announcements, camera glides, before the turn clock) never starts an aim.
    const kind: Drag["kind"] = pointerDownIntent(myTurn && (r?.canAim() ?? false), r?.aimZoneHit(p) ?? false);
    const d: Drag = { kind, pointerId: e.pointerId, start: p, cur: p, lastX: p.x, moved: false, samples: [{ x: p.x, t: e.timeStamp }] };
    dragRef.current = d;
    r?.stopMomentum();
    if (kind === "aim") {
      setDragging(true);
      aimCancelRef.current = false;
      dragScreenRef.current = { origin: p, point: p };
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const p = localPoint(e);
    d.cur = p;
    if (Math.hypot(p.x - d.start.x, p.y - d.start.y) > TAP_SLOP_PX) d.moved = true;
    if (d.kind === "aim") {
      if (!myTurn) return;
      // Something started (an announcement, a flight, ...) mid-drag: drop the aim cleanly, never fire it.
      if (!(rendererRef.current?.canAim() ?? false)) {
        cancelAim();
        return;
      }
      updateAim(d);
      aimCancelRef.current = d.moved && isAimCancelled(d.start, p);
    } else {
      rendererRef.current?.panBy(d.lastX - p.x);
      d.lastX = p.x;
      d.samples.push({ x: p.x, t: e.timeStamp });
      if (d.samples.length > 12) d.samples.shift();
    }
  };

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>): void => {
    // Trackpad swipes / mouse wheels pan the battlefield (vertical wheel maps to horizontal pan).
    const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (dx !== 0) rendererRef.current?.panBy(e.deltaMode === 1 ? dx * 16 : dx);
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (d.kind !== "aim") {
      if (!cancelled && d.moved) rendererRef.current?.fling(flingVelocity([...d.samples, { x: localPoint(e).x, t: e.timeStamp }]));
      return;
    }
    setDragging(false);
    aimCancelRef.current = false;
    dragScreenRef.current = { origin: null, point: null };
    // Released on the ✕ badge at the grab point = cancel (no shot).
    const ready = rendererRef.current?.canAim() ?? false;
    if (!ready || !releaseFires({ myTurn, moved: d.moved, cancelled, start: d.start, end: localPoint(e), power: 1, minPower: 0 })) {
      // Cancelled / tapped: drop any queued trailing aim.
      aimThrottleRef.current?.cancelPending();
      clearTrailing();
      return;
    }
    const final = updateAim(d);
    // The SHOOT carries the final posture; a queued trailing AIM is redundant.
    aimThrottleRef.current?.cancelPending();
    clearTrailing();
    // A plain tap never fires; a tiny pull is ignored too.
    if (final.power >= MIN_SHOT_POWER) onShoot(final.angleDeg, final.power, activeWeapon);
  };

  const chooseWeapon = (w: WeaponId): void => {
    if (w === "dragon_strike" && dragonLocked) return;
    if (w !== weapon) void gameAudio().play("ui_switch");
    setWeapon(w);
    // Weapon switches are broadcast immediately so others see the Dragon / unit swap at once.
    if (myTurn) streamAim({ angleDeg: aimRef.current.angleDeg, power: aimRef.current.power, weapon: w }, true);
  };

  if (!s) return null;

  const chips = effectChips(s, names);
  const live = s.phase === "playing";
  const globalFx = live ? activeGlobal(s) : null;
  const mists = live ? mistTeams(s) : [];
  const pillKind: AnnounceKind | null = globalFx ?? (mists.length > 0 ? "mist" : null);
  const pillCopy = pillKind ? effectCopy(pillKind, names[mists[0] ?? "A"]) : null;
  const windOn = s.matchConfig.windEnabled;
  const windX = s.turn?.wind ?? 0;
  const windYv = s.turn?.windY ?? 0;
  const windMph = windToMph(windX, windYv);
  const windDeg = windAngleDeg(windX, windYv);
  const windText = windMph === 0 ? "Calm" : windMph + " mph " + compass(windX, windYv);
  const serverNow = now + view.serverOffsetMs;
  const matchSec = s.startedAt ? ((s.finishedAt ?? serverNow) - s.startedAt) / 1000 : 0;
  // The turn clock starts after any effect showcase; before that it simply shows the full minute.
  const secondsLeft = Math.min(TURN_MS / 1000, Math.max(0, turnSecondsLeft(view, now)));
  const turnStarted = s.turn !== null && serverNow >= s.turn.startedAt;
  const isAiTurn = s.turn?.shooterId === AI_SHOOTER_ID;
  const warn = turnStarted && !isAiTurn && secondsLeft <= TURN_WARNING_S && secondsLeft > 0;
  const shooter = s.turn ? s.players.find((p) => p.userId === s.turn?.shooterId) : undefined;
  const showTurnPill = s.phase === "playing" && s.turn !== null && !view.animation;
  const canPickWeapon = myTeam !== null && s.phase === "playing";

  return (
    <div
      ref={rootRef}
      className="fixed inset-x-0 top-0 z-20 w-full select-none overflow-hidden bg-[#0E1230]"
      style={{
        height: vv ? `${vv.height}px` : "100dvh",
        top: vv ? `${vv.offsetTop}px` : 0,
        touchAction: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      }}
    >
      <div
        ref={wrapRef}
        className="absolute inset-0"
        style={{ touchAction: "none", cursor: dragging ? "grabbing" : "grab" }}
        onPointerDown={onPointerDown}
        onWheel={onWheel}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => endDrag(e, false)}
        onPointerCancel={(e) => endDrag(e, true)}
        onContextMenu={(e) => e.preventDefault()}
        aria-label="Arena. On your turn, drag from your castle and release to shoot. Drag elsewhere to look around."
        role="application"
      >
        <canvas ref={canvasRef} className="block h-full w-full" />
      </div>

      {/* Top HUD */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-2"
        style={{ paddingTop: "max(8px, env(safe-area-inset-top))", paddingLeft: "max(10px, env(safe-area-inset-left))", paddingRight: "max(10px, env(safe-area-inset-right))" }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {onLeave ? (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={onLeave}
              aria-label="Leave match"
              className="pointer-events-auto relative grid h-8 w-8 shrink-0 place-items-center rounded-full transition-transform duration-300 active:scale-90 before:absolute before:-inset-1.5 before:content-['']"
              style={{ ...glass, touchAction: "manipulation" }}
            >
              <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" aria-hidden="true">
                <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          ) : null}
          <div className="inline-flex h-7 min-w-0 items-center gap-2 rounded-full px-2.5 text-[11px] font-bold tabular-nums" style={glass}>
            {(["A", "B"] as const).map((t, i) => {
              const c = s.castles[t];
              const pct = Math.max(0, Math.min(1, c.hp / Math.max(1, c.maxHp)));
              const on = s.turn?.team === t && s.phase === "playing";
              return (
                <span key={t} className="inline-flex min-w-0 items-center gap-1.5" style={{ opacity: on ? 1 : 0.72 }}>
                  {i === 1 ? <span className="opacity-30">|</span> : null}
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TEAM_COLOR[t], boxShadow: on ? "0 0 8px " + TEAM_COLOR[t] : "none" }} />
                  <span className="hidden max-w-[88px] truncate font-semibold sm:inline [@media(max-height:480px)]:hidden">{names[t]}</span>
                  <span className="inline-block h-[3px] w-6 overflow-hidden rounded-full bg-white/15 sm:w-9">
                    <span className="block h-full rounded-full transition-[width] duration-700 ease-out-expo" style={{ width: pct * 100 + "%", background: hpColor(pct) }} />
                  </span>
                  <span>{c.hp}</span>
                </span>
              );
            })}
            <span className="opacity-30">·</span>
            <span className="font-semibold">{fmtTime(matchSec)}</span>
          </div>
        </div>


        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              setGuideTab("effects");
              setGuideOpen((o) => !o);
            }}
            aria-label={pillCopy ? "Active effect: " + pillCopy.name + ", " + pillCopy.tag + ". Open the player guide" : "Player guide"}
            aria-expanded={guideOpen}
            className="cs-info-pill pointer-events-auto relative inline-flex h-8 min-w-[36px] max-w-[62vw] items-center justify-center rounded-full px-2.5 text-[12px] font-bold tabular-nums active:scale-95 before:absolute before:-inset-1.5 before:content-['']"
            style={
              pillCopy
                ? { ...glass, touchAction: "manipulation", background: "linear-gradient(180deg, rgba(242,179,61,0.34), rgba(242,179,61,0.2))", border: "1px solid rgba(255,204,92,0.95)", color: "#FFF4D6", boxShadow: "0 0 16px rgba(242,179,61,0.35)" }
                : { ...glass, touchAction: "manipulation" }
            }
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="shrink-0">
                <circle cx="10" cy="10" r="8.2" stroke="currentColor" strokeWidth="1.6" />
                <path d="M10 9 V14.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                <circle cx="10" cy="6.2" r="1.1" fill="currentColor" />
              </svg>
              {windOn ? (
                <span className="inline-flex shrink-0 items-center gap-1" aria-label={"Wind " + windText}>
                  <WindVector deg={windDeg} />
                  <span className="tabular-nums">{windMph}</span>
                </span>
              ) : null}
              {windOn && pillCopy ? <span className="opacity-50">·</span> : null}
              {pillKind && pillCopy ? (
                <span key={pillKind} className="cs-chip-in inline-flex min-w-0 items-center gap-1">
                  <EffectIcon kind={pillKind} size={15} />
                  <span className="truncate">{pillCopy.name}</span>
                  <span className="hidden opacity-60 min-[420px]:inline">·</span>
                  <span className="hidden font-semibold opacity-90 min-[420px]:inline">{pillCopy.tag}</span>
                  {globalFx && mists.length > 0 ? <span className="font-semibold opacity-90">+ Mist</span> : null}
                </span>
              ) : null}
            </span>
          </button>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => gameAudio().toggleMuted()}
            aria-label={muted ? "Sound off" : "Sound on"}
            aria-pressed={!muted}
            className="pointer-events-auto relative grid h-8 w-8 place-items-center rounded-full transition-transform duration-300 active:scale-90 before:absolute before:-inset-1.5 before:content-['']"
            style={{ ...glass, touchAction: "manipulation" }}
          >
            <SoundIcon muted={muted} size={15} />
          </button>
          {canFullscreen ? (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              aria-pressed={isFullscreen}
              title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              className="pointer-events-auto relative grid h-8 w-8 place-items-center rounded-full transition-transform duration-300 active:scale-90 before:absolute before:-inset-1.5 before:content-['']"
              style={{ ...glass, touchAction: "manipulation" }}
            >
              {isFullscreen ? (
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path d="M7.5 3.5V7.5H3.5M12.5 3.5V7.5H16.5M7.5 16.5V12.5H3.5M12.5 16.5V12.5H16.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path d="M3.5 7.5V3.5H7.5M16.5 7.5V3.5H12.5M3.5 12.5V16.5H7.5M16.5 12.5V16.5H12.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
          ) : null}
        </div>
      </div>

      <CountdownTicks warn={warn && showTurnPill} secondsLeft={secondsLeft} />
      {/* Last 10 s of a turn: an unmistakable red countdown badge that pops every second (top center, below the HUD row). */}
      {warn && showTurnPill ? (
        <div className="pointer-events-none absolute inset-x-0 z-10 flex justify-center" style={{ top: "calc(max(8px, env(safe-area-inset-top)) + 38px)" }} aria-live="assertive">
          <span key={secondsLeft} className="cs-timer-pop inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[17px] font-bold tabular-nums" style={{ background: "rgba(214,48,40,0.9)", border: "1px solid rgba(255,170,160,0.95)", color: "#FFFFFF" }}>
            <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="11" r="7" stroke="currentColor" strokeWidth="1.8" />
              <path d="M10 7.5 V11 L12.4 12.6 M8 2.5 H12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
            {clock(secondsLeft)}
          </span>
        </div>
      ) : null}

      {/* Effect arrival / departure announcement (every camera showcases the map center meanwhile) */}
      {announce ? (
        <AnnounceCard announce={announce} copy={effectCopy(announce.kind, names[announce.team ?? "A"], windMph)} windDeg={windDeg} elapsed={announceElapsed} />
      ) : null}

      {/* Player guide */}
      {guideOpen ? (
        <>
          <div
            className="fixed inset-0 z-20"
            style={{ touchAction: "manipulation" }}
            onPointerDown={(e) => {
              e.stopPropagation();
              setGuideOpen(false);
            }}
            aria-hidden="true"
          />
          <div
            className="pop absolute z-30 flex w-[340px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-[18px] text-[12px] leading-[1.4]"
            style={{ ...glass, right: "max(10px, env(safe-area-inset-right))", top: "calc(max(8px, env(safe-area-inset-top)) + 42px)", maxHeight: vv ? `${Math.max(160, vv.height - 58)}px` : "calc(100dvh - 64px)", background: "rgba(18,20,40,0.88)", color: "#F4F1FF", boxShadow: "0 10px 34px rgba(0,0,0,0.34)" }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-3 pb-1.5 pt-2.5">
              <span className="text-[13px] font-bold">Player Guide</span>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                aria-label="Close guide"
                className="grid h-8 w-8 place-items-center rounded-full bg-white/10 text-[13px] active:scale-90"
                style={{ touchAction: "manipulation" }}
              >
                ✕
              </button>
            </div>
            <div className="mx-3 mb-2 flex gap-0.5 rounded-full bg-white/10 p-0.5" role="tablist">
              {(
                [
                  ["effects", "Active Effects"],
                  ["weapons", "Weapons"],
                  ["damage", "Damage & Rules"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={guideTab === id}
                  onClick={() => setGuideTab(id)}
                  className="flex-1 whitespace-nowrap rounded-full px-1 py-1.5 text-[11px] transition-colors duration-300"
                  style={{ touchAction: "manipulation", fontWeight: guideTab === id ? 800 : 600, background: guideTab === id ? "#FFFFFF" : "transparent", color: guideTab === id ? "#111114" : "rgba(244,241,255,0.72)", boxShadow: guideTab === id ? "0 1px 4px rgba(0,0,0,0.35)" : "none" }}
                >
                  {label}
                </button>
              ))}
            </div>
          <div data-guide-scroll="true" className="overflow-y-auto px-3 pb-3" style={{ touchAction: "pan-y", WebkitOverflowScrolling: "touch" }}>
            {guideTab === "effects" ? (
              <div>
                <div className="mb-1.5 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1.5">
                  <div className="flex items-center gap-2">
                    <WindGlyph />
                    <span className="font-bold">Wind</span>
                    {windOn ? (
                      <b className="inline-flex items-center gap-1 tabular-nums">
                        <WindVector deg={windDeg} />
                        {windMph} mph
                      </b>
                    ) : (
                      <b>Off</b>
                    )}
                  </div>
                  <div className="opacity-90">
                    {windOn
                      ? "Blows in the arrow's direction all match (" + compass(windX, windYv) + "), pushing light arrows most and heavy boulders least."
                      : "Off this match — shots fly on pure gravity."}
                  </div>
                </div>
                {EFFECT_GUIDE.map(([id, title, text]) => {
                  const act = chips.filter((e) => e.id === id);
                  const on = act.length > 0;
                  return (
                    <div
                      key={id}
                      className="mb-1.5 rounded-xl px-2.5 py-1.5"
                      style={{ background: on ? "linear-gradient(180deg, rgba(242,179,61,0.22), rgba(242,179,61,0.10))" : "rgba(255,255,255,0.04)", border: on ? "1.5px solid #F2B33D" : "1.5px solid transparent", boxShadow: on ? "0 0 14px rgba(242,179,61,0.28)" : "none", opacity: on ? 1 : 0.62 }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold">{title}</span>
                        {on ? <span className="whitespace-nowrap rounded-full bg-[#F2B33D] px-1.5 py-0.5 text-[10px] font-extrabold tracking-[0.3px] text-[#1D1D1F]">{"ACTIVE · " + act.map((e) => e.status).join(" / ")}</span> : null}
                      </div>
                      <div className="opacity-90">{text}</div>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {guideTab === "weapons" ? (
              <div>
                {DOCK_ORDER.map((id) => (
                  <div key={id} className="mb-1.5 flex items-center gap-2.5 rounded-xl bg-white/5 px-2.5 py-1.5">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/5">
                      <WeaponIcon weapon={id} size={26} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-bold">{WEAPON_GUIDE[id].name}</span>
                        <span className="whitespace-nowrap rounded-full bg-white/10 px-1.5 py-0.5 text-[11px] font-bold tabular-nums">{damageFor(id, "roof").total} dmg</span>
                      </div>
                      <div className="opacity-85">
                        <span className="opacity-70">{WEAPON_GUIDE[id].perch} · </span>
                        {WEAPON_GUIDE[id].tip}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {guideTab === "damage" ? (
              <div>
                {(
                  [
                    ["🏰 Sides (Towers)", "Glance (0.6×)"],
                    ["🏠 Top (Roofs)", "Normal (1.0×)"],
                    ["👑 Center Keep (Core)", "INSTANT KO!"],
                    ["🌙 Moonshot", "1.5×–2.5× dmg on high-arc shots (3.5s+ air time)"],
                    ["✨ Crit / Burn", "25% bonus, stacks with zone"],
                    ["🪵 Barricade", "Blocks one shot, then breaks"],
                    ["💧 River", "Splash — miss"],
                  ] as const
                ).map(([n, d]) => (
                  <div key={n} className="mb-1 flex justify-between gap-2 rounded-xl bg-white/5 px-2.5 py-1.5">
                    <span className="font-bold">{n}</span>
                    <span className="text-right opacity-80">{d}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
        </>
      ) : null}

      {showTurnPill ? (
        <div className="pointer-events-none absolute left-1/2 z-10 -translate-x-1/2" style={{ bottom: canPickWeapon ? "calc(max(8px, env(safe-area-inset-bottom)) + 54px)" : "max(8px, env(safe-area-inset-bottom))" }}>
          <button
            type="button"
            key={warn ? "warn-" + secondsLeft : "calm"}
            onClick={() => rendererRef.current?.resetCamera()}
            onPointerDown={(e) => e.stopPropagation()}
            title="Center camera on active castle"
            className={"pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[11px] font-semibold tabular-nums transition-transform duration-200 active:scale-95" + (warn ? " cs-timer-pop" : "")}
            style={warn ? { ...glass, background: "rgba(214,48,40,0.88)", border: "1px solid rgba(255,170,160,0.95)", color: "#FFFFFF" } : { ...glass, border: myTurn ? "1px solid rgba(242,179,61,0.75)" : glass.border }}
          >
            {myTurn ? (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#F2B33D]" />
            ) : (
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: s.turn ? TEAM_COLOR[s.turn.team] : "#fff" }} />
            )}
            <span className="max-w-[140px] truncate">{myTurn ? "Your turn" : s.turn?.shooterId === AI_SHOOTER_ID ? "AI" : (shooter?.name ?? names[s.turn?.team ?? "A"])}</span>
            {isAiTurn ? null : <span className={warn ? "font-bold" : "opacity-60"}>{clock(secondsLeft)}</span>}
          </button>
        </div>
      ) : null}

      {/* Icon-only weapon dock */}
      {canPickWeapon ? (
        <div className="pointer-events-none absolute inset-x-0 z-10 flex justify-center" style={{ bottom: "max(8px, env(safe-area-inset-bottom))" }}>
          <div className="pointer-events-auto inline-flex items-center gap-1 rounded-full p-1" style={{ ...glass, opacity: myTurn ? 1 : 0.78 }} role="radiogroup" aria-label="Weapon" onPointerDown={(e) => e.stopPropagation()}>
            {DOCK_ORDER.map((w) => {
              const on = activeWeapon === w;
              const locked = w === "dragon_strike" && dragonLocked;
              return (
                <button
                  key={w}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={WEAPONS[w].label}
                  title={locked ? "Dragon is in the sky" : WEAPONS[w].label}
                  disabled={locked}
                  onClick={() => chooseWeapon(w)}
                  className="relative grid h-10 w-10 place-items-center rounded-full transition-all duration-300 ease-out-expo active:scale-90 disabled:cursor-not-allowed"
                  style={{
                    background: on ? "radial-gradient(circle at 50% 40%, rgba(255,255,255,0.22), rgba(255,255,255,0.06))" : "transparent",
                    boxShadow: on ? "inset 0 0 0 1.5px rgba(242,179,61,0.9), 0 0 14px rgba(242,179,61,0.35)" : "none",
                    opacity: locked ? 0.3 : 1,
                    filter: locked ? "grayscale(1)" : "none",
                  }}
                >
                  <WeaponIcon weapon={w} size={26} />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
