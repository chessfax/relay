// Protocol 2.1 (ADR 0008): Switching Time Control in Find an opponent. waitingTimeControls on a
// waiting answer, POST /v2/match/switch, its refusal no_ticket_waiting, and the replay of
// protocol/vectors/match-v2.1.json.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SIMILAR_WAIT_MS, offerOrder } from "../../src/matchmaker";
import { newToken, sha256Hex } from "../../src/secrets";
import vectorFile from "../../protocol/vectors/match-v2.1.json?raw";
import { ORIGIN, call, freshV6 } from "../helpers";
import { events2, matchmaker, resetMatchmaker, tc } from "./helpers";

const enter = (seatSecret: string, days: number, v = "2.0") =>
  call("POST", "/v2/match", { ip: freshV6(), body: { v, timeControl: tc(days), seatSecret } });
const status = (seatSecret: string) => call("GET", "/v2/match", { secret: seatSecret });
const switchTo = (seatSecret: string, days: number) =>
  call("POST", "/v2/match/switch", { secret: seatSecret, body: { v: "2.1", timeControl: tc(days) } });

beforeEach(resetMatchmaker);

const MINUTE = 60_000;

/** Sets when [seatSecret]'s Ticket was opened, so a test can stage waits of hours in milliseconds. */
async function openedAt(seatSecret: string, at: number): Promise<void> {
  const hash = await sha256Hex(seatSecret);
  await runInDurableObject(matchmaker(), async (_i, state) => {
    state.storage.sql.exec("UPDATE tickets SET created_at = ? WHERE seat_hash = ?", at, hash);
  });
}

/** Opens a Ticket at each [days, minutes after base], base a day ago, and returns their secrets. */
async function waitSince(...tickets: [days: number, minute: number][]): Promise<string[]> {
  const base = Date.now() - 86_400_000;
  const out: string[] = [];
  for (const [days, minute] of tickets) {
    const secret = newToken();
    await enter(secret, days);
    await openedAt(secret, base + minute * MINUTE);
    out.push(secret);
  }
  return out;
}

describe("waitingTimeControls", () => {
  it("is present only when a Ticket waits at another Time Control", async () => {
    const a = newToken();
    expect((await enter(a, 3)).json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    expect(Object.keys((await status(a)).json)).toEqual(["status", "ticketExpiresAt"]);

    await resetMatchmaker();
    await enter(newToken(), 7);
    await enter(newToken(), 1);
    const c = newToken();
    const waiting = await enter(c, 3);
    // Opened a moment apart, a similar wait: nearest to 3 days first.
    expect(waiting.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number), waitingTimeControls: [tc(1), tc(7)] });
    expect((await status(c)).json.waitingTimeControls).toEqual([tc(1), tc(7)]);
  });
});

describe("offer order (owner, 2026-12-08)", () => {
  it("puts the longest wait first", async () => {
    await waitSince([7, 0], [1, 180]);
    const a = newToken();
    // 1 day is nearer 3, but 7 days has waited three hours longer.
    expect((await enter(a, 3)).json.waitingTimeControls).toEqual([tc(7), tc(1)]);
    expect((await status(a)).json.waitingTimeControls).toEqual([tc(7), tc(1)]);
  });

  it("breaks a similar wait (59 minutes apart) by the nearest days", async () => {
    await waitSince([1, 0], [3, 59]);
    expect((await enter(newToken(), 7)).json.waitingTimeControls).toEqual([tc(3), tc(1)]);
  });

  it("keeps the longest wait first when they are 61 minutes apart", async () => {
    await waitSince([1, 0], [3, 61]);
    expect((await enter(newToken(), 7)).json.waitingTimeControls).toEqual([tc(1), tc(3)]);
  });

  it("orders by the oldest Ticket at each Time Control", async () => {
    // Two Tickets at one Time Control pair at once, so the rare state is written directly: 7 days
    // holds one Ticket opened at minute 0 and one at 200; 1 day one at minute 100.
    const base = Date.now() - 86_400_000;
    await runInDurableObject(matchmaker(), async (_i, state) => {
      for (const [days, minute] of [[7, 0], [7, 200], [1, 100]] as const) {
        const at = base + minute * MINUTE;
        state.storage.sql.exec(
          "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at) VALUES (?, '2.0', ?, ?, ?)",
          await sha256Hex(newToken()),
          JSON.stringify(tc(days)),
          at,
          at + 7 * 86_400_000,
        );
      }
    });
    expect((await enter(newToken(), 3)).json.waitingTimeControls).toEqual([tc(7), tc(1)]);
  });

  it("is a total order that never chains the hour", () => {
    const w = (days: number, minute: number, ms = 0) => ({ tc: { kind: "correspondence" as const, days }, opened: minute * MINUTE + ms });
    const days = (list: { tc: { days: number } }[]) => list.map((x) => x.tc.days);
    expect(SIMILAR_WAIT_MS).toBe(3_600_000);
    // Groups {0, 50} and {100}: 100 is within an hour of 50 but not of the group's first.
    expect(days(offerOrder([w(7, 100), w(3, 50), w(1, 0)], 5))).toEqual([3, 1, 7]);
    // Exactly an hour is similar; a millisecond more is not.
    expect(days(offerOrder([w(1, 0), w(3, 60)], 7))).toEqual([3, 1]);
    expect(days(offerOrder([w(1, 0), w(3, 60, 1)], 7))).toEqual([1, 3]);
    // Equally near: the shorter first.
    expect(days(offerOrder([w(7, 0), w(3, 10)], 5))).toEqual([3, 7]);
  });

  it("never counts the caller's own Ticket, and only Tickets opened before it", async () => {
    const first = newToken();
    const later = newToken();
    await enter(first, 1);
    await enter(later, 3);
    // The arriving player hears of the Ticket already waiting; the one waiting first hears nothing.
    expect((await status(later)).json.waitingTimeControls).toEqual([tc(1)]);
    expect((await status(first)).json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    // A repeated POST of the waiting Ticket answers as GET does.
    expect((await enter(first, 1)).json.waitingTimeControls).toBeUndefined();
  });

  it("leaves a 2.0 phone's waiting answer byte for byte as it was", async () => {
    const a = newToken();
    const res = await SELF.fetch(`${ORIGIN}/v2/match`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshV6() },
      body: JSON.stringify({ v: "2.0", timeControl: tc(3), seatSecret: a }),
    });
    const text = await res.text();
    expect(text).toMatch(/^\{"status":"waiting","ticketExpiresAt":\d+\}$/);
    const read = await SELF.fetch(`${ORIGIN}/v2/match`, { headers: { Authorization: `Bearer ${a}`, "CF-Connecting-IP": freshV6() } });
    expect(await read.text()).toBe(text);
    // A matched answer keeps the 2.0 keys, in order, with the pin v3 adds ("Request shapes (v3)").
    const matched = await enter(newToken(), 3);
    expect(Object.keys(matched.json)).toEqual(["status", "v", "gameId", "side", "timeControl", "startedAt", "serverTime"]);
  });
});

describe("POST /v2/match/switch", () => {
  it("pairs with the oldest Ticket at the Time Control, which keeps its own Time Control", async () => {
    // A 0.7.x phone waits at 7 days; it never hears of the switch and checks only its own Time Control.
    const waiting = newToken();
    await enter(waiting, 7, "2.0");
    const other = newToken();
    await enter(other, 1);
    const arriving = newToken();
    expect((await enter(arriving, 3)).json.waitingTimeControls).toEqual([tc(1), tc(7)]);

    const switched = await switchTo(arriving, 7);
    expect(switched.status).toBe(200);
    expect(Object.keys(switched.json)).toEqual(["status", "v", "gameId", "side", "timeControl", "startedAt", "serverTime"]);
    expect(switched.json).toMatchObject({ status: "matched", timeControl: tc(7) });

    const theirs = await status(waiting);
    expect(theirs.json).toMatchObject({ status: "matched", gameId: switched.json.gameId, timeControl: tc(7), startedAt: switched.json.startedAt });
    expect([theirs.json.side, switched.json.side].sort()).toEqual(["black", "white"]);
    // The Game is pinned as pairing pins it: the default pin, the older Ticket's Time Control, started now.
    const read = await events2(switched.json.gameId, waiting);
    expect(read.json).toMatchObject({ v: "2.0", status: "active", timeControl: tc(7), inviteExpiresAt: null });
    expect(read.json.deadline).toBe(read.json.startedAt + 7 * 86_400_000);
    // The 1-day Ticket keeps waiting and hears of nothing older.
    expect((await status(other)).json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
  });

  it("pairs with the oldest Ticket when two older ones wait at that Time Control", async () => {
    // Two Tickets at one Time Control pair at once, so the rare state is written directly.
    const [older, newer] = [newToken(), newToken()];
    const now = Date.now();
    await runInDurableObject(matchmaker(), async (_i, state) => {
      for (const [secret, at] of [[newer, now - 1_000], [older, now - 2_000]] as const) {
        state.storage.sql.exec(
          "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at) VALUES (?, '2.0', ?, ?, ?)",
          await sha256Hex(secret),
          JSON.stringify(tc(7)),
          at,
          at + 7 * 86_400_000,
        );
      }
    });
    const a = newToken();
    await enter(a, 3);
    expect((await status(a)).json.waitingTimeControls).toEqual([tc(7)]);
    const switched = await switchTo(a, 7);
    expect((await status(older)).json.gameId).toBe(switched.json.gameId);
    expect((await status(newer)).json.status).toBe("waiting");
  });

  it("gives the Game the default pin, whatever the older Ticket's v", async () => {
    const waiting = newToken();
    await enter(waiting, 7, "2.3");
    const arriving = newToken();
    await enter(arriving, 3);
    const switched = await switchTo(arriving, 7);
    expect(switched.json.v).toBe("2.0");
    expect((await events2(switched.json.gameId, arriving)).json.v).toBe("2.0");
  });

  it("refuses no_ticket_waiting when nobody waits there, and the Ticket keeps waiting unchanged", async () => {
    const a = newToken();
    const before = (await enter(a, 3)).json;
    const refused = await switchTo(a, 7);
    expect([refused.status, refused.json.error.code]).toEqual([409, "no_ticket_waiting"]);
    expect((await status(a)).json).toEqual(before);
    // Its own Time Control is refused too.
    expect((await switchTo(a, 3)).json.error.code).toBe("no_ticket_waiting");
    // And it still pairs at 3 days.
    expect((await enter(newToken(), 3)).json.status).toBe("matched");
    expect((await status(a)).json.status).toBe("matched");
  });

  it("never lets the Ticket waiting first join a later one", async () => {
    const first = newToken();
    const later = newToken();
    await enter(first, 3);
    await enter(later, 7);
    expect((await switchTo(first, 7)).json.error.code).toBe("no_ticket_waiting");
    expect((await status(later)).json.waitingTimeControls).toEqual([tc(3)]);
    expect((await switchTo(later, 3)).json).toMatchObject({ status: "matched", timeControl: tc(3) });
  });

  it("serialises two switches at one Ticket: one wins, the other gets no_ticket_waiting and still waits", async () => {
    for (let round = 0; round < 5; round++) {
      await resetMatchmaker();
      const b = newToken();
      const a = newToken();
      const c = newToken();
      await enter(b, 1);
      await enter(a, 3);
      await enter(c, 7);
      const [ra, rc] = await Promise.all([switchTo(a, 1), switchTo(c, 1)]);
      const statuses = [ra.status, rc.status].sort();
      expect(statuses).toEqual([200, 409]);
      const [winner, loser, loserSecret] = ra.status === 200 ? [ra, rc, c] : [rc, ra, a];
      expect(loser.json.error.code).toBe("no_ticket_waiting");
      expect((await status(b)).json.gameId).toBe(winner.json.gameId);
      expect((await status(loserSecret)).json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    }
  });

  it("answers ticket_matched for a matched Ticket and ticket_not_found for none", async () => {
    const a = newToken();
    await enter(a, 3);
    const paired = await enter(newToken(), 3);
    const late = await switchTo(a, 7);
    expect(late.status).toBe(409);
    expect(late.json.error).toMatchObject({ code: "ticket_matched", status: "matched", gameId: paired.json.gameId, timeControl: tc(3) });
    const none = await switchTo(newToken(), 7);
    expect([none.status, none.json.error.code]).toEqual([404, "ticket_not_found"]);
  });

  it("checks the bearer, then the body, then the Ticket; serves only major 2", async () => {
    expect((await call("POST", "/v2/match/switch", { body: { v: "2.1", timeControl: tc(7) } })).json.error.code).toBe("bad_seat_secret");
    expect((await call("POST", "/v2/match/switch", { secret: "short", body: { v: "x", timeControl: tc(7) } })).json.error.code).toBe("bad_seat_secret");
    const unknown = newToken();
    expect((await call("POST", "/v2/match/switch", { secret: unknown, body: { v: "2.1", timeControl: tc(2) } })).json.error.code).toBe("bad_request");
    expect((await call("POST", "/v2/match/switch", { secret: unknown, body: { v: "2.1", timeControl: { kind: "live", base: 300, increment: 0 } } })).json.error.code).toBe(
      "unsupported_time_control",
    );
    expect((await call("POST", "/v2/match/switch", { secret: unknown, body: { v: "1.0", timeControl: tc(7) } })).json.error.code).toBe("unsupported_version");
    expect((await call("POST", "/v2/match/switch", { secret: unknown, body: [] })).json.error.code).toBe("bad_request");
    expect((await call("GET", "/v2/match/switch", { secret: unknown })).status).toBe(405);
    expect((await call("POST", "/v1/match/switch", { secret: unknown, body: { v: "1.0", timeControl: tc(7) } })).status).toBe(404);
  });

  it("records match_paired and match_switched, and counts no Ticket", async () => {
    await enter(newToken(), 7);
    const a = newToken();
    await enter(a, 3);
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await switchTo(a, 7);
    const events = spy.mock.calls.map(([p]) => p!).filter((p) => p.indexes![0] === p.blobs![0]).map((p) => p.blobs![0]);
    expect(events).toContain("match_paired");
    expect(events).toContain("match_switched");
    const requests = spy.mock.calls.map(([p]) => p!).filter((p) => p.blobs!.length === 5 && p.indexes![0] === p.blobs![1]);
    expect(requests.map((p) => p.blobs![1])).toEqual(["match_switch"]);
    spy.mockRestore();
  });
});

// ---- protocol/vectors/match-v2.1.json -----------------------------------------------------------

interface VRequest {
  method: string;
  path: string;
  bearer: string | null;
  body: Record<string, unknown> | null;
}
interface VTicket {
  ticket: string;
  timeControl: unknown;
  openedAtMinute?: number;
}
interface VResponse {
  status: number;
  sameGame?: string;
  body: unknown;
}

const vectors = JSON.parse(vectorFile) as {
  version: string;
  field: string;
  refusal: { status: number; code: string };
  anyValue: string[];
  similarWaitMs: number;
  cases: { name: string; before: VTicket[]; request: VRequest; response: VResponse; after: { ticket: string; response: VResponse }[] }[];
  races: { name: string; before: VTicket[]; requests: VRequest[]; winner: VResponse; loser: VResponse; loserAfter: VResponse }[];
};

/**
 * [body] as a Relay that also serves v3 answers it ("Versions in v3"): a matched answer, and the one
 * inside `ticket_matched`, says the pin in `v` after `status`, and `majors` lists 3.
 */
function asServedWithV3(body: unknown): unknown {
  if (Array.isArray(body) || body === null || typeof body !== "object") return body;
  const o = body as Record<string, unknown>;
  if (o.error) return { error: asServedWithV3(o.error) };
  if (Array.isArray(o.majors)) return { ...o, majors: [1, 2, 3] };
  if (o.status !== "matched") return o;
  return Object.fromEntries(Object.entries(o).flatMap(([k, v]) => (k === "status" ? [[k, v], ["v", "2.0"]] : [[k, v]])));
}

/** The example's shape, with each anyValue key's value replaced by "any value of the same type". */
function expected(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(expected);
  if (body === null || typeof body !== "object") return body;
  return Object.fromEntries(
    Object.entries(body).map(([k, v]) => [k, vectors.anyValue.includes(k) ? expect.any(v!.constructor as any) : expected(v)]),
  );
}

/** Replaces "<A>" with A's secret, a fresh one per letter. */
function secrets(): (letter: string) => string {
  const known = new Map<string, string>();
  return (letter) => known.get(letter) ?? (known.set(letter, newToken()), known.get(letter)!);
}

function send(r: VRequest, secret: (letter: string) => string) {
  const body = r.body && JSON.parse(JSON.stringify(r.body).replace(/"<([A-Z])>"/g, (_m, l: string) => JSON.stringify(secret(l))));
  return call(r.method, r.path, { ip: freshV6(), secret: r.bearer ? secret(r.bearer) : undefined, body: body ?? undefined });
}

/**
 * Opens [before] in order, each at its openedAtMinute or 120 minutes after the one before, counted
 * from a day ago, so a Ticket the case then opens is the latest.
 */
async function open(before: VTicket[], secret: (letter: string) => string): Promise<void> {
  const base = Date.now() - 86_400_000;
  let minute = -120;
  for (const t of before) {
    await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: t.timeControl, seatSecret: secret(t.ticket) } });
    minute = t.openedAtMinute ?? minute + 120;
    await openedAt(secret(t.ticket), base + minute * MINUTE);
  }
}

function check(got: { status: number; json: any }, want: VResponse, games: Map<string, string>): void {
  expect(got.status).toBe(want.status);
  const body = asServedWithV3(want.body) as Record<string, any>;
  expect(got.json).toEqual(expected(body));
  expect(Object.keys(got.json)).toEqual(Object.keys(body));
  if (body.error) expect(Object.keys(got.json.error)).toEqual(Object.keys(body.error));
  if (want.sameGame) {
    const seen = games.get(want.sameGame);
    if (seen) expect(got.json.gameId).toBe(seen);
    else games.set(want.sameGame, got.json.gameId);
  }
}

describe("protocol/vectors/match-v2.1.json", () => {
  it("names the field and the refusal the Relay uses", () => {
    expect([vectors.version, vectors.field, vectors.refusal.code, vectors.refusal.status]).toEqual(["2.1", "waitingTimeControls", "no_ticket_waiting", 409]);
    expect(vectors.similarWaitMs).toBe(SIMILAR_WAIT_MS);
  });

  for (const c of vectors.cases) {
    it(`case ${c.name}`, async () => {
      const secret = secrets();
      const games = new Map<string, string>();
      await open(c.before, secret);
      check(await send(c.request, secret), c.response, games);
      for (const a of c.after) check(await status(secret(a.ticket)), a.response, games);
    });
  }

  for (const r of vectors.races) {
    it(`race ${r.name}`, async () => {
      for (let round = 0; round < 3; round++) {
        await resetMatchmaker();
        const secret = secrets();
        await open(r.before, secret);
        const answers = await Promise.all(r.requests.map((q) => send(q, secret)));
        const winner = answers.findIndex((a) => a.status === r.winner.status);
        expect(winner).toBeGreaterThanOrEqual(0);
        const loser = 1 - winner;
        check(answers[winner]!, r.winner, new Map());
        check(answers[loser]!, r.loser, new Map());
        check(await status(secret(r.requests[loser]!.bearer!)), r.loserAfter, new Map());
      }
    });
  }
});
