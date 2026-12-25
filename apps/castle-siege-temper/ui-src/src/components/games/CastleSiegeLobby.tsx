"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { GameConnection, getSavedPlayerName, PLAYER_NAME_MAX, setSavedPlayerName, type ConnectionStatus } from "@/lib/games/ws-client";
import type { LobbyRoomSummary } from "@/lib/games/castle-siege/protocol";
import { generateRoomCode, parseGamesHost, parseLeaderboard, type LeaderboardRow } from "@/lib/games/rooms";

const HOST = parseGamesHost(process.env.NEXT_PUBLIC_GAMES_HOST);

type LobbyState = { status: ConnectionStatus | "offline"; rooms: readonly LobbyRoomSummary[] };

function StatusDot({ status }: { status: LobbyState["status"] }) {
  const color = status === "live" ? "#34c759" : status === "offline" || status === "closed" ? "var(--faint)" : "#ff9f0a";
  return <span className="inline-block h-2 w-2 rounded-full transition-colors duration-500" style={{ background: color }} aria-hidden="true" />;
}

function statusLabel(s: LobbyState["status"]): string {
  if (s === "live") return "Live";
  if (s === "offline") return "Offline";
  if (s === "closed") return "Disconnected";
  return "Connecting";
}

function RoomsCard() {
  const [lobby, setLobby] = useState<LobbyState>({ status: HOST ? "connecting" : "offline", rooms: [] });

  useEffect(() => {
    if (!HOST) return;
    const conn = new GameConnection<"lobby">({
      kind: "lobby",
      host: HOST,
      onEvent: (e) => {
        if (e.type === "LOBBY_ROOMS") setLobby((l) => ({ ...l, rooms: e.rooms }));
      },
      onStatus: (status) => setLobby((l) => ({ ...l, status })),
    });
    return () => conn.close();
  }, []);

  const open = useMemo(() => lobby.rooms.filter((r) => r.phase !== "finished"), [lobby.rooms]);

  return (
    <section className="card rise overflow-hidden" style={{ animationDelay: "80ms" }} aria-labelledby="rooms-title">
      <div className="flex items-center justify-between px-5 pb-2 pt-4">
        <h2 id="rooms-title" className="text-[17px] font-semibold tracking-[-0.02em]">Rooms</h2>
        <span className="inline-flex items-center gap-1.5 text-[13px] text-muted">
          <StatusDot status={lobby.status} />
          {statusLabel(lobby.status)}
        </span>
      </div>
      {open.length === 0 ? (
        <p className="px-5 pb-5 pt-2 text-[15px] text-muted">{lobby.status === "offline" ? "Game server not connected yet." : "No open rooms."}</p>
      ) : (
        <ul className="divide-y divide-line">
          {open.map((r) => (
            <li key={r.roomId}>
              <Link href={`/games/castle-siege/${encodeURIComponent(r.roomId)}`} className="flex items-center gap-3 px-5 py-3 transition-colors hover:bg-fill">
                <span className="min-w-0 flex-1 truncate text-[16px] font-medium">{r.ownerName}</span>
                {r.phase === "playing" ? (
                  <span className="rounded-full bg-fill px-2.5 py-0.5 text-[12px] font-semibold text-muted">In Progress</span>
                ) : (
                  <span className="text-[13px] tabular-nums text-muted">{r.playerCount}/8</span>
                )}
                <svg viewBox="0 0 20 20" className="h-4 w-4 text-faint" fill="none" aria-hidden="true">
                  <path d="M7.5 4.5 13 10l-5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PlayerNameCard() {
  const [name, setName] = useState<string>(() => getSavedPlayerName());
  return (
    <section className="card rise flex items-center gap-3 px-4 py-3" style={{ animationDelay: "20ms" }} aria-label="Your player name">
      <label htmlFor="player-name-input" className="shrink-0 text-[14px] font-semibold text-muted">
        Your Name
      </label>
      <input
        id="player-name-input"
        type="text"
        value={name}
        maxLength={PLAYER_NAME_MAX}
        placeholder="Enter your name"
        autoComplete="nickname"
        onChange={(e) => {
          const val = e.target.value;
          setName(val);
          setSavedPlayerName(val);
        }}
        onBlur={() => {
          const trimmed = setSavedPlayerName(name);
          setName(trimmed);
        }}
        className="min-w-0 flex-1 rounded-xl bg-fill px-3 py-2 text-[16px] font-medium outline-none transition-colors focus:bg-fill-hover"
      />
    </section>
  );
}

function IosFullscreenTip() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const isIphone = /iPhone/i.test(navigator.userAgent);
    const isStandalone = Boolean((navigator as { standalone?: boolean }).standalone) || window.matchMedia?.("(display-mode: standalone)").matches;
    const dismissed = localStorage.getItem("cs-ios-tip-dismissed") === "1";
    if (isIphone && !isStandalone && !dismissed) setVisible(true);
  }, []);
  if (!visible) return null;
  return (
    <div className="card rise flex items-center gap-3 px-4 py-2.5 text-[13px] text-muted" role="note">
      <span className="min-w-0 flex-1">
        For edge-to-edge fullscreen on iPhone without the URL bar, tap <strong className="font-semibold text-fg">Share → Add to Home Screen</strong>.
      </span>
      <button
        type="button"
        aria-label="Dismiss tip"
        onClick={() => {
          localStorage.setItem("cs-ios-tip-dismissed", "1");
          setVisible(false);
        }}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-fill text-muted hover:bg-fill-hover"
      >
        ×
      </button>
    </div>
  );
}

function CreateRoomButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={() => router.push(`/games/castle-siege/${generateRoomCode()}`)}
      className="btn-primary rise h-12 w-full rounded-2xl text-[17px] font-semibold"
      style={{ animationDelay: "40ms" }}
    >
      Create Room
    </button>
  );
}

type BoardState = { kind: "loading" } | { kind: "ready"; rows: readonly LeaderboardRow[] } | { kind: "unavailable" };

function LeaderboardCard() {
  const [board, setBoard] = useState<BoardState>({ kind: "loading" });
  useEffect(() => {
    let alive = true;
    fetch("/api/games/leaderboard?slug=castle-siege", { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const rows = parseLeaderboard(await res.json());
        if (alive) setBoard(rows ? { kind: "ready", rows } : { kind: "unavailable" });
      })
      .catch(() => {
        if (alive) setBoard({ kind: "unavailable" });
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <section className="card rise overflow-hidden" style={{ animationDelay: "120ms" }} aria-labelledby="board-title">
      <h2 id="board-title" className="px-5 pb-2 pt-4 text-[17px] font-semibold tracking-[-0.02em]">Leaderboard</h2>
      {board.kind === "loading" ? (
        <div className="space-y-2 px-5 pb-5 pt-1" aria-hidden="true">
          {[0, 1, 2].map((i) => <div key={i} className="h-4 animate-pulse rounded-full bg-fill" style={{ width: `${80 - i * 15}%` }} />)}
        </div>
      ) : board.kind === "unavailable" || board.rows.length === 0 ? (
        <p className="px-5 pb-5 pt-1 text-[15px] text-muted">No matches yet.</p>
      ) : (
        <ol className="divide-y divide-line">
          {board.rows.slice(0, 10).map((r, i) => (
            <li key={r.userId} className="flex items-center gap-3 px-5 py-2.5">
              <span className="w-5 text-[14px] tabular-nums text-muted">{i + 1}</span>
              <span className="flex-1 truncate text-[16px]">{r.name}</span>
              <span className="text-[15px] font-semibold tabular-nums">{r.wins}</span>
              <span className="w-12 text-right text-[13px] tabular-nums text-muted">{r.games} played</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function CastleSiegeLobby() {
  return (
    <div className="grid items-start gap-4 md:grid-cols-[1.2fr_1fr] md:gap-6">
      <div className="grid content-start gap-4 md:gap-6">
        <PlayerNameCard />
        <CreateRoomButton />
        <IosFullscreenTip />
        <RoomsCard />
      </div>
      <LeaderboardCard />
    </div>
  );
}
