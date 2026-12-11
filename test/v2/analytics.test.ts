// v2 section 7: Analytics Engine. One data point per request and per event, never an identifier,
// the daily Matchmaker summary, and a failed write that costs no request. Error words and client
// words (PV64).
import { SELF, createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientWord, errorWord, timeControlWord, waitBucket } from "../../src/analytics";
import worker from "../../src/index";
import { PublicLog, utcDay } from "../../src/log";
import { Matchmaker } from "../../src/matchmaker";
import { clientKey } from "../../src/limits";
import { newToken, sha256Hex } from "../../src/secrets";
import { ORIGIN, call, freshIp } from "../helpers";
import { post3 } from "../v3/helpers";
import { DAY, HOUR, MINUTE, append2, create2, events2, matchmaker, play2, redeem2, resetMatchmaker, start2, tc, utc } from "./helpers";

const record = () => vi.spyOn(env.ANALYTICS!, "writeDataPoint");
type Spy = ReturnType<typeof record>;
const points = (spy: Spy) => spy.mock.calls.map(([p]) => p!);
const index = (p: AnalyticsEngineDataPoint) => p.indexes![0] as string;
/** A request point is indexed by its route (blob2); a refusal point by "refusal"; an event by itself. */
const requestPoints = (spy: Spy) => points(spy).filter((p) => p.blobs!.length === 5 && index(p) === p.blobs![1]);
const refusalPoints = (spy: Spy) => points(spy).filter((p) => index(p) === "refusal");
/** An event point, or a match point (an event with its Time Control word). */
const eventPoints = (spy: Spy) => points(spy).filter((p) => p.blobs!.length <= 2 && index(p) === p.blobs![0] && !["seat_major", "matchmaker_daily"].includes(index(p)));
const matchPoints = (spy: Spy) => points(spy).filter((p) => index(p).startsWith("match_") && index(p) !== "match_switch" && index(p) === p.blobs![0]);
const ticketEnds = (spy: Spy) => points(spy).filter((p) => index(p) === "ticket_ended");

afterEach(() => vi.restoreAllMocks());

describe("request data points", () => {
  it("carry the major, a fixed route name and the status class", async () => {
    const spy = record();
    await call("GET", "/health");
    await call("GET", "/v1/nope");
    await call("GET", "/v3/games");
    await call("GET", "/v2/log");
    await call("GET", "/v2/match", { secret: newToken() });
    await call("POST", "/v1/games", { ip: freshIp(), body: { v: "1.0", side: "white", daysPerMove: 3 } });
    expect(requestPoints(spy)).toEqual([
      { blobs: ["-", "health", "2xx", "-", "other"], doubles: [1], indexes: ["health"] },
      { blobs: ["v1", "unknown", "4xx", "not_found", "other"], doubles: [1], indexes: ["unknown"] },
      { blobs: ["-", "unknown", "4xx", "method_not_allowed", "other"], doubles: [1], indexes: ["unknown"] },
      { blobs: ["v2", "log_index", "2xx", "-", "other"], doubles: [1], indexes: ["log_index"] },
      { blobs: ["v2", "match_read", "4xx", "ticket_not_found", "other"], doubles: [1], indexes: ["match_read"] },
      { blobs: ["v1", "games_create", "2xx", "-", "other"], doubles: [1], indexes: ["games_create"] },
    ]);
    expect(eventPoints(spy)).toEqual([{ blobs: ["game_created"], doubles: [1], indexes: ["game_created"] }]);
  });

  it("never carry an address, a Seat, a Game, an invite, a Ticket or a contact", async () => {
    const spy = record();
    const ip = freshIp();
    const created = await create2();
    const joiner = newToken();
    await call("POST", `/v2/invites/${created.inviteCode}/redeem`, { ip, body: { v: "2.0", seatSecret: joiner } });
    const game = { gameId: created.gameId, white: created.seatSecret, black: joiner };
    const contact = newToken();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact });
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "move", uci: "e2e4" });
    await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "resign" });
    await events2(game.gameId, game.black);
    const ticketA = newToken();
    const ticketB = newToken();
    await call("POST", "/v2/match", { ip, body: { v: "2.0", timeControl: tc(1), seatSecret: ticketA } });
    const matched = await call("POST", "/v2/match", { ip, body: { v: "2.0", timeControl: tc(1), seatSecret: ticketB } });
    const inviteId = "ab".repeat(32);
    await call("PUT", `/v2/contact-invites/${inviteId}`, { ip, body: { v: "2.0", side: "white", timeControl: tc(3), seatSecret: newToken() } });

    const secrets = [created.seatSecret, joiner, contact, ticketA, ticketB];
    const forbidden = [
      ip,
      created.gameId,
      matched.json.gameId,
      created.inviteCode,
      created.inviteCode.replace("-", ""),
      inviteId,
      await sha256Hex(created.gameId),
      ...secrets,
      ...(await Promise.all(secrets.map(sha256Hex))),
    ];
    const written = spy.mock.calls.map(([p]) => JSON.stringify(p));
    expect(written.length).toBeGreaterThan(10);
    for (const point of written) for (const id of forbidden) expect(point).not.toContain(id);
    const events = eventPoints(spy).map((p) => p.blobs![0]);
    expect(events).toEqual(["game_created", "invite_redeemed", "game_ended:resignation", "match_waiting", "match_paired", "game_created", "game_created"]);
  });

  it("are written for each Game's end, by reason", async () => {
    const spy = record();
    const created = await create2();
    const secret = newToken();
    await redeem2(created.inviteCode, secret);
    await play2({ gameId: created.gameId, white: created.seatSecret, black: secret }, ["f2f3", "e7e5", "g2g4", "d8h4"], { end: true, result: "0-1" });
    expect(spy.mock.calls.map(([p]) => p!.blobs![0])).toContain("game_ended:final-move");
  });
});

describe("error words (PV64)", () => {
  const fakeAssets = (response: () => Response) => ({ fetch: async () => response() }) as unknown as Fetcher;
  const pageWords = async (response: () => Response) => {
    const spy = record();
    spy.mockClear();
    await worker.fetch(new Request(`${ORIGIN}/page.js`), { ...env, ASSETS: fakeAssets(response) } as Env);
    return requestPoints(spy).map((p) => p.blobs!.slice(2, 4));
  };

  it("are the code of a refused request, from the protocol's list, in v2 and v3", async () => {
    const spy = record();
    await call("POST", "/v2/games", { ip: freshIp(), body: { v: "2.0", side: "white", timeControl: { kind: "live" } } });
    await call("GET", `/v2/games/${"0".repeat(64)}/events`, { secret: newToken() });
    await post3("/live/ticket", { gameId: "ab".repeat(32) }, { secret: newToken() });
    await post3("/match", { timeControl: { kind: "live" }, seatSecret: newToken() });
    expect(requestPoints(spy).map((p) => p.blobs!.slice(0, 4))).toEqual([
      ["v2", "games_create", "4xx", "unsupported_time_control"],
      ["v2", "events_read", "4xx", "game_not_found"],
      ["v3", "live_ticket", "4xx", "game_not_found"],
      ["v3", "match_open", "4xx", "unsupported_time_control"],
    ]);
  });

  it("are other for a code outside the list, a body that isn't JSON, or one that doesn't parse", async () => {
    const json = (body: string) => () => new Response(body, { status: 400, headers: { "Content-Type": "application/json" } });
    expect(await pageWords(json(JSON.stringify({ error: { code: "made_up", message: "x" } })))).toEqual([["4xx", "other"]]);
    expect(await pageWords(json(JSON.stringify({ error: { code: "<script>" } })))).toEqual([["4xx", "other"]]);
    expect(await pageWords(json("{"))).toEqual([["4xx", "other"]]);
    expect(await pageWords(() => new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain" } }))).toEqual([["4xx", "other"]]);
  });

  it("keep the referee's refusal codes and the Contacts codes, which arrived after them", () => {
    for (const code of ["illegal_move", "wrong_result", "wrong_hash", "contact_already_offered"]) expect(errorWord(code)).toBe(code);
  });

  it("are - for a request that isn't refused", async () => {
    expect(await pageWords(() => new Response("ok", { headers: { "Content-Type": "text/plain" } }))).toEqual([["2xx", "-"]]);
  });

  it("are other for a request that fails inside the Relay", async () => {
    const spy = record();
    vi.spyOn(env.PUBLIC_LOG, "getByName").mockImplementation(() => {
      throw new Error("the Public Log is down");
    });
    await expect(worker.fetch(new Request(`${ORIGIN}/v2/log`), env)).rejects.toThrow();
    expect(requestPoints(spy)).toEqual([{ blobs: ["v2", "log_index", "5xx", "other", "other"], doubles: [1], indexes: ["log_index"] }]);
  });
});

describe("refusal points (PV64)", () => {
  it("count each Game a v2 or v3 sync answers ok:false, by its code and client word only", async () => {
    const game = await start2();
    const missing = "0".repeat(64);
    const stranger = newToken();
    const spy = record();
    for (const [path, v] of [["/v2/sync", "2.0"], ["/v3/sync", "3.0"]] as const) {
      const res = await call("POST", path, {
        headers: { "User-Agent": "Chess/0.7.5 okhttp/5.3.2" },
        body: { v, games: [{ gameId: game.gameId, seatSecret: game.white, since: 0 }, { gameId: missing, seatSecret: stranger, since: 0 }] },
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false]);
    }
    expect(refusalPoints(spy)).toEqual([
      { blobs: ["v2", "sync", "game", "game_not_found", "chess-0.7.5"], doubles: [1], indexes: ["refusal"] },
      { blobs: ["v3", "sync", "game", "game_not_found", "chess-0.7.5"], doubles: [1], indexes: ["refusal"] },
    ]);
    expect(requestPoints(spy).map((p) => p.blobs)).toEqual([
      ["v2", "sync", "2xx", "-", "chess-0.7.5"],
      ["v3", "sync", "2xx", "-", "chess-0.7.5"],
    ]);
    for (const point of points(spy).map((p) => JSON.stringify(p))) {
      for (const id of [game.gameId, missing, game.white, stranger]) expect(point).not.toContain(id);
    }
  });

  const frameRefusal = async (res: Response, spy: Spy) => {
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const refused = new Promise<void>((done) =>
      ws.addEventListener("message", (event) => {
        if (JSON.parse(event.data as string).type === "error") done();
      }),
    );
    ws.accept();
    ws.send("hello");
    await refused;
    ws.close(1000, "done");
    return refusalPoints(spy);
  };

  it("count a v2 live socket's error frame, with the upgrade's major and client word", async () => {
    const game = await start2();
    const spy = record();
    const res = await SELF.fetch(`${ORIGIN}/v2/games/${game.gameId}/live`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${game.white}`, "User-Agent": "okhttp/5.3.2" },
    });
    expect(await frameRefusal(res, spy)).toEqual([{ blobs: ["v2", "live", "frame", "bad_request", "chess-unversioned"], doubles: [1], indexes: ["refusal"] }]);
  });

  it("count a v3 live socket's error frame", async () => {
    const game = await start2();
    const ticket = await post3("/live/ticket", { gameId: game.gameId }, { secret: game.white });
    expect(ticket.status).toBe(200);
    const spy = record();
    const res = await SELF.fetch(`${ORIGIN}/v3/live`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `chessfax.v3, ticket.${ticket.json.ticket}`, "User-Agent": "Chess/0.8.1" },
    });
    expect(await frameRefusal(res, spy)).toEqual([{ blobs: ["v3", "live", "frame", "bad_request", "chess-0.8.1"], doubles: [1], indexes: ["refusal"] }]);
  });
});

describe("client words (PV64)", () => {
  it.each([
    ["Chess/0.7.5", "chess-0.7.5"],
    ["Chess/0.7.5 okhttp/5.3.2", "chess-0.7.5"],
    ["Chess/0.7.5 <script>alert(1)</script>", "chess-0.7.5"],
    ["Chess/12.0.103", "chess-12.0.103"],
    ["Chess/007.0.0", "chess-7.0.0"],
    ["okhttp/5.3.2", "chess-unversioned"],
    ["Chess/1.2.3.4", "other"],
    ["Chess/9999.0.0", "other"],
    ["Chess/0.7.5-evil", "other"],
    ["Chess/0.7.5\nX-Injected: 1", "other"],
    ["Chess/0.7.5\r\nX-Injected: 1", "other"],
    ["chess/0.7.5", "other"],
    ["Chess/0.7", "other"],
    [" Chess/0.7.5", "other"],
    ["Mozilla/5.0 (Chess/0.7.5)", "other"],
    [`Chess/0.7.5 ${"x".repeat(300)}`, "other"],
    ["x".repeat(300), "other"],
    ["", "other"],
    [null, "other"],
  ])("%j is %s", (userAgent, word) => {
    expect(clientWord(userAgent)).toBe(word);
  });

  it("are written with each request from its User-Agent", async () => {
    const spy = record();
    await call("GET", "/health", { headers: { "User-Agent": "Chess/0.8.0 okhttp/5.3.2" } });
    await call("GET", "/health", { headers: { "User-Agent": "okhttp/5.3.2" } });
    await call("GET", "/health", { headers: { "User-Agent": "Mozilla/5.0" } });
    await call("GET", "/v3/log", { headers: { "User-Agent": "Chess/0.8.0" } });
    expect(requestPoints(spy).map((p) => p.blobs![4])).toEqual(["chess-0.8.0", "chess-unversioned", "other", "chess-0.8.0"]);
  });
});

describe("a failed write", () => {
  it("never fails the request", async () => {
    vi.spyOn(env.ANALYTICS!, "writeDataPoint").mockImplementation(() => {
      throw new Error("Analytics Engine is down");
    });
    expect((await call("GET", "/health")).status).toBe(200);
    const created = await create2();
    expect(created.gameId).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("matchmaking points (PV85)", () => {
  const open = (secret: string, days: number) => call("POST", "/v2/match", { ip: freshIp(), body: { v: "2.0", timeControl: tc(days), seatSecret: secret } });
  const set = async (secret: string, column: "created_at" | "expires_at" | "major", value: number) => {
    const hash = await sha256Hex(secret);
    await runInDurableObject(matchmaker(), (_i, state) => state.storage.sql.exec(`UPDATE tickets SET ${column} = ? WHERE seat_hash = ?`, value, hash));
  };
  const ended = (tc: string, outcome: string, wait: string) => ({ blobs: ["ticket_ended", tc, outcome, wait], doubles: [1], indexes: ["ticket_ended"] });

  it("count a waiting and a paired Ticket by Time Control, and end both with how long each waited", async () => {
    await resetMatchmaker();
    const spy = record();
    const a = newToken();
    await open(a, 3);
    await set(a, "created_at", Date.now() - 2 * HOUR);
    await open(newToken(), 3);
    expect(matchPoints(spy)).toEqual([
      { blobs: ["match_waiting", "corr-3d"], doubles: [1], indexes: ["match_waiting"] },
      { blobs: ["match_paired", "corr-3d"], doubles: [1], indexes: ["match_paired"] },
    ]);
    expect(ticketEnds(spy)).toEqual([ended("corr-3d", "paired", "<6h"), ended("corr-3d", "paired", "<1m")]);
  });

  it("end a cancelled Ticket, an expired one and one on a retired major, once each", async () => {
    await resetMatchmaker();
    const [cancelled, expired, retired] = [newToken(), newToken(), newToken()];
    await open(cancelled, 1);
    await open(expired, 7);
    await open(retired, 3);
    await set(cancelled, "created_at", Date.now() - 30 * MINUTE);
    await set(expired, "created_at", Date.now() - 7 * DAY - 1);
    await set(expired, "expires_at", Date.now() - 1);
    await set(retired, "created_at", Date.now() - 12 * HOUR);
    await set(retired, "major", 9);
    const spy = record();
    await call("DELETE", "/v2/match", { secret: cancelled });
    await call("GET", "/v2/match", { secret: expired });
    await call("GET", "/v2/match", { secret: retired });
    const ends = ticketEnds(spy);
    expect(ends).toHaveLength(3);
    expect(ends).toEqual(expect.arrayContaining([ended("corr-7d", "expired", "24h+"), ended("corr-3d", "retired", "<24h"), ended("corr-1d", "cancelled", "<1h")]));
    expect(matchPoints(spy)).toEqual([]);
  });

  it("end a switched Ticket at the Time Control it asked for, and count the pairing at the one it joined", async () => {
    await resetMatchmaker();
    const older = newToken();
    await open(older, 7);
    await set(older, "created_at", Date.now() - 3 * MINUTE);
    const a = newToken();
    await open(a, 1);
    const spy = record();
    await call("POST", "/v2/match/switch", { secret: a, body: { v: "2.1", timeControl: tc(7) } });
    expect(matchPoints(spy).map((p) => p.blobs)).toEqual([
      ["match_paired", "corr-7d"],
      ["match_switched", "corr-7d"],
    ]);
    expect(ticketEnds(spy)).toEqual([ended("corr-7d", "paired", "<10m"), ended("corr-1d", "switched", "<1m")]);
  });

  it("are words from closed sets: six wait buckets and the protocol's Time Controls", () => {
    const waits = [0, MINUTE - 1, MINUTE, 10 * MINUTE - 1, 10 * MINUTE, HOUR, 6 * HOUR, DAY - 1, DAY, 7 * DAY];
    expect(waits.map(waitBucket)).toEqual(["<1m", "<1m", "<10m", "<10m", "<1h", "<6h", "<24h", "<24h", "24h+", "24h+"]);
    expect([1, 3, 7, 2].map((days) => timeControlWord({ kind: "correspondence", days }))).toEqual(["corr-1d", "corr-3d", "corr-7d", "other"]);
  });
});

describe("the daily Matchmaker summary", () => {
  it("writes the day's Tickets, sources and top share, then deletes the counts", async () => {
    await resetMatchmaker();
    const today = utcDay(Date.now());
    const busy = freshIp();
    const other = freshIp();
    for (const [ip, days] of [[busy, 1], [busy, 3], [busy, 7], [other, 7]] as const) {
      await call("POST", "/v2/match", { ip, body: { v: "2.0", timeControl: tc(days), seatSecret: newToken() } });
    }
    const counted = await runInDurableObject(matchmaker(), (_i, state) => ({
      salts: state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'salts'").toArray().length,
      sources: state.storage.sql.exec<{ day: string; source: string }>("SELECT day, source FROM source_counts").toArray(),
    }));
    expect(counted.salts).toBe(0);
    expect(counted.sources).toHaveLength(2);
    for (const { day, source } of counted.sources) {
      expect(day).toBe(today);
      expect(source).toMatch(/^[0-9a-f]{64}$/);
      expect([clientKey(busy), clientKey(other)]).not.toContain(source);
    }

    const spy = record();
    await worker.scheduled(createScheduledController({ cron: "5 0 * * *", scheduledTime: Date.parse(`${today}T00:05:00Z`) + DAY }), env);
    expect(spy.mock.calls.map(([p]) => p!).filter((p) => p.blobs![0] === "matchmaker_daily")).toEqual([
      { blobs: ["matchmaker_daily", today], doubles: [4, 2, 0.75], indexes: ["matchmaker_daily"] },
    ]);
    const after = await runInDurableObject(matchmaker(), (_i, state) => state.storage.sql.exec("SELECT 1 FROM source_counts").toArray().length);
    expect(after).toBe(0);
    // A day with no Tickets writes zeros.
    spy.mockClear();
    expect(await matchmaker().summarize(today)).toEqual({ tickets: 0, sources: 0, topShare: 0 });
  });

  it("counts under today, beside an earlier day's counts", async () => {
    await resetMatchmaker();
    const today = utcDay(Date.now());
    await runInDurableObject(matchmaker(), (_i, state) => {
      state.storage.sql.exec("INSERT INTO source_counts (day, source, tickets) VALUES ('2000-01-01', ?, 3)", "a".repeat(64));
    });
    await call("POST", "/v2/match", { ip: freshIp(), body: { v: "2.0", timeControl: tc(3), seatSecret: newToken() } });
    const counts = await runInDurableObject(matchmaker(), (_i, s) =>
      s.storage.sql.exec<{ day: string; tickets: number }>("SELECT day, tickets FROM source_counts ORDER BY day").toArray(),
    );
    expect(counts).toEqual([
      { day: "2000-01-01", tickets: 3 },
      { day: today, tickets: 1 },
    ]);
  });

  it("records the sealed days when the summary fails, and writes the summary when sealing fails", async () => {
    const spy = record();
    await runInDurableObject(env.PUBLIC_LOG.getByName("log-2"), (_i, state) => {
      for (const table of ["entries", "days", "nodes", "log_meta"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("INSERT INTO log_meta (key, value) VALUES ('first', '2026-12-05')");
    });
    const daily = (at: string) => worker.scheduled(createScheduledController({ cron: "5 0 * * *", scheduledTime: utc(at) }), env);
    const summarize = vi.spyOn(Matchmaker.prototype, "summarize").mockImplementation(() => {
      throw new Error("the Matchmaker is down");
    });
    await expect(daily("2026-12-07T00:05:00Z")).rejects.toThrow();
    expect(spy.mock.calls.filter(([p]) => p!.blobs![0] === "log_day_sealed")).toHaveLength(2);
    summarize.mockRestore();
    vi.spyOn(PublicLog.prototype, "seal").mockRejectedValue(new Error("the Public Log is down"));
    spy.mockClear();
    await expect(daily("2026-12-08T00:05:00Z")).rejects.toThrow();
    expect(spy.mock.calls.map(([p]) => p!.blobs![0])).toContain("matchmaker_daily");
  });

  it("is written beside one log_day_sealed event per day sealed", async () => {
    const spy = record();
    await runInDurableObject(env.PUBLIC_LOG.getByName("log-2"), (_i, state) => {
      for (const table of ["entries", "days", "nodes", "log_meta"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("INSERT INTO log_meta (key, value) VALUES ('first', '2026-12-05')");
    });
    await worker.scheduled(createScheduledController({ cron: "5 0 * * *", scheduledTime: utc("2026-12-08T00:05:00Z") }), env);
    expect(spy.mock.calls.filter(([p]) => p!.blobs![0] === "log_day_sealed")).toHaveLength(3);
  });
});
