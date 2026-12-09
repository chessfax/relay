// protocol/vectors/cancel-v3.5.json against the Worker: every scenario and both orders of every race,
// replayed on a real Game at the vectors' own Relay times (a faked Date, which the Game's Durable
// Object reads too). The vectors' Game ids, seat secrets and tokens stand for this Game's. The file
// reads a Game through /v2/, so it runs only where major 2 is served.
import { SELF, env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import cancelText from "../../protocol/vectors/cancel-v3.5.json?raw";
import { newToken } from "../../src/secrets";
import { ORIGIN, freshIp, freshV6 } from "../helpers";
import { DAY, resetMatchmaker, setBeats, steadyBeats, tc } from "../v2/helpers";

const V = JSON.parse(cancelText);
type Seat = "white" | "black" | "other";

interface Step {
  at: number;
  as?: Seat;
  request?: string;
  body?: any;
  alarm?: true;
  expect?: { status: number; body?: any; error?: any };
  effects?: { liveSockets?: number; results?: { seat: "white" | "black"; outcome: string }[] } | null;
}

interface VGame {
  pin: string;
  days: number;
  createdAt: number;
  startedAt: number | null;
  rated?: true;
  tokens?: Partial<Record<"white" | "black", string>>;
}

/** The real Game a vector Game stands for: its id, each seat's secret, and each noted seat's note. */
interface Real {
  gameId: string;
  secrets: Record<Seat, string>;
  notes: Partial<Record<"white" | "black", string>>;
}

const json = async (res: Response) => {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
};

const post = async (path: string, body: unknown, secret?: string) => {
  const res = await SELF.fetch(ORIGIN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshV6(), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await json(res) };
};

const clock = (at: number) => vi.setSystemTime(at);

/** A Game made as the vector says: by an Invite Code White creates, or, with tokens, by Find an opponent. */
async function makeGame(g: VGame): Promise<Real> {
  const other = newToken();
  if (g.tokens) {
    clock(g.startedAt!);
    const both = g.tokens.white !== undefined && g.tokens.black !== undefined;
    const held = (Object.keys(g.tokens) as ("white" | "black")[]).sort();
    // The Matchmaker picks sides at random: pair again until the noted Tickets hold the vector's seats.
    for (let attempt = 0; attempt < 64; attempt++) {
      await resetMatchmaker();
      const [a, b] = [newToken(), newToken()];
      const ticket = (s: string, note: boolean) => ({ v: "3.4", timeControl: tc(g.days), seatSecret: s, ...(note ? { note: "new" } : {}) });
      const first = await post("/v3/match", ticket(a, true));
      const second = await post("/v3/match", ticket(b, both));
      expect(second.json.status, JSON.stringify(second.json)).toBe("matched");
      const sideOfB = second.json.side as "white" | "black";
      const sideOfA = sideOfB === "white" ? "black" : "white";
      const notes: Real["notes"] = { [sideOfA]: first.json.note, ...(both ? { [sideOfB]: second.json.note } : {}) };
      if (JSON.stringify(Object.keys(notes).sort()) !== JSON.stringify(held)) continue;
      return { gameId: second.json.gameId, secrets: { [sideOfA]: a, [sideOfB]: b, other } as Record<Seat, string>, notes };
    }
    throw new Error("no pairing put the note on the vector's seat");
  }
  clock(g.createdAt);
  const major = g.pin === "1.0" ? 1 : 2;
  const created =
    major === 1
      ? await post("/v1/games", { v: "1.0", side: "white", daysPerMove: g.days, invite: "code" })
      : await post("/v2/games", { v: "2.0", side: "white", timeControl: tc(g.days), invite: "code" });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const black = newToken();
  if (g.startedAt !== null) {
    clock(g.startedAt);
    const redeemed = await post(`/v${major}/invites/${encodeURIComponent(created.json.inviteCode)}/redeem`, { v: g.pin, seatSecret: black });
    expect(redeemed.status, JSON.stringify(redeemed.json)).toBe(200);
  }
  return { gameId: created.json.gameId, secrets: { white: created.json.seatSecret, black, other }, notes: {} };
}

/** Replaces the vector's Game id with the real one at every depth. */
function swap<T>(value: T, from: string, to: string): T {
  if (typeof value === "string") return value.replaceAll(from, to) as T;
  if (Array.isArray(value)) return value.map((v) => swap(v, from, to)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v, from, to)])) as T;
  return value;
}

async function send(step: Step, vectorId: string, real: Real): Promise<{ status: number; json: any }> {
  clock(step.at);
  const secret = real.secrets[step.as!];
  const [method, rawPath] = step.request!.split(" ") as [string, string];
  const path = rawPath.replace("{gameId}", real.gameId);
  let body = swap(step.body, vectorId, real.gameId);
  if (path === "/v3/sync") body = { ...body, games: body.games.map((g: object) => ({ ...g, seatSecret: secret })) };
  if (method === "GET") {
    const res = await SELF.fetch(ORIGIN + path, { headers: { Authorization: `Bearer ${secret}`, "CF-Connecting-IP": freshIp() } });
    return { status: res.status, json: await json(res) };
  }
  return post(path, body, path === "/v3/sync" ? undefined : secret);
}

/** The answer holds every field the vector shows, its error's `message` aside. */
function expectAnswer(got: { status: number; json: any }, want: NonNullable<Step["expect"]>, vectorId: string, real: Real, where: string) {
  expect(got.status, `${where}: ${JSON.stringify(got.json)}`).toBe(want.status);
  const shown = swap(want.error ? { error: want.error } : want.body, vectorId, real.gameId);
  if (shown !== undefined) expect(got.json, where).toMatchObject(shown);
  if (want.error && !("cancelled" in want.error)) expect(got.json.error.cancelled, `${where}: no cancelled`).toBeUndefined();
}

async function expectEffects(effects: Step["effects"], real: Real, sockets: WebSocket[], closed: Map<WebSocket, number>, where: string) {
  if (effects?.liveSockets) {
    await vi.waitFor(() => expect(sockets.map((ws) => closed.get(ws)), `${where}: live sockets`).toEqual(sockets.map(() => effects.liveSockets)));
  }
  for (const r of effects?.results ?? []) {
    // The result reaches the phone through a settle of the seat's note.
    const settled = await post("/v3/note/settle", { v: "3.4", note: real.notes[r.seat] });
    expect(settled.json.settled, `${where}: ${r.seat}'s token`).toEqual([expect.objectContaining({ outcome: r.outcome })]);
  }
}

/** Both seats' live sockets on [real], with the code each closes with. */
async function openSockets(real: Real): Promise<{ sockets: WebSocket[]; closed: Map<WebSocket, number> }> {
  const sockets: WebSocket[] = [];
  const closed = new Map<WebSocket, number>();
  for (const side of ["white", "black"] as const) {
    const ticket = await post("/v3/live/ticket", { v: "3.5", gameId: real.gameId }, real.secrets[side]);
    if (ticket.status !== 200) continue;
    const res = await SELF.fetch(`${ORIGIN}/v3/live`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `chessfax.v3, ticket.${ticket.json.ticket}`, "CF-Connecting-IP": freshIp() },
    });
    const ws = res.webSocket!;
    ws.accept();
    ws.addEventListener("close", (e) => closed.set(ws, e.code));
    sockets.push(ws);
  }
  return { sockets, closed };
}

const stubOf = (gameId: string) => env.GAME.get(env.GAME.idFromString(gameId));

let fullSet = false;
beforeAll(async () => {
  fullSet = ((await (await SELF.fetch(`${ORIGIN}/health`)).json()) as { majors: number[] }).majors.includes(2);
});
beforeEach(async (ctx) => {
  if (!fullSet) ctx.skip();
  await resetMatchmaker();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

/** No Outage Grace: the Heartbeat beat steadily through the vector's whole time. */
const steady = (g: VGame | null, last: number) => setBeats(steadyBeats((g?.createdAt ?? last) - DAY, last + DAY));

describe("protocol/vectors/cancel-v3.5.json", () => {
  it("has the order of checks this Relay runs", () => {
    expect(V.checks.map((c: { code: string }) => c.code)).toEqual([
      "game_not_found",
      "bad_seat_secret",
      "game_not_started",
      "version_mismatch",
      "game_closed",
      "time_up",
      "move_played",
      "cancel_not_allowed",
      "cancel_too_early",
    ]);
    expect(V.tombstoneDays).toBe(30);
  });

  for (const scenario of V.scenarios as { name: string; gameId: string; game: VGame | null; steps: Step[] }[]) {
    it(scenario.name, async () => {
      await steady(scenario.game, scenario.steps.at(-1)!.at);
      const real: Real = scenario.game
        ? await makeGame(scenario.game)
        : { gameId: "c".repeat(64), secrets: { white: newToken(), black: newToken(), other: newToken() }, notes: {} };
      let live = { sockets: [] as WebSocket[], closed: new Map<WebSocket, number>() };
      for (const [i, step] of scenario.steps.entries()) {
        const where = `step ${i} (${step.request ?? "alarm"})`;
        if (step.alarm) {
          clock(step.at);
          await runDurableObjectAlarm(stubOf(real.gameId));
          continue;
        }
        if (step.effects?.liveSockets) {
          clock(step.at);
          live = await openSockets(real);
        }
        expectAnswer(await send(step, scenario.gameId, real), step.expect!, scenario.gameId, real, where);
        await expectEffects(step.effects, real, live.sockets, live.closed, where);
      }
    });
  }

  for (const race of V.races) {
    for (const order of race.orders) {
      it(`${race.name}, taken ${order.order.join(" then ")}`, async () => {
        await steady(race.game, order.after.at(-1).at);
        const real = await makeGame(race.game);
        const live = await openSockets(real);
        for (const [i, name] of order.order.entries()) {
          const where = `request ${name}`;
          expectAnswer(await send(race.requests[name], race.gameId, real), order.answers[i], race.gameId, real, where);
          await expectEffects(order.effects?.[i] ?? null, real, live.sockets, live.closed, where);
        }
        for (const step of order.after) expectAnswer(await send(step, race.gameId, real), step.expect, race.gameId, real, "after");
      });
    }
  }
});
