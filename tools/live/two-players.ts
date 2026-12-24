// Live 2-player test over the REAL stack (temper-serve + temper-gateway, started by tools/run-local.sh):
//   node tools/live/two-players.ts http://127.0.0.1:18790
// Strict TypeScript, run by Node's built-in type stripping; uses Node's built-in WebSocket and fetch.
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Fields = Record<string, Json>;
type Msg = { type: string; [k: string]: Json };

const GW = process.argv[2] ?? "http://127.0.0.1:18790";
const APP = "castle-siege";
const room = "live" + Date.now().toString(36);
const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string): void => { checks.push({ name, ok, detail }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  (" + detail + ")" : "")); };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const keys = (v: Json | undefined): string[] => (Array.isArray(v) ? v.map((e) => (Array.isArray(e) ? String(e[0]) : "")) : []);
const lookup = (v: Json | undefined, k: string): Json | undefined => (Array.isArray(v) ? (v.find((e) => Array.isArray(e) && e[0] === k) as Json[] | undefined)?.[1] : undefined);
function shooterOf(v: Json | undefined): string {
  if (v && typeof v === "object" && !Array.isArray(v)) return typeof v.Human === "string" ? v.Human : typeof v.value === "string" ? v.value : "";
  return typeof v === "string" ? v : "";
}

class Player {
  ws!: WebSocket;
  token = "";
  subject = "";
  id = "";
  position = -1;
  fields: Fields | null = null;
  statuses: string[] = [];
  inbox: Msg[] = [];
  private waiters: (() => void)[] = [];
  readonly name: string;
  constructor(name: string) { this.name = name; }
  async signIn(): Promise<void> {
    const r = (await (await fetch(GW + "/apps/" + APP + "/auth/guest", { method: "POST" })).json()) as { token: string; subject: string };
    this.token = r.token; this.subject = r.subject;
  }
  connect(lastPosition?: number): Promise<void> {
    const url = GW.replace(/^http/, "ws") + "/apps/" + APP + "/ws/GameRoom/" + room + "?token=" + encodeURIComponent(this.token) + (lastPosition === undefined ? "" : "&lastPosition=" + lastPosition);
    this.ws = new WebSocket(url);
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as Msg;
      this.inbox.push(m);
      if (m.type === "SNAPSHOT") {
        const pos = Number(m.position);
        if (m.reason !== "commit" || pos > this.position) {
          this.position = pos;
          const d = m.data as { fields?: Fields } | null;
          this.fields = d?.fields ?? null;
          const st = String(this.fields?.status ?? "absent");
          if (this.statuses[this.statuses.length - 1] !== st) this.statuses.push(st);
        }
      }
      for (const w of this.waiters.splice(0)) w();
    };
    return new Promise((res) => { this.ws.onopen = () => res(); });
  }
  async until<T>(what: string, f: () => T | undefined | null | false, ms = 30000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = f();
      if (v) return v;
      if (Date.now() > end) throw new Error(this.name + ": timed out waiting for " + what + " (statuses " + this.statuses.join(">") + ")");
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 200); });
    }
  }
  move(move: string, input: Record<string, Json> = {}): string {
    const commandId = "c" + crypto.randomUUID().replace(/-/g, "");
    this.ws.send(JSON.stringify({ type: "MOVE", commandId, move, input }));
    return commandId;
  }
  async reply(commandId: string): Promise<Msg> {
    return this.until("reply to " + commandId, () => this.inbox.find((m) => (m.type === "ACK" || m.type === "ERROR") && m.commandId === commandId));
  }
  status(): string { return String(this.fields?.status ?? "absent"); }
}

const t0 = Date.now();
const ui = await fetch(GW + "/apps/" + APP + "/ui/");
check("GET /apps/castle-siege/ui/ is 200 text/html", ui.status === 200 && (ui.headers.get("content-type") ?? "").startsWith("text/html"), String(ui.status));

const ann = new Player("ann"), bob = new Player("bob");
await Promise.all([ann.signIn(), bob.signIn()]);
check("guest ES256 tokens issued", ann.token.split(".").length === 3 && ann.subject !== bob.subject);
await ann.connect();
await ann.until("first snapshot", () => ann.inbox.some((m) => m.type === "SNAPSHOT"));
check("fresh room: first snapshot is empty", ann.fields === null);
const open = await ann.reply(ann.move("open_room", { name: "Ann", lobby: "global", board: "global" }));
check("open_room ACK", open.type === "ACK", JSON.stringify(open).slice(0, 120));
await ann.until("room in Lobby", () => ann.status() === "Lobby");
ann.id = String(ann.fields?.owner ?? "");
await bob.connect();
const join = await bob.reply(bob.move("join", { name: "Bob" }));
check("join ACK", join.type === "ACK");
await ann.until("2 players", () => keys(ann.fields?.p_name).length === 2);
bob.id = keys(ann.fields?.p_name).find((k) => k !== ann.id) ?? "";
if (lookup(ann.fields?.p_team, bob.id) === lookup(ann.fields?.p_team, ann.id)) await bob.reply(bob.move("join_team", { team: lookup(ann.fields?.p_team, ann.id) === "TeamA" ? "TeamB" : "TeamA" }));
const cfg = await ann.reply(ann.move("set_match_config", { effects_enabled: false, wind_enabled: true }));
check("set_match_config ACK", cfg.type === "ACK", JSON.stringify(cfg.error ?? "").slice(0, 120));
await Promise.all([ann.reply(ann.move("set_ready", { ready: true })), bob.reply(bob.move("set_ready", { ready: true }))]);
await ann.until("both ready", () => keys(ann.fields?.p_ready).every((k) => lookup(ann.fields?.p_ready, k) === true));
const start = await ann.reply(ann.move("start_game"));
check("start_game ACK", start.type === "ACK", JSON.stringify(start).slice(0, 160));
await ann.until("MatchIntro", () => ann.statuses.includes("MatchIntro"));
await ann.until("ActiveTurn", () => ann.status() === "ActiveTurn", 40000);
check("MatchIntro -> ActiveTurn", ann.statuses.indexOf("MatchIntro") >= 0 && ann.statuses.indexOf("ActiveTurn") > ann.statuses.indexOf("MatchIntro"), ann.statuses.join(">"));

const byId = (id: string): Player => (id === ann.id ? ann : bob);
const first = byId(shooterOf(ann.fields?.shooter));
const second = first === ann ? bob : ann;
check("turn 1 shooter is a human player", shooterOf(ann.fields?.shooter) === ann.id || shooterOf(ann.fields?.shooter) === bob.id, JSON.stringify(ann.fields?.shooter));
const wrong = await second.reply(second.move("shoot", { weapon: "BallistaArrow", angle_milli: 45000, power_milli: 70000 }));
check("out-of-turn SHOOT refused", wrong.type === "ERROR", JSON.stringify(wrong.error ?? wrong).slice(0, 140));
const shot1 = await first.reply(first.move("shoot", { weapon: "BallistaArrow", angle_milli: 45000, power_milli: 70000 }));
check("player 1 SHOOT ACK", shot1.type === "ACK");
await ann.until("shot in flight or settling", () => ann.statuses.includes("ProjectileInFlight") || ann.statuses.includes("ShotSettle"));
await ann.until("ShotSettle", () => ann.statuses.includes("ShotSettle"), 20000);
check("ProjectileInFlight -> ShotSettle", ann.statuses.includes("ProjectileInFlight") && ann.statuses.includes("ShotSettle"), ann.statuses.join(">"));
// The 2 s downtime: even the NEXT shooter may not fire until ActiveTurn.
const early = await second.reply(second.move("shoot", { weapon: "BallistaArrow", angle_milli: 45000, power_milli: 70000 }));
const earlyStatus = ann.status();
check("early SHOOT during downtime refused", early.type === "ERROR" && earlyStatus !== "ActiveTurn", earlyStatus + " " + JSON.stringify(early.error ?? early).slice(0, 120));
await ann.until("turn 2 ActiveTurn", () => ann.status() === "ActiveTurn" && Number(ann.fields?.turn_no) === 2, 30000);
check("turn 2 belongs to player 2", shooterOf(ann.fields?.shooter) === second.id);

// Aim relay: ephemeral, rate-limited, never in the log.
const posBeforeAim = ann.position;
const seenBefore = first.inbox.filter((m) => m.type === "EPHEMERAL").length;
for (let i = 0; i < 10; i++) second.ws.send(JSON.stringify({ type: "EPHEMERAL", channel: "AIM", data: { angleDeg: 40 + i, power: 60, weapon: "ballista_arrow" } }));
await sleep(600);
const relayed = first.inbox.filter((m) => m.type === "EPHEMERAL").length - seenBefore;
check("AIM relayed, rate-limited, not durable", relayed >= 1 && relayed < 10 && ann.position === posBeforeAim, relayed + "/10 relayed; position " + posBeforeAim + "->" + ann.position);

const shot2 = await second.reply(second.move("shoot", { weapon: "CatapultBoulder", angle_milli: 50000, power_milli: 72000 }));
check("player 2 SHOOT ACK", shot2.type === "ACK");
await ann.until("turn 2 shot in flight", () => Number(ann.fields?.shot_turn) === 2);

// Player 2 drops and comes back with ?lastPosition.
const lastSeen = bob.position;
bob.ws.close();
await ann.until("bob offline", () => lookup(ann.fields?.p_online, bob.id) === false, 15000);
check("disconnect -> p_online false (presence move)", true);
await sleep(1500);
const bob2 = new Player("bob-again");
bob2.token = bob.token; bob2.subject = bob.subject; bob2.id = bob.id;
await bob2.connect(lastSeen);
await bob2.until("reconnect snapshot", () => bob2.inbox.find((m) => m.type === "SNAPSHOT" && m.reason === "reconnect"));
await ann.until("bob online again", () => lookup(ann.fields?.p_online, bob.id) === true, 15000);
await bob2.until("bob2 caught up with ann", () => bob2.position >= ann.position && ann.position >= 0);
await ann.until("ann caught up with bob2", () => ann.position >= bob2.position);
const same = ann.position === bob2.position && JSON.stringify(ann.fields) === JSON.stringify(bob2.fields);
check("reconnect with ?lastPosition: consistent snapshot", same, "lastPosition=" + lastSeen + " now ann=" + ann.position + " bob=" + bob2.position);

ann.ws.close(); bob2.ws.close();
const ok = checks.every((c) => c.ok);
console.log(JSON.stringify({ room, passed: checks.filter((c) => c.ok).length, total: checks.length, statusesSeenByPlayer1: ann.statuses, finalPosition: ann.position, wallMs: Date.now() - t0 }));
process.exit(ok ? 0 : 1);
