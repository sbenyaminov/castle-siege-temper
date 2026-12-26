"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { GameConnection, PLAYER_NAME_MAX, type ConnectionStatus } from "@/lib/games/ws-client";
import { applyServerEvent, canStart, initialView, lobbyAiSide, startLabel, isMyTurn, reconnectingNames, tickAnimation, type ClientView } from "@/lib/games/client";
import { CASTLE_HP_PRESETS, resolveTeamName, TEAM_NAME_MAX, type MatchConfig, type RoomPlayer, type TeamIdT } from "@/lib/games/castle-siege/protocol";
import type { WeaponId } from "@/lib/games/castle-siege/weapons";
import { gameAudio } from "@/lib/games/castle-siege/audio";

import { parseGamesHost } from "@/lib/games/rooms";
import { CastleSiegeArenaSlot } from "./CastleSiegeArenaSlot";
import { onVictoryFinaleReady } from "./castle-siege/renderer";

/** HUD clock granularity (ms). */
const HUD_TICK_MS = 250;

const HOST = parseGamesHost(process.env.NEXT_PUBLIC_GAMES_HOST);

const TEAM_COLOR: Record<TeamIdT, string> = { A: "#e0524d", B: "#4caf50" };

function useMuted(): readonly [boolean, () => void] {
  const muted = useSyncExternalStore(
    (cb) => gameAudio().subscribe(cb),
    () => gameAudio().isMuted,
    () => false,
  );
  const toggle = useCallback(() => {
    const a = gameAudio();
    a.unlock();
    a.toggleMuted();
  }, []);
  return [muted, toggle];
}

function MuteButton() {
  const [muted, toggle] = useMuted();
  return (
    <button type="button" onClick={toggle} aria-pressed={muted} aria-label={muted ? "Unmute" : "Mute"} className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-fill text-muted transition-all duration-300 hover:bg-fill-hover active:scale-90">
      <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" aria-hidden="true">
        <path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" fill="currentColor" />
        {muted ? (
          <path d="m15.5 9.5 5 5m0-5-5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        ) : (
          <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        )}
      </svg>
    </button>
  );
}

function StatusDot({ status }: { status: ConnectionStatus | "offline" }) {
  const color = status === "live" ? "#34c759" : status === "offline" || status === "closed" ? "var(--faint)" : "#ff9f0a";
  return <span className={`inline-block h-2.5 w-2.5 rounded-full transition-colors duration-500 ${status === "connecting" || status === "authenticating" || status === "reconnecting" ? "animate-pulse" : ""}`} style={{ background: color }} role="status" aria-label={status} />;
}

function CopyLinkButton({ roomId }: { roomId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    const url = `${window.location.origin}/games/castle-siege/${encodeURIComponent(roomId)}`;
    try {
      if (navigator.share && /Mobi|Android|iPhone/i.test(navigator.userAgent)) await navigator.share({ url });
      else await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* user cancelled the share sheet */
    }
  };
  return (
    <button type="button" onClick={() => void copy()} className="inline-flex h-9 items-center gap-1.5 rounded-full bg-fill px-3.5 text-[14px] font-medium transition-all duration-300 hover:bg-fill-hover active:scale-95">
      <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" aria-hidden="true">
        {copied ? (
          <path d="m4.5 10.5 3.5 3.5 7.5-8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        ) : (
          <>
            <rect x="7" y="7" width="9" height="9" rx="2" stroke="currentColor" strokeWidth="1.7" />
            <path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" stroke="currentColor" strokeWidth="1.7" />
          </>
        )}
      </svg>
      <span className="font-mono uppercase tracking-wider">{copied ? "Copied" : roomId}</span>
    </button>
  );
}

function PlayerRow({ p, owner, you, onRename }: { p: RoomPlayer; owner: boolean; you: boolean; onRename?: (name: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const skipCommitRef = useRef(false);
  const commit = (): void => {
    if (skipCommitRef.current) {
      skipCommitRef.current = false;
      setDraft(null);
      return;
    }
    if (draft === null) return;
    const trimmed = draft.trim();
    if (trimmed && trimmed !== p.name && onRename) onRename(trimmed);
    setDraft(null);
  };
  return (
    <li className="row-in flex items-center gap-2 px-3 py-2.5 sm:gap-2.5 sm:px-4">
      <span className={`h-2 w-2 shrink-0 rounded-full ${p.connected ? "" : "opacity-40"}`} style={{ background: p.connected ? "#34c759" : "var(--faint)" }} aria-hidden="true" />
      {you && onRename ? (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <input
            aria-label="Your name"
            value={draft ?? p.name}
            maxLength={PLAYER_NAME_MAX}
            placeholder="Your name"
            onFocus={() => {
              skipCommitRef.current = false;
              setDraft(p.name);
            }}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                skipCommitRef.current = true;
                setDraft(null);
                e.currentTarget.blur();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-fill/60 px-1.5 py-0.5 text-[16px] font-medium outline-none transition-colors hover:bg-fill focus:bg-fill"
          />
          <svg viewBox="0 0 20 20" className="h-3.5 w-3.5 shrink-0 text-muted" fill="none" aria-hidden="true">
            <path d="M13.5 3.5a2.12 2.12 0 0 1 3 3L7 16l-4 1 1-4 9.5-9.5Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="hidden shrink-0 text-[13px] font-normal text-muted sm:inline">You</span>
        </div>
      ) : (
        <span className={`min-w-0 flex-1 truncate text-[16px] ${you ? "font-medium" : ""}`}>
          {p.name}
          {you ? <span className="ml-1.5 hidden text-[13px] font-normal text-muted sm:inline">You</span> : null}
        </span>
      )}
      {owner ? (
        <span className="inline-flex shrink-0 items-center text-muted" title="Room owner" aria-label="Room owner">
          <svg viewBox="0 0 20 20" className="h-4 w-4 sm:hidden" fill="currentColor" aria-hidden="true">
            <path d="M3 6.5 6.6 9.4 10 4.5l3.4 4.9L17 6.5 15.8 14H4.2L3 6.5Z" />
            <rect x="4.2" y="15" width="11.6" height="1.6" rx="0.8" />
          </svg>
          <span className="hidden rounded-full bg-fill px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide sm:inline">Owner</span>
        </span>
      ) : null}
      <span className={`inline-flex h-6 w-6 items-center justify-center rounded-full transition-all duration-300 ${p.ready ? "bg-[#34c759] text-white" : "bg-fill text-transparent"}`} aria-label={p.ready ? "Ready" : "Not ready"}>
        <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" aria-hidden="true">
          <path d="m4.5 10.5 3.5 3.5 7.5-8" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </li>
  );
}

function TeamColumn({
  team,
  players,
  ownerId,
  you,
  resolvedName,
  canRename,
  onRename,
  onRenamePlayer,
  ai = false,
}: {
  ai?: boolean;
  team: TeamIdT;
  players: readonly RoomPlayer[];
  ownerId: string;
  you: string | null;
  resolvedName: string;
  canRename: boolean;
  onRename: (name: string) => void;
  onRenamePlayer: (name: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (): void => {
    if (draft === null) return;
    if (draft.trim() !== resolvedName) onRename(draft);
    setDraft(null);
  };
  return (
    <section className="card overflow-hidden" aria-label={resolvedName}>
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <span className="h-3 w-3 rounded-full" style={{ background: TEAM_COLOR[team] }} aria-hidden="true" />
        {canRename ? (
          <input
            aria-label={`Team ${team} name`}
            value={draft ?? resolvedName}
            maxLength={TEAM_NAME_MAX}
            placeholder={`Team ${team}`}
            onFocus={() => setDraft(resolvedName)}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setDraft(null);
                e.currentTarget.blur();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-transparent px-1 py-0.5 text-[16px] font-semibold tracking-[-0.01em] outline-none transition-colors hover:bg-fill focus:bg-fill"
          />
        ) : (
          <h2 className="min-w-0 flex-1 truncate text-[16px] font-semibold tracking-[-0.01em]">{resolvedName}</h2>
        )}
        {ai ? (
          <span className="rounded-full bg-fill px-2 py-0.5 text-[12px] font-semibold tracking-wide text-muted" aria-label="Played by AI">
            AI
          </span>
        ) : (
          <span className="text-[13px] tabular-nums text-muted">{players.length}</span>
        )}
      </div>
      {players.length === 0 ? (
        <p className="px-4 py-5 text-[15px] text-faint">{ai ? "AI opponent" : "Empty"}</p>
      ) : (
        <ul className="divide-y divide-line">
          {players.map((p) => (
            <PlayerRow key={p.userId} p={p} owner={p.userId === ownerId} you={p.userId === you} onRename={p.userId === you ? onRenamePlayer : undefined} />
          ))}
        </ul>
      )}
    </section>
  );
}

type MatchConfigPatch = { effectsEnabled?: boolean; windEnabled?: boolean; castleMaxHp?: number };

/** Minimal lobby Match Settings strip: owner gets toggles + HP presets, everyone else sees read-only badges. */
function MatchSettings({ config, isOwner, onChange }: { config: MatchConfig; isOwner: boolean; onChange: (patch: MatchConfigPatch) => void }) {
  const pill = "h-10 rounded-full px-4 text-[16px] font-medium transition-colors";
  if (!isOwner) {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2 sm:mt-4" aria-label="Match settings">
        <span className="rounded-full bg-fill px-3.5 py-1.5 text-[14px] text-muted">Effects {config.effectsEnabled ? "On" : "Off"}</span>
        <span className="rounded-full bg-fill px-3.5 py-1.5 text-[14px] text-muted">Wind {config.windEnabled ? "On" : "Off"}</span>
        <span className="rounded-full bg-fill px-3.5 py-1.5 text-[14px] tabular-nums text-muted">{config.castleMaxHp} HP</span>
      </div>
    );
  }
  return (
    <div className="card mt-3 flex flex-wrap items-center gap-2 px-3 py-3 sm:mt-4" aria-label="Match settings">
      <button type="button" aria-pressed={config.effectsEnabled} onClick={() => onChange({ effectsEnabled: !config.effectsEnabled })} className={pill + (config.effectsEnabled ? " bg-fg text-bg" : " bg-fill")}>
        Effects {config.effectsEnabled ? "On" : "Off"}
      </button>
      <button type="button" aria-pressed={config.windEnabled} onClick={() => onChange({ windEnabled: !config.windEnabled })} className={pill + (config.windEnabled ? " bg-fg text-bg" : " bg-fill")}>
        Wind {config.windEnabled ? "On" : "Off"}
      </button>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Castle HP">
        {CASTLE_HP_PRESETS.map((hp) => (
          <button
            key={hp}
            type="button"
            aria-pressed={config.castleMaxHp === hp}
            onClick={() => onChange({ castleMaxHp: hp })}
            className={pill + " tabular-nums " + (config.castleMaxHp === hp ? " bg-fg text-bg" : " bg-fill hover:bg-fill-hover")}
          >
            {hp}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Lobby phase: Team A / Team B columns, team switch, Ready toggle, owner badge and owner-only Start Match. */
export function LobbyPhase({
  view,
  onSwitchTeam,
  onToggleReady,
  onStart,
  onSetTeamName,
  onSetPlayerName,
  onSetMatchConfig,
}: {
  view: ClientView;
  onSwitchTeam: () => void;
  onToggleReady: () => void;
  onStart: () => void;
  onSetTeamName: (name: string) => void;
  onSetPlayerName: (name: string) => void;
  onSetMatchConfig: (patch: MatchConfigPatch) => void;
}) {
  const s = view.state;
  if (!s) return null;
  const me = s.players.find((p) => p.userId === view.you) ?? null;
  const isOwner = Boolean(view.you && s.ownerId === view.you);
  const aiSide = lobbyAiSide(s);
  return (
          <div className="rise">
            <h1 className="text-gradient mb-4 pb-1 text-[34px] font-semibold leading-[1] tracking-[-0.04em] sm:mb-6 sm:text-[52px]">Castle Siege</h1>
            <div className="grid grid-cols-2 gap-3 sm:gap-5">
              <TeamColumn team="A" players={s.players.filter((p) => p.team === "A")} ownerId={s.ownerId} you={view.you} resolvedName={resolveTeamName(s, "A")} canRename={me?.team === "A"} onRename={onSetTeamName} onRenamePlayer={onSetPlayerName} ai={aiSide === "A"} />
              <TeamColumn team="B" players={s.players.filter((p) => p.team === "B")} ownerId={s.ownerId} you={view.you} resolvedName={resolveTeamName(s, "B")} canRename={me?.team === "B"} onRename={onSetTeamName} onRenamePlayer={onSetPlayerName} ai={aiSide === "B"} />
            </div>
            <MatchSettings config={s.matchConfig} isOwner={isOwner} onChange={onSetMatchConfig} />
            {me ? (
              <div className="mt-4 flex flex-wrap items-center gap-2 sm:mt-6 sm:gap-3">
                <button type="button" onClick={onSwitchTeam} className="h-12 flex-1 rounded-2xl bg-fill px-5 text-[16px] font-semibold transition-all duration-300 hover:bg-fill-hover active:scale-95 sm:flex-none">
                  Switch to {me.team === "A" ? "B" : "A"}
                </button>
                <button
                  type="button"
                  onClick={onToggleReady}
                  aria-pressed={me.ready}
                  className={`h-12 flex-1 rounded-2xl px-5 text-[16px] font-semibold transition-all duration-300 active:scale-95 sm:flex-none ${me.ready ? "bg-[#34c759] text-white" : "bg-fill hover:bg-fill-hover"}`}
                >
                  {me.ready ? "Ready ✓" : "Ready"}
                </button>
                {isOwner ? (
                  <button type="button" onClick={onStart} disabled={!canStart(view)} className="btn-primary h-12 w-full rounded-2xl px-7 text-[17px] font-semibold sm:ml-auto sm:w-auto">
                    {startLabel(view)}
                  </button>
                ) : (
                  <span className="w-full text-center text-[14px] text-muted sm:ml-auto sm:w-auto">Waiting for host</span>
                )}
              </div>
            ) : (
              <p className="mt-4 text-center text-[15px] text-muted">Spectating</p>
            )}
          </div>
  );
}

export function CastleSiegeRoom({ roomId }: { roomId: string }) {
  const router = useRouter();
  const connRef = useRef<GameConnection<"game"> | null>(null);
  const [view, setView] = useState<ClientView>(initialView);
  const [status, setStatus] = useState<ConnectionStatus | "offline">(HOST ? "connecting" : "offline");
  const [now, setNow] = useState(() => Math.floor(Date.now() / HUD_TICK_MS) * HUD_TICK_MS);
  const [toast, setToast] = useState<string | null>(null);
  // Delay the Victory modal until the cinematic Dragon Firebreath & castle explosion finale finishes.
  const sawPlayingRef = useRef(false);
  const [finaleDone, setFinaleDone] = useState(false);

  useEffect(() => {
    if (!HOST) return;
    const conn = new GameConnection<"game">({
      kind: "game",
      host: HOST,
      roomId,
      onEvent: (e) => {
        setView((v) => applyServerEvent(v, e, Date.now()));
        if (e.type === "ERROR" && e.code !== "UNAUTHORIZED") setToast(e.message);
      },
      onStatus: setStatus,
    });
    connRef.current = conn;
    gameAudio().preload();
    return () => {
      connRef.current = null;
      conn.close();
    };
  }, [roomId]);

  // Animation clock + turn countdown (only while a match is on screen).
  const phase = view.state?.phase;
  useEffect(() => {
    if (phase !== "playing") return;
    let raf = 0;
    const loop = (): void => {
      const t = Date.now();
      // HUD clocks only need ~4 Hz: quantizing lets React bail out of the other ~56 renders a second (the canvas
      // renderer runs its own rAF loop). tickAnimation returns the same view object until the shot ends.
      setNow(Math.floor(t / HUD_TICK_MS) * HUD_TICK_MS);
      setView((v) => tickAnimation(v, t));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  // Delay the Victory modal until the Dragon Firebreath finale destroys the castle into burning ruins.
  const winner = view.state?.winner ?? null;
  const lastHitPart = view.state?.lastShot?.hitPart ?? null;
  useEffect(() => {
    if (phase === "playing") {
      sawPlayingRef.current = true;
      setFinaleDone(false);
      return;
    }
    if (phase === "lobby") {
      sawPlayingRef.current = false;
      setFinaleDone(false);
      return;
    }
    if (phase === "finished") {
      if (!sawPlayingRef.current || !winner) {
        setFinaleDone(true);
        return;
      }
      setFinaleDone(false);
      const unsub = onVictoryFinaleReady(() => setFinaleDone(true));
      // Safety fallback in case the canvas tab is throttled/backgrounded (2.0s KO delay + 5.05s Dragon finale + margin).
      const fallbackMs = 8400;
      const timer = window.setTimeout(() => setFinaleDone(true), fallbackMs);
      return () => {
        unsub();
        window.clearTimeout(timer);
      };
    }
  }, [phase, winner, lastHitPart]);

  // Play the victory fanfare as the Victory modal fades in over the smoking ruins (never colliding with Dragon SFX).
  const showVictoryModal = phase === "finished" && finaleDone;
  useEffect(() => {
    if (showVictoryModal) void gameAudio().play("victory_fanfare");
  }, [showVictoryModal]);

  const s = view.state;
  const me = s?.players.find((p) => p.userId === view.you) ?? null;



  const onAim = useCallback((angleDeg: number, power: number, weapon: WeaponId) => {
    connRef.current?.aim(angleDeg, power, weapon);
  }, []);
  const onShoot = useCallback((angleDeg: number, power: number, weapon: WeaponId) => {
    if (!isMyTurn(view)) return;
    connRef.current?.send({ type: "SHOOT", angleDeg, power, weapon });
  }, [view]);

  const switchTeam = (): void => {
    if (!me) return;
    gameAudio().unlock();
    void gameAudio().play("ui_switch");
    connRef.current?.send({ type: "JOIN_TEAM", team: me.team === "A" ? "B" : "A" });
  };
  const toggleReady = (): void => {
    if (!me) return;
    gameAudio().unlock();
    if (!me.ready) void gameAudio().play("ui_ready");
    connRef.current?.send({ type: "SET_READY", ready: !me.ready });
  };
  const setMatchConfig = (patch: MatchConfigPatch): void => {
    connRef.current?.send({ type: "set_match_config", config: patch });
  };
  const setTeamName = (name: string): void => {
    connRef.current?.send({ type: "set_team_name", name });
  };
  const setPlayerName = (name: string): void => {
    connRef.current?.setPlayerName(name);
  };
  const start = (): void => {
    gameAudio().unlock();
    connRef.current?.send({ type: "START_GAME" });
  };
  const leave = (): void => {
    connRef.current?.send({ type: "LEAVE" });
    router.push("/games/castle-siege");
  };

  const reconnecting = status === "reconnecting" || status === "authenticating" && s !== null;
  const others = reconnectingNames(view);
  const inArena = Boolean(s && s.phase !== "lobby");

  return (
    <main
      className={inArena ? "fixed inset-0 h-dvh w-full overflow-hidden bg-[#0E1230]" : "mx-auto flex min-h-dvh w-full max-w-5xl flex-col sm:px-8"}
      style={
        inArena
          ? undefined
          : {
              paddingTop: "calc(env(safe-area-inset-top, 0px) + 1.5rem)",
              paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 2rem)",
              paddingLeft: "calc(env(safe-area-inset-left, 0px) + 1rem)",
              paddingRight: "calc(env(safe-area-inset-right, 0px) + 1rem)",
            }
      }
    >
      {!inArena ? (
        <header className="rise mb-4 flex items-center gap-2 sm:mb-6">
          <button type="button" onClick={leave} className="group inline-flex items-center gap-1 rounded-full py-1 pr-2 text-[15px] text-accent transition-opacity hover:opacity-80">
            <svg viewBox="0 0 20 20" className="h-4 w-4 transition-transform duration-500 ease-out-expo group-hover:-translate-x-0.5" fill="none" aria-hidden="true">
              <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Leave
          </button>
          <div className="flex-1" />
          <CopyLinkButton roomId={roomId} />
          <MuteButton />
          <StatusDot status={status} />
        </header>
      ) : null}

      <div className={`pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.5rem)] z-30 flex justify-center transition-all duration-500 ease-out-expo ${reconnecting ? "translate-y-0 opacity-100" : "-translate-y-3 opacity-0"}`} aria-live="polite">
        <span className="glass-pop inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[14px] font-medium">
          <span className="h-2 w-2 animate-pulse rounded-full bg-[#ff9f0a]" aria-hidden="true" />
          Reconnecting…
        </span>
      </div>
      <div className={`pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+1.25rem)] z-30 flex justify-center transition-all duration-500 ease-out-expo ${toast ? "translate-y-0 opacity-100" : "translate-y-3 opacity-0"}`} aria-live="polite">
        {toast ? <span className="glass-pop rounded-full px-4 py-2 text-[14px] font-medium">{toast}</span> : null}
      </div>

      {status === "offline" ? (
        <EmptyRoom title="Game server not connected yet" />
      ) : status === "closed" && !s ? (
        <EmptyRoom title="Couldn't join this room" />
      ) : !s ? (
        <div className="grid flex-1 place-items-center">
          <span className="h-6 w-6 animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-label="Loading" />
        </div>
      ) : s.phase === "lobby" ? (
        <LobbyPhase view={view} onSwitchTeam={switchTeam} onToggleReady={toggleReady} onStart={start} onSetTeamName={setTeamName} onSetPlayerName={setPlayerName} onSetMatchConfig={setMatchConfig} />
      ) : (
        <div className="relative flex flex-1 flex-col">
          {others.length > 0 ? (
            <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+3rem)] z-30 flex justify-center">
              <span className="glass-pop inline-flex items-center gap-2 rounded-full px-3 py-1 text-[13px] text-muted">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#ff9f0a]" aria-hidden="true" />
                {others.join(", ")} reconnecting
              </span>
            </div>
          ) : null}
          <CastleSiegeArenaSlot view={view} now={now} onAim={onAim} onShoot={onShoot} onLeave={leave} />
          {showVictoryModal ? (
            <div className="fade fixed inset-0 z-40 grid place-items-center bg-[color-mix(in_srgb,var(--bg)_45%,transparent)] backdrop-blur-sm">
              <div className="glass-pop pop w-[min(88vw,360px)] rounded-3xl p-6 text-center">
                <div className="mx-auto mb-3 h-4 w-4 rounded-full" style={{ background: s.winner ? TEAM_COLOR[s.winner] : "var(--faint)" }} aria-hidden="true" />
                <h2 className="text-[26px] font-semibold tracking-[-0.03em]">{s.winner ? `${resolveTeamName(s, s.winner)} wins` : "Draw"}</h2>
                <div className="mt-5 flex flex-col gap-2">
                  {view.you && s.ownerId === view.you ? (
                    <button
                      type="button"
                      onClick={() => connRef.current?.send({ type: "return_to_lobby" })}
                      className="btn-primary h-12 w-full rounded-2xl text-[16px] font-semibold"
                    >
                      Back to Room Lobby
                    </button>
                  ) : (
                    <p className="py-2 text-[15px] text-muted">Waiting for host</p>
                  )}
                  <Link href="/games/castle-siege" className="grid h-12 w-full place-items-center rounded-2xl bg-fill text-[16px] font-semibold transition-colors hover:bg-fill-hover">
                    Leave Room
                  </Link>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </main>
  );
}

function EmptyRoom({ title }: { title: string }) {
  return (
    <div className="grid flex-1 place-items-center">
      <div className="card pop w-full max-w-sm p-6 text-center">
        <p className="text-[17px] font-semibold">{title}</p>
        <Link href="/games/castle-siege" className="mt-4 inline-flex h-11 items-center rounded-2xl bg-fill px-5 text-[16px] font-semibold transition-colors hover:bg-fill-hover">
          Back
        </Link>
      </div>
    </div>
  );
}
