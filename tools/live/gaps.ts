// Live checks for the parity gaps, over the REAL stack: node tools/live/gaps.ts http://127.0.0.1:18790
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Fields = Record<string, Json>;
type Msg = { type: string; [k: string]: Json };
const GW = process.argv[2] ?? "http://127.0.0.1:18790";
const APP = "castle-siege";
const checks: { name: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail?: string): void => { checks.push({ name, ok }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  (" + detail + ")" : "")); };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const keys = (v: Json | undefined): string[] => (Array.isArray(v) ? v.map((e) => (Array.isArray(e) ? String(e[0]) : "")) : []);
const lookup = (v: Json | undefined, k: string): Json | undefined => (Array.isArray(v) ? (v.find((e) => Array.isArray(e) && e[0] === k) as Json[] | undefined)?.[1] : undefined);
const shooterOf = (v: Json | undefined): string => (v && typeof v === "object" && !Array.isArray(v) ? String(v.Human ?? "") : "");

class P {
  ws!: WebSocket;
  token = "";
  id = "";
  fields: Fields | null = null;
  inbox: Msg[] = [];
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];
  room: string;
  name: string;
  constructor(room: string, name: string) { this.room = room; this.name = name; }
  async signIn(previous?: string): Promise<void> {
    const r = (await (await fetch(GW + "/apps/" + APP + "/auth/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(previous ? { previous } : {}) })).json()) as { token: string };
    this.token = r.token;
  }
  connect(): Promise<void> {
    this.closeCode = null;
    this.ws = new WebSocket(GW.replace(/^http/, "ws") + "/apps/" + APP + "/ws/GameRoom/" + this.room + "?token=" + encodeURIComponent(this.token));
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as Msg;
      this.inbox.push(m);
      if (m.type === "SNAPSHOT") this.fields = (m.data as { fields?: Fields } | null)?.fields ?? null;
      for (const w of this.waiters.splice(0)) w();
    };
    this.ws.onclose = (e) => { this.closeCode = e.code; for (const w of this.waiters.splice(0)) w(); };
    return new Promise((res) => { this.ws.onopen = () => res(); });
  }
  async until<T>(what: string, f: () => T | undefined | null | false, ms = 30000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = f();
      if (v) return v;
      if (Date.now() > end) throw new Error(this.name + ": timed out waiting for " + what + " status=" + this.status());
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 150); });
    }
  }
  move(move: string, input: Record<string, Json> = {}): string {
    const commandId = "c" + crypto.randomUUID().replace(/-/g, "");
    this.ws.send(JSON.stringify({ type: "MOVE", commandId, move, input }));
    return commandId;
  }
  reply(commandId: string): Promise<Msg> { return this.until("reply", () => this.inbox.find((m) => (m.type === "ACK" || m.type === "ERROR") && m.commandId === commandId)); }
  aim(angleDeg: number, weapon: string): void { this.ws.send(JSON.stringify({ type: "EPHEMERAL", channel: "AIM", data: { angleDeg, power: 60, weapon } })); }
  aims(): number { return this.inbox.filter((m) => m.type === "EPHEMERAL").length; }
  status(): string { return String(this.fields?.status ?? "absent"); }
  team(id: string): string { return String(lookup(this.fields?.p_team, id) ?? ""); }
}

const lb = await fetch(GW + "/api/games/leaderboard?slug=castle-siege");
const lbj = (await lb.json()) as { slug?: string; rows?: unknown };
check("GET /api/games/leaderboard is 200 {slug, rows}", lb.status === 200 && lbj.slug === "castle-siege" && Array.isArray(lbj.rows), JSON.stringify(lbj).slice(0, 100));
const lb2 = await fetch(GW + "/apps/castle-siege/api/leaderboard");
check("GET /apps/castle-siege/api/leaderboard is 200", lb2.status === 200);

// ── Room 1: lobby checks (team name, duplicate socket) and aim sender check ──
const room = "gap" + Date.now().toString(36);
const a = new P(room, "ann"), b = new P(room, "bob");
await Promise.all([a.signIn(), b.signIn()]);
await a.connect();
await a.until("snapshot", () => a.inbox.some((m) => m.type === "SNAPSHOT"));
await a.reply(a.move("open_room", { name: "Ann", lobby: "global", board: "global" }));
await a.until("Lobby", () => a.status() === "Lobby");
a.id = String(a.fields?.owner ?? "");
await b.connect();
await b.reply(b.move("join", { name: "Bob" }));
await a.until("2 players", () => keys(a.fields?.p_name).length === 2);
b.id = keys(a.fields?.p_name).find((k) => k !== a.id) ?? "";

const tn = await a.reply(a.move("set_team_name", { name: "   Knights of the Round Table Extra Long   " }));
check("team name > 24 chars after trim refused", tn.type === "ERROR", JSON.stringify(tn.error ?? "").slice(0, 80));
const tn2 = await a.reply(a.move("set_team_name", { name: "   Blue Dragons   " }));
await a.until("team name stored", () => a.fields?.team_name_a === "Blue Dragons" || a.fields?.team_name_b === "Blue Dragons");
const stored = [a.fields?.team_name_a, a.fields?.team_name_b].find((n) => n === "Blue Dragons");
check("team name trimmed before storing", tn2.type === "ACK" && stored === "Blue Dragons", JSON.stringify([a.fields?.team_name_a, a.fields?.team_name_b]));

const a2 = new P(room, "ann-2nd-tab");
a2.token = a.token;
await a2.connect();
await a.until("first ann socket closed", () => a.closeCode !== null, 10000);
check("same player opens a 2nd socket: older socket closed with 4409", a.closeCode === 4409, String(a.closeCode));
await sleep(500);
check("replaced socket does not mark the player offline", lookup(a2.fields?.p_online, a.id) === true, String(lookup(a2.fields?.p_online, a.id)));
a2.id = a.id;
const ann = a2;

if (ann.team(b.id) === ann.team(ann.id)) await b.reply(b.move("join_team", { team: ann.team(ann.id) === "TeamA" ? "TeamB" : "TeamA" }));
await Promise.all([ann.reply(ann.move("set_ready", { ready: true })), b.reply(b.move("set_ready", { ready: true }))]);
await ann.reply(ann.move("start_game"));
await ann.until("ActiveTurn", () => ann.status() === "ActiveTurn", 40000);
const shooter = shooterOf(ann.fields?.shooter) === ann.id ? ann : b;
const other = shooter === ann ? b : ann;
await sleep(300);
let before = shooter.aims();
other.aim(30, "ballista_arrow");
await sleep(400);
check("AIM from a player who is not the shooter is dropped", shooter.aims() === before, shooter.aims() - before + " relayed");
before = other.aims();
shooter.aim(31, "ballista_arrow");
await sleep(400);
check("AIM from the active shooter is relayed to the opponent (no mist)", other.aims() === before + 1, other.aims() - before + " relayed");
shooter.aim(32, "ballista_arrow");
await sleep(5);
shooter.aim(33, "catapult_boulder");
await sleep(400);
const last = other.inbox.filter((m) => m.type === "EPHEMERAL").pop();
const lastWeapon = (last?.data as { weapon?: string } | undefined)?.weapon;
check("weapon switch passes inside the 40 ms AIM rate limit", other.aims() === before + 3 && lastWeapon === "catapult_boulder", other.aims() - before + " total; last weapon " + lastWeapon);
ann.ws.close(); b.ws.close();

// ── Room 2: 2v2, drive the match until a castle falls to 1 HP (Last Stand -> Arcane Mist) ──
const room2 = "mist" + Date.now().toString(36);
const ps = [new P(room2, "p0"), new P(room2, "p1"), new P(room2, "p2"), new P(room2, "p3")];
for (const p of ps) await p.signIn();
await ps[0]!.connect();
await ps[0]!.until("snapshot", () => ps[0]!.inbox.some((m) => m.type === "SNAPSHOT"));
await ps[0]!.reply(ps[0]!.move("open_room", { name: "P0", lobby: "global", board: "global" }));
await ps[0]!.until("Lobby", () => ps[0]!.status() === "Lobby");
ps[0]!.id = String(ps[0]!.fields?.owner ?? "");
for (const p of ps.slice(1)) {
  await p.connect();
  await p.reply(p.move("join", { name: p.name }));
}
const host = ps[0]!;
await host.until("4 players", () => keys(host.fields?.p_name).length === 4);
for (const p of ps.slice(1)) p.id = keys(host.fields?.p_name).find((k) => lookup(host.fields?.p_name, k) === p.name) ?? "";
// auto-balance gives 2 per team; make sure
const teams = () => ({ A: ps.filter((p) => host.team(p.id) === "TeamA"), B: ps.filter((p) => host.team(p.id) === "TeamB") });
for (const p of ps) await p.reply(p.move("set_ready", { ready: true }));
await host.reply(host.move("start_game"));
let mistChecked = false;
const t0 = Date.now();
while (!mistChecked && Date.now() - t0 < 240000) {
  try { await host.until("ActiveTurn", () => host.status() === "ActiveTurn" || host.status() === "Finished", 40000); } catch { break; }
  if (host.status() === "Finished") break;
  const sid = shooterOf(host.fields?.shooter);
  const s = ps.find((p) => p.id === sid);
  if (!s) { await sleep(500); continue; }
  const myTeam = host.team(sid);
  const enemyTeam = myTeam === "TeamA" ? "TeamB" : "TeamA";
  const mistField = myTeam === "TeamA" ? "mist_a_left" : "mist_b_left";
  const mistOn = Number(host.fields?.[mistField] ?? 0) > 0;
  const mate = ps.find((p) => p.id !== sid && host.team(p.id) === myTeam)!;
  const enemy = ps.find((p) => host.team(p.id) === enemyTeam)!;
  await sleep(150);
  const m0 = mate.aims(), e0 = enemy.aims();
  s.aim(45, "catapult_boulder");
  await sleep(500);
  if (mistOn) {
    check("Arcane Mist: teammate receives the shooter's AIM", mate.aims() === m0 + 1, mate.aims() - m0 + " relayed");
    check("Arcane Mist: enemy does NOT receive the shooter's AIM", enemy.aims() === e0, enemy.aims() - e0 + " relayed");
    mistChecked = true;
  } else if (m0 === mate.aims() && e0 === enemy.aims()) {
    check("no mist: AIM reaches teammate and enemy", false, "nobody received");
  }
  const turn = Number(host.fields?.turn_no);
  const sr = await s.reply(s.move("shoot", { weapon: "CatapultBoulder", angle_milli: 45000, power_milli: 100000 }));
  await host.until("next turn", () => Number(host.fields?.turn_no) !== turn || host.status() === "Finished", 40000).catch(() => null);
}
if (!mistChecked) check("Arcane Mist reached in live 2v2 match", false, "hp A=" + host.fields?.hp_a + " B=" + host.fields?.hp_b + " status=" + host.status());
for (const p of ps) p.ws.close();

const ok = checks.every((c) => c.ok);
console.log(JSON.stringify({ passed: checks.filter((c) => c.ok).length, total: checks.length }));
process.exit(ok ? 0 : 1);
