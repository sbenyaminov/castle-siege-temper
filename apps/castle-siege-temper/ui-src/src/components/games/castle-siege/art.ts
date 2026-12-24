/**
 * Castle Siege flat-cartoon art kit: sprite atlas tiles, characters, siege weapons and projectiles, ported from the
 * approved v18 visual prototype. Pure canvas drawing (no React, no game rules).
 */
import type { TeamId } from "@/lib/games/castle-siege/world-map";

export type Ctx = CanvasRenderingContext2D;

/** Sprite atlases (CC0 Kenney tiles packed by the prototype) served from /public. */
export const CASTLE_ATLAS_URL = "/games/castle-siege/sprites/castle-atlas.png";
export const PROPS_ATLAS_URL = "/games/castle-siege/sprites/props-atlas.png";

export const ATLAS_COLS = 5;
export const TILE = 70;
export const SPR = {
  stone: 0, chipped: 1, hole: 2, edgeL: 3, edgeR: 4,
  battlement: 5, battlementDamaged: 6, battlementBroken: 7, window: 8, gateTL: 9,
  gateTM: 10, gateTR: 11, gateBL: 12, gateBM: 13, gateBR: 14,
  bannerRed: 15, bannerGreen: 16, flagRed: 17, flagGreen: 18, fence: 19,
  brazier: 20,
  roofL: 25, roofR: 26, roofPoint: 27, longBannerRed: 28, longBannerGreen: 29,
} as const;
export const PROP = { pine: 0, pineSmall: 1, rocks: 2, log: 3, dirt: 4, fire: 5, bush: 6 } as const;

export const TEAM_COLOR: Readonly<Record<TeamId, string>> = { A: "#E86A17", B: "#4FA83C" };
export const TEAM_DARK: Readonly<Record<TeamId, string>> = { A: "#B24A0C", B: "#357A28" };
export const OUTLINE = "#3B2A22";

/** Forward roll: clockwise when moving right, counter-clockwise when moving left (flips on vortex ricochets). */
export function boulderSpin(frames: readonly { readonly vx: number }[] | null, ft: number): number {
  if (!frames) return 0;
  let rot = 0;
  const end = Math.min(Math.floor(ft), frames.length - 1);
  for (let i = 1; i <= end; i++) {
    const f = frames[i];
    if (f) rot += (f.vx >= 0 ? 1 : -1) * 0.22;
  }
  return rot;
}

export function drawTile(ctx: Ctx, img: HTMLImageElement | null, idx: number, x: number, y: number, w: number, h: number, flip = false): void {
  if (!img || !img.complete || img.naturalWidth === 0) {
    ctx.fillStyle = "#A9BCC0";
    ctx.fillRect(x, y, w, h);
    return;
  }
  const sx = (idx % ATLAS_COLS) * TILE;
  const sy = Math.floor(idx / ATLAS_COLS) * TILE;
  if (flip) {
    ctx.save();
    ctx.translate(x + w, y);
    ctx.scale(-1, 1);
    ctx.drawImage(img, sx, sy, TILE, TILE, 0, 0, w, h);
    ctx.restore();
  } else {
    ctx.drawImage(img, sx, sy, TILE, TILE, x, y, w, h);
  }
}

export function drawProp(ctx: Ctx, img: HTMLImageElement | null, idx: number, cx: number, bottom: number, scale: number, flip = false): void {
  if (!img || !img.complete || img.naturalWidth === 0) return;
  const size = 128 * scale;
  const x = cx - size / 2;
  const y = bottom - size + 16 * scale; // content bottoms sit near y=112 of 128
  if (flip) {
    ctx.save();
    ctx.translate(cx, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(img, idx * 128, 0, 128, 128, -size / 2, y, size, size);
    ctx.restore();
  } else {
    ctx.drawImage(img, idx * 128, 0, 128, 128, x, y, size, size);
  }
}

export function rr(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function outlined(ctx: Ctx, fill: string, lw = 2.2): void {
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = lw;
  ctx.strokeStyle = OUTLINE;
  ctx.lineJoin = "round";
  ctx.stroke();
}

function mulberry32Step(state: number): readonly [number, number] {
  const next = (state + 0x6d2b79f5) >>> 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return [value, next] as const;
}

// Deterministic hash for decoration placement
export function hash01(n: number): number {
  const [v] = mulberry32Step((n * 2654435761) >>> 0);
  return v;
}

// ───────────────────────────── Characters & weapons (flat cartoon) ─────────────────────────────

export function drawMage(ctx: Ctx, x: number, y: number, team: TeamId, t: number, face: 1 | -1, cast: boolean): void {
  // x,y = feet
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(face, 1);
  const bob = Math.sin(t * 2.2) * 0.8;
  ctx.translate(0, bob);
  // robe
  ctx.beginPath();
  ctx.moveTo(-9, 0);
  ctx.lineTo(-6, -20);
  ctx.quadraticCurveTo(0, -24, 6, -20);
  ctx.lineTo(9, 0);
  ctx.closePath();
  outlined(ctx, TEAM_COLOR[team]);
  // belt
  ctx.fillStyle = "#F2C14E";
  ctx.fillRect(-6.5, -12, 13, 2.5);
  // head
  ctx.beginPath();
  ctx.arc(0, -26, 6, 0, Math.PI * 2);
  outlined(ctx, "#F6D3B0", 2);
  // beard
  ctx.beginPath();
  ctx.moveTo(-4.5, -25);
  ctx.quadraticCurveTo(0, -14, 4.5, -25);
  ctx.closePath();
  outlined(ctx, "#EFEAE2", 1.6);
  // eyes
  ctx.fillStyle = OUTLINE;
  ctx.beginPath();
  ctx.arc(2.4, -27, 0.9, 0, Math.PI * 2);
  ctx.fill();
  // hat
  ctx.beginPath();
  ctx.moveTo(-9, -29);
  ctx.lineTo(8, -29);
  ctx.lineTo(2, -44);
  ctx.quadraticCurveTo(6, -46, 8, -43);
  ctx.closePath();
  outlined(ctx, TEAM_DARK[team]);
  ctx.fillStyle = "#F2C14E";
  ctx.fillRect(-8, -31.5, 16, 2.5);
  // staff
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(10, 0);
  ctx.lineTo(12, -32);
  ctx.stroke();
  ctx.strokeStyle = "#8A5A33";
  ctx.lineWidth = 1.4;
  ctx.stroke();
  const glow = cast ? 5 + Math.sin(t * 14) * 1.5 : 3.4 + Math.sin(t * 3) * 0.4;
  const g = ctx.createRadialGradient(12.4, -35, 0.5, 12.4, -35, glow * 2.2);
  g.addColorStop(0, "rgba(255,240,170,0.95)");
  g.addColorStop(0.45, "rgba(255,150,50,0.55)");
  g.addColorStop(1, "rgba(255,120,30,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(12.4, -35, glow * 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(12.4, -35, glow * 0.7, 0, Math.PI * 2);
  outlined(ctx, "#FFD35A", 1.4);
  ctx.restore();
}

export function drawKnight(ctx: Ctx, x: number, y: number, team: TeamId, t: number, face: 1 | -1): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(face, 1);
  ctx.translate(0, Math.sin(t * 1.8 + 1) * 0.6);
  // legs
  ctx.fillStyle = "#6E7A86";
  ctx.fillRect(-5, -7, 4, 7);
  ctx.fillRect(1.5, -7, 4, 7);
  // body armor
  ctx.beginPath();
  ctx.moveTo(-7, -6);
  ctx.lineTo(-6, -20);
  ctx.lineTo(6, -20);
  ctx.lineTo(7, -6);
  ctx.closePath();
  outlined(ctx, "#B9C4CC");
  // tabard
  ctx.fillStyle = TEAM_COLOR[team];
  ctx.fillRect(-3, -19, 6, 12);
  // helmet
  ctx.beginPath();
  ctx.arc(0, -25, 6, Math.PI, 0);
  ctx.lineTo(6, -21);
  ctx.lineTo(-6, -21);
  ctx.closePath();
  outlined(ctx, "#C9D3DA");
  ctx.fillStyle = OUTLINE;
  ctx.fillRect(-4.5, -25.5, 9, 1.8);
  // plume
  ctx.beginPath();
  ctx.moveTo(-1, -30.5);
  ctx.quadraticCurveTo(-6, -38, -11, -34 + Math.sin(t * 4) * 1.2);
  ctx.quadraticCurveTo(-6, -33, -1, -30.5);
  ctx.closePath();
  outlined(ctx, TEAM_COLOR[team], 1.6);
  // shield
  ctx.beginPath();
  ctx.moveTo(7, -19);
  ctx.lineTo(15, -19);
  ctx.lineTo(15, -11);
  ctx.quadraticCurveTo(11, -5, 7, -11);
  ctx.closePath();
  outlined(ctx, TEAM_COLOR[team], 1.8);
  ctx.fillStyle = "#F2C14E";
  ctx.fillRect(10.2, -17.5, 1.6, 8);
  ctx.fillRect(8.2, -14.5, 5.6, 1.6);
  ctx.restore();
}

export function drawRanger(ctx: Ctx, x: number, y: number, team: TeamId, t: number, face: 1 | -1): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(face, 1);
  ctx.translate(0, Math.sin(t * 2 + 0.5) * 0.6);
  // legs
  ctx.fillStyle = "#5A3E28";
  ctx.fillRect(-5, -7, 4, 7);
  ctx.fillRect(1.5, -7, 4, 7);
  // tunic
  ctx.beginPath();
  ctx.moveTo(-7, -6);
  ctx.lineTo(-6, -20);
  ctx.lineTo(6, -20);
  ctx.lineTo(7, -6);
  ctx.closePath();
  outlined(ctx, "#8A5A33");
  ctx.fillStyle = TEAM_COLOR[team];
  ctx.fillRect(-6, -14, 12, 3);
  // quiver on back
  ctx.save();
  ctx.translate(-7, -18);
  ctx.rotate(0.35);
  rr(ctx, -2.5, -9, 5, 12, 2);
  outlined(ctx, "#6B4423", 1.4);
  ctx.strokeStyle = "#F4F0E6";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-1, -9);
  ctx.lineTo(-2, -13);
  ctx.moveTo(1.2, -9);
  ctx.lineTo(1.6, -13.5);
  ctx.stroke();
  ctx.restore();
  // head
  ctx.beginPath();
  ctx.arc(0, -25, 5.6, 0, Math.PI * 2);
  outlined(ctx, "#F6D3B0", 2);
  ctx.fillStyle = OUTLINE;
  ctx.beginPath();
  ctx.arc(2.4, -25.5, 0.9, 0, Math.PI * 2);
  ctx.fill();
  // hood
  ctx.beginPath();
  ctx.moveTo(-7, -24);
  ctx.quadraticCurveTo(-7, -33, 0, -33.5);
  ctx.quadraticCurveTo(7, -33, 6.5, -25);
  ctx.lineTo(4.5, -28);
  ctx.quadraticCurveTo(0, -30, -4.5, -27.5);
  ctx.closePath();
  outlined(ctx, TEAM_DARK[team], 1.8);
  // hood tail
  ctx.beginPath();
  ctx.moveTo(-6, -30);
  ctx.quadraticCurveTo(-12, -28, -13 + Math.sin(t * 4) * 1.2, -22);
  ctx.quadraticCurveTo(-9, -25, -5.5, -25);
  ctx.closePath();
  outlined(ctx, TEAM_DARK[team], 1.5);
  ctx.restore();
}

export function drawDragon(ctx: Ctx, x: number, y: number, t: number, dir: 1 | -1): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dir, 1);
  const flap = Math.sin(t * 7);
  const body = "#D9553F";
  const belly = "#F6C77A";
  const wing = "#B8432F";
  // tail
  ctx.beginPath();
  ctx.moveTo(-18, 0);
  ctx.quadraticCurveTo(-40, 4 + Math.sin(t * 3) * 4, -56, -6 + Math.sin(t * 3 + 1) * 5);
  ctx.lineTo(-50, -2 + Math.sin(t * 3 + 1) * 5);
  ctx.quadraticCurveTo(-36, 8 + Math.sin(t * 3) * 4, -16, 6);
  ctx.closePath();
  outlined(ctx, body, 2);
  // tail spade
  ctx.beginPath();
  ctx.moveTo(-54, -5 + Math.sin(t * 3 + 1) * 5);
  ctx.lineTo(-64, -12 + Math.sin(t * 3 + 1) * 5);
  ctx.lineTo(-60, -3 + Math.sin(t * 3 + 1) * 5);
  ctx.lineTo(-65, 3 + Math.sin(t * 3 + 1) * 5);
  ctx.closePath();
  outlined(ctx, "#F2C14E", 1.6);
  // far wing
  ctx.save();
  ctx.translate(-2, -6);
  ctx.rotate(-0.25 - flap * 0.55);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(-8, -26, -26, -30);
  ctx.quadraticCurveTo(-18, -18, -22, -10);
  ctx.quadraticCurveTo(-12, -10, -8, -2);
  ctx.closePath();
  outlined(ctx, "#9E3827", 1.8);
  ctx.restore();
  // body
  ctx.beginPath();
  ctx.ellipse(0, 0, 22, 11, 0, 0, Math.PI * 2);
  outlined(ctx, body, 2.2);
  ctx.beginPath();
  ctx.ellipse(3, 4, 14, 5.5, 0, 0, Math.PI);
  ctx.fillStyle = belly;
  ctx.fill();
  // legs
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.ellipse(-4, 10, 4, 3, 0.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(9, 10, 4, 3, -0.3, 0, Math.PI * 2);
  ctx.fill();
  // neck + head
  ctx.beginPath();
  ctx.moveTo(14, -6);
  ctx.quadraticCurveTo(26, -16, 30, -18);
  ctx.lineTo(34, -10);
  ctx.quadraticCurveTo(26, -4, 18, 4);
  ctx.closePath();
  outlined(ctx, body, 2);
  ctx.beginPath();
  ctx.ellipse(35, -17, 10, 6.5, -0.15, 0, Math.PI * 2);
  outlined(ctx, body, 2);
  // snout
  ctx.beginPath();
  ctx.moveTo(40, -20);
  ctx.lineTo(50, -17);
  ctx.lineTo(49, -13);
  ctx.lineTo(40, -12);
  ctx.closePath();
  outlined(ctx, body, 1.8);
  // horn
  ctx.beginPath();
  ctx.moveTo(30, -22);
  ctx.lineTo(25, -31);
  ctx.lineTo(34, -23);
  ctx.closePath();
  outlined(ctx, "#F6E7C1", 1.4);
  // eye
  ctx.fillStyle = "#FFF6D8";
  ctx.beginPath();
  ctx.arc(37, -19, 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = OUTLINE;
  ctx.beginPath();
  ctx.arc(37.8, -19, 1.1, 0, Math.PI * 2);
  ctx.fill();
  // near wing
  ctx.save();
  ctx.translate(0, -7);
  ctx.rotate(0.1 + flap * 0.6);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(-4, -30, -24, -38);
  ctx.quadraticCurveTo(-16, -24, -22, -16);
  ctx.quadraticCurveTo(-12, -14, -6, -2);
  ctx.closePath();
  outlined(ctx, wing, 2);
  ctx.strokeStyle = "rgba(59,42,34,0.45)";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-2, -4);
  ctx.lineTo(-20, -34);
  ctx.moveTo(-4, -4);
  ctx.lineTo(-21, -17);
  ctx.stroke();
  ctx.restore();
  ctx.restore();
}

export function drawBallista(ctx: Ctx, x: number, y: number, dir: 1 | -1, angleDeg: number, loaded: boolean, pull = 0, recoil = 0): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dir, 1);
  // stand
  ctx.beginPath();
  ctx.moveTo(-12, 0);
  ctx.lineTo(-3, -12);
  ctx.lineTo(3, -12);
  ctx.lineTo(12, 0);
  ctx.lineTo(7, 0);
  ctx.lineTo(0, -8);
  ctx.lineTo(-7, 0);
  ctx.closePath();
  outlined(ctx, "#8A5A33", 2);
  ctx.rotate((-angleDeg * Math.PI) / 180);
  ctx.translate(-recoil * 5, 0);
  // stock
  rr(ctx, -18, -5, 40, 6, 2);
  outlined(ctx, "#A56B3C", 2);
  // bow arms
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 4.2;
  ctx.beginPath();
  ctx.moveTo(16, -2);
  ctx.quadraticCurveTo(20, -16, 12, -24);
  ctx.moveTo(16, -2);
  ctx.quadraticCurveTo(22, 8, 16, 18);
  ctx.stroke();
  ctx.strokeStyle = "#7A4E2B";
  ctx.lineWidth = 2.4;
  ctx.stroke();
  // string
  ctx.strokeStyle = "#F3ECDD";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  const stringX = loaded ? 12 - pull * 18 : 14 + recoil * 3;
  ctx.moveTo(12, -24);
  ctx.lineTo(stringX, -2);
  ctx.lineTo(16, 18);
  ctx.stroke();
  if (loaded) {
    ctx.strokeStyle = "#6B4423";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(stringX, -7);
    ctx.lineTo(stringX + 32, -7);
    ctx.stroke();
    ctx.fillStyle = "#D7DEE3";
    ctx.beginPath();
    ctx.moveTo(stringX + 32, -10.5);
    ctx.lineTo(stringX + 38, -7);
    ctx.lineTo(stringX + 32, -3.5);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

export function drawCatapult(ctx: Ctx, x: number, y: number, dir: 1 | -1, angleDeg: number, loaded: boolean, crank = 0, recoil = 0): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dir, 1);
  // wheels
  for (const wx of [-14, 14]) {
    ctx.beginPath();
    ctx.arc(wx, -5, 5.5, 0, Math.PI * 2);
    outlined(ctx, "#8A5A33", 2);
    ctx.fillStyle = OUTLINE;
    ctx.beginPath();
    ctx.arc(wx, -5, 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
  // frame
  ctx.beginPath();
  ctx.moveTo(-22, -8);
  ctx.lineTo(22, -8);
  ctx.lineTo(20, -14);
  ctx.lineTo(-20, -14);
  ctx.closePath();
  outlined(ctx, "#A56B3C", 2);
  ctx.beginPath();
  ctx.moveTo(-6, -14);
  ctx.lineTo(0, -26);
  ctx.lineTo(6, -14);
  ctx.closePath();
  outlined(ctx, "#8A5A33", 2);
  // arm — a real catapult's throwing arm rests BACK (away from the valley) with the cup at the rear.
  // Local +x is forward (ctx is mirrored for team B). The arm is drawn toward local -x (backward).
  // Canvas rotation is clockwise: increasing the angle lowers the rear arm down/back; swinging it past
  // straight up carries it over to the FRONT, where it stops against the forward crossbar.
  // Higher aim angle and/or higher power cock the arm further BACK and DOWN (never up like a cannon).
  // NOTE: the arm is drawn toward local -x, so a NEGATIVE canvas rotation lowers the rear cup down/back.
  const restAngle = 0.3; // rear, slightly raised (idle)
  const minWound = -0.3; // gentle pull, rear slightly lowered
  const maxWound = -1.3; // rear, lowered down/back at full pull (~75° below horizontal)
  const releaseAngle = Math.PI - 0.95; // up and forward, against the front crossbar
  const aimK = Math.min(1, Math.max(0, angleDeg / 90));
  const powK = Math.min(1, Math.max(0, crank));
  const cock = 0.6 * aimK + 0.4 * powK;
  const woundAngle = minWound + (maxWound - minWound) * cock;
  const smooth = (k: number): number => k * k * (3 - 2 * k);
  let armAngle: number;
  if (loaded) {
    armAngle = woundAngle;
  } else if (recoil > 0) {
    const k = 1 - Math.min(1, recoil); // 0 at release → 1 when settled
    if (k < 0.45) {
      const e = 1 - Math.pow(1 - k / 0.45, 3);
      armAngle = woundAngle + (releaseAngle - woundAngle) * e; // whip up and forward
    } else {
      const e = smooth((k - 0.45) / 0.55);
      armAngle = releaseAngle + (restAngle - releaseAngle) * e; // settle back to rest
    }
  } else {
    armAngle = restAngle;
  }
  // forward stop crossbar on the valley side
  ctx.beginPath();
  ctx.moveTo(9, -14);
  ctx.lineTo(13, -34);
  ctx.lineTo(17, -34);
  ctx.lineTo(14, -14);
  ctx.closePath();
  outlined(ctx, "#8A5A33", 1.6);
  ctx.save();
  ctx.translate(0, -24);
  ctx.rotate(armAngle);
  rr(ctx, -36, -2.5, 38, 5, 2);
  outlined(ctx, "#B9824A", 2);
  // bucket at the rear end
  ctx.beginPath();
  ctx.arc(-36, 0, 7, 0, Math.PI * 2);
  outlined(ctx, "#8A5A33", 2);
  if (loaded) {
    ctx.beginPath();
    ctx.arc(-36, -3, 5.5, 0, Math.PI * 2);
    outlined(ctx, "#6E757C", 1.6);
  }
  ctx.restore();
  ctx.restore();
}

export function drawFireBrazierWeapon(ctx: Ctx, x: number, y: number, team: TeamId, t: number, charged: boolean): void {
  // Mage's arcane focus: a floating rune ring above a small stone pedestal
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(-9, 0);
  ctx.lineTo(-6, -12);
  ctx.lineTo(6, -12);
  ctx.lineTo(9, 0);
  ctx.closePath();
  outlined(ctx, "#9AA8AE", 2);
  const fy = -26 + Math.sin(t * 3) * 1.5;
  ctx.save();
  ctx.translate(0, fy);
  ctx.rotate(t * 1.2);
  ctx.strokeStyle = TEAM_COLOR[team];
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(0, 0, 11, 4.5, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  const r = charged ? 8 + Math.sin(t * 12) * 1.5 : 6 + Math.sin(t * 4) * 0.6;
  const g = ctx.createRadialGradient(0, fy, 1, 0, fy, r * 2.4);
  g.addColorStop(0, "rgba(255,250,210,1)");
  g.addColorStop(0.35, "rgba(255,170,60,0.9)");
  g.addColorStop(1, "rgba(230,70,20,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, fy, r * 2.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, fy, r * 0.7, 0, Math.PI * 2);
  ctx.fillStyle = "#FFF3B0";
  ctx.fill();
  ctx.restore();
}

// Massive molten dragon fireball (the summoned dragon itself stays at the castle).
export function drawDragonFireball(ctx: Ctx, x: number, y: number, vx: number, vy: number, t: number): void {
  const ang = Math.atan2(vy, vx);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang);
  const tail = ctx.createLinearGradient(-64, 0, 0, 0);
  tail.addColorStop(0, "rgba(255,60,10,0)");
  tail.addColorStop(0.6, "rgba(255,110,20,0.55)");
  tail.addColorStop(1, "rgba(255,220,120,0.9)");
  ctx.fillStyle = tail;
  ctx.beginPath();
  ctx.moveTo(-64 - Math.sin(t * 20) * 6, 0);
  ctx.quadraticCurveTo(-30, -20, 0, -15);
  ctx.lineTo(0, 15);
  ctx.quadraticCurveTo(-30, 20, -64 - Math.sin(t * 20) * 6, 0);
  ctx.closePath();
  ctx.fill();
  const core = ctx.createRadialGradient(-3, -3, 2, 0, 0, 17);
  core.addColorStop(0, "#FFFBE6");
  core.addColorStop(0.45, "#FFC23A");
  core.addColorStop(0.8, "#FF5A1A");
  core.addColorStop(1, "#B3260E");
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, 16 + Math.sin(t * 18) * 1.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "rgba(90,20,8,0.7)";
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.restore();
}

export function drawArrow(ctx: Ctx, x: number, y: number, vx: number, vy: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.atan2(vy, vx));
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(-20, 0);
  ctx.lineTo(12, 0);
  ctx.stroke();
  ctx.strokeStyle = "#C68A4E";
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(10, -4.5);
  ctx.lineTo(20, 0);
  ctx.lineTo(10, 4.5);
  ctx.closePath();
  outlined(ctx, "#D7DEE3", 1.4);
  ctx.fillStyle = "#F4F0E6";
  ctx.beginPath();
  ctx.moveTo(-20, 0);
  ctx.lineTo(-26, -4);
  ctx.lineTo(-22, 0);
  ctx.lineTo(-26, 4);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}


export function drawBoulder(ctx: Ctx, x: number, y: number, rot: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.fillStyle = "#4B5258";
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a - 0.22) * 11, Math.sin(a - 0.22) * 11);
    ctx.lineTo(Math.cos(a) * 18, Math.sin(a) * 18);
    ctx.lineTo(Math.cos(a + 0.22) * 11, Math.sin(a + 0.22) * 11);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(0, 0, 12, 0, Math.PI * 2);
  outlined(ctx, "#7B838A", 2.2);
  ctx.fillStyle = "#9AA3AA";
  ctx.beginPath();
  ctx.arc(-3.5, -4, 3.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#5C646B";
  ctx.beginPath();
  ctx.arc(4, 3.5, 2.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function drawFireball(ctx: Ctx, x: number, y: number, vx: number, vy: number, t: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.atan2(vy, vx));
  const g = ctx.createRadialGradient(0, 0, 1, -6, 0, 30);
  g.addColorStop(0, "rgba(255,250,220,1)");
  g.addColorStop(0.25, "rgba(255,190,70,0.95)");
  g.addColorStop(0.6, "rgba(240,90,30,0.55)");
  g.addColorStop(1, "rgba(200,40,20,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(-34 - Math.sin(t * 30) * 4, 0);
  ctx.quadraticCurveTo(-10, -13, 4, -11);
  ctx.arc(4, 0, 11, -Math.PI / 2, Math.PI / 2);
  ctx.quadraticCurveTo(-10, 13, -34 - Math.sin(t * 30) * 4, 0);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(4, 0, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = "#FF9A2E";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(5, -1, 4, 0, Math.PI * 2);
  ctx.fillStyle = "#FFF6C8";
  ctx.fill();
  ctx.restore();
}

