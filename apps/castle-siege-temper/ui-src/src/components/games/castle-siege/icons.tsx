"use client";

import { useId } from "react";
import type { WeaponId } from "@/lib/games/castle-siege/weapons";

/**
 * Castle Siege weapon icon set: four bespoke, high-contrast SVGs on one 24px grid (crisp on Retina iPhone and
 * desktop at any size). Used by the bottom weapon dock and the Player Guide so both always match.
 *   - Ballista: warm wooden bow, pale drawn string, steel-tipped fletched arrow
 *   - Mage: wooden staff crowned with a glowing violet/amber arcane crystal orb
 *   - Catapult: spiky black iron siege ball with a metallic rim highlight
 *   - Dragon: blazing molten comet fireball with a glowing core
 */
export function WeaponIcon({ weapon, size = 26 }: { readonly weapon: WeaponId; readonly size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const id = (s: string): string => "cs-" + s + "-" + uid;
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true as const, focusable: "false" as const };
  if (weapon === "ballista_arrow") {
    return (
      <svg {...common}>
        <defs>
          <linearGradient id={id("wood")} x1="8" y1="3" x2="14" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#E0A465" />
            <stop offset="0.5" stopColor="#A9642E" />
            <stop offset="1" stopColor="#7A4420" />
          </linearGradient>
          <linearGradient id={id("steel")} x1="18" y1="9.5" x2="22.4" y2="14.5" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#FFFFFF" />
            <stop offset="1" stopColor="#9AA7B4" />
          </linearGradient>
        </defs>
        <path d="M8.2 3.2 L4.6 12 L8.2 20.8" stroke="#F3E9D2" strokeWidth="0.9" strokeLinecap="round" strokeLinejoin="round" opacity="0.95" />
        <path d="M8.2 3.2 C14.6 6.4 14.6 17.6 8.2 20.8" stroke={"url(#" + id("wood") + ")"} strokeWidth="2.4" strokeLinecap="round" />
        <path d="M7.2 2.6 L9.4 3.8 M7.2 21.4 L9.4 20.2" stroke="#5C3216" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M4.6 12 H19" stroke="#D8B98C" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M22.6 12 L18.2 9.4 L19 12 L18.2 14.6 Z" fill={"url(#" + id("steel") + ")"} stroke="#6F7C88" strokeWidth="0.5" strokeLinejoin="round" />
        <path d="M5.4 12 L2.6 9.6 L1.6 10 L3.8 12 L1.6 14 L2.6 14.4 Z" fill="#F2F5F8" stroke="#C9D2DA" strokeWidth="0.4" strokeLinejoin="round" />
      </svg>
    );
  }
  if (weapon === "arcane_fireball") {
    return (
      <svg {...common}>
        <defs>
          <linearGradient id={id("staff")} x1="4" y1="21" x2="14" y2="10" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#6E3E1C" />
            <stop offset="1" stopColor="#C88A4E" />
          </linearGradient>
          <radialGradient id={id("orb")} cx="16" cy="6.6" r="4.6" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#FFF4D6" />
            <stop offset="0.35" stopColor="#E7B5FF" />
            <stop offset="0.75" stopColor="#9B5CFF" />
            <stop offset="1" stopColor="#5A2BB8" />
          </radialGradient>
          <radialGradient id={id("halo")} cx="16.4" cy="7.4" r="7" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#FFC24A" stopOpacity="0.55" />
            <stop offset="1" stopColor="#FF9F1A" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx="16.4" cy="7.4" r="7" fill={"url(#" + id("halo") + ")"} />
        <path d="M4.2 21.2 L13.6 10.6" stroke={"url(#" + id("staff") + ")"} strokeWidth="2.2" strokeLinecap="round" />
        <path d="M12.4 10.2 C12.6 12.2 14.2 13 15.6 12.4 M13.2 9.2 C11.6 8.8 11 7.4 11.6 6.2" stroke="#E2A24C" strokeWidth="1.1" strokeLinecap="round" />
        <circle cx="16.4" cy="7.4" r="3.7" fill={"url(#" + id("orb") + ")"} stroke="#F6D58A" strokeWidth="0.8" />
        <path d="M15 6 C15.4 5.3 16 5 16.7 5" stroke="#FFFFFF" strokeWidth="0.8" strokeLinecap="round" opacity="0.9" />
        <path d="M21 2.4 L21.5 3.6 L22.7 4.1 L21.5 4.6 L21 5.8 L20.5 4.6 L19.3 4.1 L20.5 3.6 Z" fill="#FFD78A" />
      </svg>
    );
  }
  if (weapon === "catapult_boulder") {
    const spikes = Array.from({ length: 8 }, (_, i) => {
      const a = (i / 8) * Math.PI * 2 - Math.PI / 8;
      const tip = { x: 12 + Math.cos(a) * 10.6, y: 12 + Math.sin(a) * 10.6 };
      const l = { x: 12 + Math.cos(a - 0.34) * 6.2, y: 12 + Math.sin(a - 0.34) * 6.2 };
      const r = { x: 12 + Math.cos(a + 0.34) * 6.2, y: 12 + Math.sin(a + 0.34) * 6.2 };
      return "M" + l.x.toFixed(2) + " " + l.y.toFixed(2) + " L" + tip.x.toFixed(2) + " " + tip.y.toFixed(2) + " L" + r.x.toFixed(2) + " " + r.y.toFixed(2) + " Z";
    });
    return (
      <svg {...common}>
        <defs>
          <radialGradient id={id("iron")} cx="9.6" cy="9.4" r="8.4" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#6B727C" />
            <stop offset="0.45" stopColor="#2B2F35" />
            <stop offset="1" stopColor="#0C0D10" />
          </radialGradient>
          <linearGradient id={id("spike")} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#D9DEE4" />
            <stop offset="0.5" stopColor="#7D858F" />
            <stop offset="1" stopColor="#3A3F46" />
          </linearGradient>
        </defs>
        {spikes.map((d) => (
          <path key={d} d={d} fill={"url(#" + id("spike") + ")"} stroke="#1A1C20" strokeWidth="0.5" strokeLinejoin="round" />
        ))}
        <circle cx="12" cy="12" r="6.6" fill={"url(#" + id("iron") + ")"} stroke="#9AA3AD" strokeWidth="0.7" />
        <path d="M8.4 10.2 C8.9 8.6 10.2 7.6 11.8 7.4" stroke="#E6EBF0" strokeWidth="1" strokeLinecap="round" opacity="0.85" />
        <circle cx="13.6" cy="14.2" r="0.9" fill="#4A5058" />
        <circle cx="10.4" cy="14.8" r="0.6" fill="#4A5058" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <defs>
        <linearGradient id={id("tail")} x1="2" y1="22" x2="14" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#F25C2A" stopOpacity="0" />
          <stop offset="0.55" stopColor="#FF7A2A" stopOpacity="0.85" />
          <stop offset="1" stopColor="#FFB13B" />
        </linearGradient>
        <radialGradient id={id("core")} cx="14.6" cy="9.2" r="6" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFBE6" />
          <stop offset="0.35" stopColor="#FFE07A" />
          <stop offset="0.7" stopColor="#FF9A2E" />
          <stop offset="1" stopColor="#E2441E" />
        </radialGradient>
      </defs>
      <path d="M2.4 21.8 C6 18.4 8.6 15.2 10.6 12.6 L11.4 15.8 C8.6 18 5.6 20 2.4 21.8 Z" fill={"url(#" + id("tail") + ")"} />
      <path d="M3.6 17.2 C6.8 14.8 8.8 12.8 10.4 10.8 L8.2 9.4 C6.6 12 5.2 14.6 3.6 17.2 Z" fill={"url(#" + id("tail") + ")"} opacity="0.75" />
      <path d="M8 20 C10.6 18.6 12.6 17.2 14.2 15.6 L12 14.4 C10.8 16.4 9.6 18.2 8 20 Z" fill={"url(#" + id("tail") + ")"} opacity="0.6" />
      <circle cx="14.6" cy="9.4" r="6" fill={"url(#" + id("core") + ")"} />
      <path d="M17.6 4.6 C19.4 5.6 20.4 7.4 20.4 9.4" stroke="#FFF1B8" strokeWidth="0.9" strokeLinecap="round" opacity="0.9" />
      <circle cx="13.4" cy="8.2" r="1.6" fill="#FFFFFF" opacity="0.85" />
    </svg>
  );
}

/** Speaker on/off glyph for the sound toggle. */
export function SoundIcon({ muted, size = 16 }: { readonly muted: boolean; readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
      <path d="M3 7.5 H6 L10.2 4 V16 L6 12.5 H3 Z" fill="currentColor" />
      {muted ? (
        <path d="M13.2 7.6 L17.6 12 M17.6 7.6 L13.2 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      ) : (
        <>
          <path d="M13 7.4 C14.2 8.6 14.2 11.4 13 12.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M15.4 5.2 C17.8 7.6 17.8 12.4 15.4 14.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

export type EffectIconKind = "tornado" | "dragon" | "blood_moon" | "dark_moon" | "heavy_storm" | "lightning_storm" | "mist" | "wind";

/** Crisp single-color line icons for the active weather / hazard pill and the center announcement (24px grid). */
export function EffectIcon({ kind, size = 16 }: { readonly kind: EffectIconKind; readonly size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true as const, focusable: "false" as const, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (kind === "tornado")
    return (
      <svg {...common} stroke="#9FF3EA" strokeWidth="1.9">
        <path d="M3 5h18" />
        <path d="M5.5 9.5h13" />
        <path d="M8 14h9" />
        <path d="M10 18.5h5" />
        <path d="M12 22h1.5" />
      </svg>
    );
  if (kind === "dragon")
    return (
      <svg {...common} stroke="#FFB27A" strokeWidth="1.8">
        <path d="M3 14c3-1 5-4 6-8 1.5 2.5 3.5 3.5 6 3.5 2 0 3.5-1 4.5-2.5" />
        <path d="M9 6c2 3 5 5 9 5" />
        <path d="M4 14c2 2 5 3 8 3 3 0 5.5-1.2 7-3.4" />
        <path d="M12 17v3.5M16 16.2l1.5 3" />
      </svg>
    );
  if (kind === "blood_moon")
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8" fill="#E2443B" />
        <circle cx="12" cy="12" r="8" stroke="#FF9A8A" strokeWidth="1.2" />
        <circle cx="9.3" cy="9.6" r="1.6" fill="#B92E28" />
        <circle cx="14.6" cy="14.2" r="1.1" fill="#B92E28" />
        <circle cx="14.2" cy="8.4" r="0.8" fill="#B92E28" />
      </svg>
    );
  if (kind === "wind")
    return (
      <svg {...common}>
        <path d="M3 8.5 H14.5 A3 3 0 1 0 11.5 5.5" stroke="#CFE6FF" strokeWidth="1.7" />
        <path d="M3 13 H18.5 A3 3 0 1 1 15.5 16" stroke="#9CC8FF" strokeWidth="1.7" />
        <path d="M5 17.5 H10" stroke="#CFE6FF" strokeWidth="1.7" opacity="0.7" />
      </svg>
    );
  if (kind === "dark_moon")
    return (
      <svg {...common}>
        <circle cx="12" cy="10.5" r="7" fill="#120A26" stroke="#B9A2FF" strokeWidth="1.4" />
        <path d="M8.5 18.2 12 21.4 15.5 18.2" stroke="#B9A2FF" strokeWidth="1.7" />
      </svg>
    );
  if (kind === "heavy_storm")
    return (
      <svg {...common} stroke="#BFD6FF" strokeWidth="1.8">
        <path d="M7 15.5a4 4 0 0 1-.4-8 5.5 5.5 0 0 1 10.6 1.3A3.4 3.4 0 0 1 17 15.5Z" fill="rgba(191,214,255,0.15)" />
        <path d="M12.5 15 10.6 18.6h3l-1.9 3.4" stroke="#FFE08A" />
        <path d="M7.5 18.5l-.8 1.8M17.2 18.5l-.8 1.8" />
      </svg>
    );
  if (kind === "lightning_storm")
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.5" fill="rgba(90,220,255,0.22)" stroke="#6FF5FF" strokeWidth="1.5" />
        <path d="M7.5 7.2a6.4 6.4 0 0 1 4.2-1.9" stroke="#E0FDFF" strokeWidth="1.2" opacity="0.85" />
        <path d="M13.6 3.6 L7.6 12.6 H12.1 L10.2 20.4 L16.8 11.1 H12.2 Z" fill="#FFE680" stroke="#FFF9D6" strokeWidth="0.9" />
        <circle cx="18.6" cy="6.2" r="1.1" fill="#6FF5FF" />
        <circle cx="5.6" cy="17.8" r="0.9" fill="#FFE680" />
      </svg>
    );
  return (
    <svg {...common} stroke="#D6C8FF" strokeWidth="1.8">
      <path d="M3 9h11a3 3 0 1 0-3-3" />
      <path d="M3 14h15a3 3 0 1 1-3 3" />
      <path d="M3 19h7" />
    </svg>
  );
}
