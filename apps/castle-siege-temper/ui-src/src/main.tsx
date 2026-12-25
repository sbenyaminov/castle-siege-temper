// Entry: /apps/castle-siege/ui/ is the lobby, /apps/castle-siege/ui/<roomId> is a room (the copied components, unchanged).
import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "./app/globals.css";
import { CastleSiegeLobby } from "@/components/games/CastleSiegeLobby";
import { CastleSiegeRoom } from "@/components/games/CastleSiegeRoom";
import { isValidRoomCode } from "@/lib/games/rooms";
import { currentPath, subscribePath, UI_BASE } from "./temper/next-navigation";

function App() {
  const path = useSyncExternalStore(subscribePath, currentPath);
  const room = path.startsWith(UI_BASE) ? path.slice(UI_BASE.length).replace(/\/+$/, "") : "";
  if (room && isValidRoomCode(room)) {
    return <CastleSiegeRoom key={room} roomId={room} />;
  }
  return (
    <main className="mx-auto min-h-dvh max-w-5xl px-4 py-6">
      <CastleSiegeLobby />
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>);
