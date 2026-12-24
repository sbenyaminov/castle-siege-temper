"use client";

import type { ClientView } from "@/lib/games/client";
import type { WeaponId } from "@/lib/games/castle-siege/weapons";
import { CastleSiegeArena } from "./CastleSiegeArena";

/**
 * Mount point for the Castle Siege arena renderer. The room page owns the WebSocket, the view reducer and the lobby;
 * the arena only reads `view` and reports intentions through `onAim` / `onShoot`.
 */
export type CastleSiegeArenaSlotProps = {
  readonly view: ClientView;
  /** Local clock (ms) from the room's animation loop. */
  readonly now: number;
  readonly onAim: (angleDeg: number, power: number, weapon: WeaponId) => void;
  readonly onShoot: (angleDeg: number, power: number, weapon: WeaponId) => void;
  readonly onLeave?: () => void;
};

export function CastleSiegeArenaSlot(props: CastleSiegeArenaSlotProps) {
  return <CastleSiegeArena {...props} />;
}
