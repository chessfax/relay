// Protocol v3.4 end to end through the Worker's routes, on the real clock: rated Games played to their
// close, the conduct count, the hang-up between the Matchmaker and the record, two tries at once, a
// Ticket that expires or is cancelled, a 3.2 client, the keys, and the rate limit.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { START, update } from "../../protocol/rating/glicko2.js";
import { decode } from "../../protocol/rating/note.js";
import ratingText from "../../protocol/vectors/rating-v3.4.json?raw";
import { notesOf } from "../../src/notes/store";
import { newToken, sha256Hex } from "../../src/secrets";
import { call, freshV6, oneWindow } from "../helpers";
import { DAY, HOUR, age, matchmaker, resetMatchmaker, setBeats, steadyBeats, tc } from "../v2/helpers";
import { append3, post3, read3 } from "./helpers";

const vectors = JSON.parse(ratingText);
const FRESH = { rating: 150000, deviation: 35000, games: 0, conduct: 0, open: 1 };

const open = (seatSecret: string, note?: string, v = "3.4", days = 3) => post3("/match", { v, timeControl: tc(days), seatSecret, ...(note ? { note } : {}) });
const settle = (note: string) => post3("/note/settle", { v: "3.4", note });
const renew = (note: string) => post3("/note/renew", { v: "3.4", note });
const fields = (text: string) => {
  const d = decode(text);
  if ("error" in d) throw new Error(d.error);
  return d.note;
};
const today = () => new Date().toISOString().slice(0, 10);

interface Player {
  secret: string;
  note: string;
  token: string;
  side: "white" | "black";
}

/** Two phones with fresh notes, paired by Find an opponent: the Game, and each player by side. */
async function pairedWithNotes() {
  const a = newToken();
  const b = newToken();
  const first = await open(a, "new");
  expect(first.json).toMatchObject({ status: "waiting", token: expect.any(String), note: expect.any(String) });
  const second = await open(b, "new");
  expect(second.json).toMatchObject({ status: "matched", rating: { white: FRESH, black: FRESH } });
  const read = await call("GET", "/v3/match", { ip: freshV6(), secret: a });
  expect(read.json.rating).toEqual({ white: FRESH, black: FRESH });
  const players = [
    { secret: a, note: first.json.note, token: first.json.token, side: read.json.side },
    { secret: b, note: second.json.note, token: second.json.token, side: second.json.side },
  ] as Player[];
  const by = Object.fromEntries(players.map((p) => [p.side, p])) as Record<"white" | "black", Player>;
  return { gameId: second.json.gameId as string, pin: second.json.v as string, ...by };
}

/** Closes [gameId] by time against the side to move: its clocks go [days] + an hour into the past, the Heartbeat steady. */
async function runOut(gameId: string, days: number, reader: string): Promise<any> {
  await age(gameId, days * DAY + HOUR);
  await setBeats(steadyBeats(Date.now() - (days + 2) * DAY, Date.now()));
  return read3(gameId, reader);
}

beforeEach(resetMatchmaker);

describe("a rated Game", () => {
  it("shows both ratings, writes each Seat's result when it closes, and each settle takes its result in", async () => {
    const g = await pairedWithNotes();
    const synced = await read3(g.gameId, g.white.secret);
    expect(synced.game.rating).toEqual({ white: FRESH, black: FRESH });
    expect((await append3(g.gameId, g.white.secret, g.pin, { seq: 1, ply: 1, kind: "move", uci: "f2f3" })).status).toBe(201);
    expect((await append3(g.gameId, g.black.secret, g.pin, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
    expect((await append3(g.gameId, g.white.secret, g.pin, { seq: 3, ply: 3, kind: "move", uci: "g2g4" })).status).toBe(201);
    const mate = await append3(g.gameId, g.black.secret, g.pin, { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true, result: "0-1" });
    expect(mate.status).toBe(201);

    const black = await settle(g.black.note);
    expect(black.json.settled).toEqual([{ token: g.black.token, outcome: "rated", score: 2, conduct: 0 }]);
    const won = update(START, START, 2);
    expect(fields(black.json.note)).toMatchObject({ ...won, games: 1, conduct: 0, open: [], kid: 2, day: today() });
    const white = await settle(g.white.note);
    expect(white.json.settled).toEqual([{ token: g.white.token, outcome: "rated", score: 0, conduct: 0 }]);
    expect(fields(white.json.note)).toMatchObject({ ...update(START, START, 0), games: 1, conduct: 0 });

    // A retry of the settle gets the same answer; the note it answered is the phone's from then on.
    expect((await settle(g.black.note)).json).toEqual(black.json);
    expect((await renew(g.black.note)).json.error.code).toBe("note_spent");
    expect((await settle(black.json.note)).json.error.code).toBe("game_not_over");
  });

  it("gives a conduct point to a Seat that never read the Opponent's latest Move and ran out of time", async () => {
    const g = await pairedWithNotes();
    await append3(g.gameId, g.white.secret, g.pin, { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    expect((await runOut(g.gameId, 3, g.white.secret)).game).toMatchObject({ status: "closed", ended: { reason: "time", side: "black" } });
    expect((await settle(g.black.note)).json.settled).toEqual([{ token: g.black.token, outcome: "rated", score: 0, conduct: 1 }]);
    expect((await settle(g.white.note)).json.settled).toEqual([{ token: g.white.token, outcome: "rated", score: 2, conduct: 0 }]);
  });

  it("gives a conduct point to a Seat refused by the referee after the Opponent's Move that then ran out of time", async () => {
    const g = await pairedWithNotes();
    await append3(g.gameId, g.white.secret, g.pin, { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    expect((await read3(g.gameId, g.black.secret)).game.entries).toHaveLength(1);
    expect((await append3(g.gameId, g.black.secret, g.pin, { seq: 2, ply: 2, kind: "move", uci: "e7e4" })).status).toBe(422);
    await runOut(g.gameId, 3, g.white.secret);
    const settled = (await settle(g.black.note)).json;
    expect(settled.settled).toEqual([{ token: g.black.token, outcome: "rated", score: 0, conduct: 1 }]);
    expect(fields(settled.note).conduct).toBe(1);
  });

  it("gives no conduct point to a Seat that read the Move and let its time run out", async () => {
    const g = await pairedWithNotes();
    await append3(g.gameId, g.white.secret, g.pin, { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    await read3(g.gameId, g.black.secret);
    await runOut(g.gameId, 3, g.white.secret);
    expect((await settle(g.black.note)).json.settled).toEqual([{ token: g.black.token, outcome: "rated", score: 0, conduct: 0 }]);
  });

  it("is unrated without a Move, and its results are written once", async () => {
    const g = await pairedWithNotes();
    expect((await append3(g.gameId, g.white.secret, g.pin, { seq: 1, ply: 0, kind: "resign" })).status).toBe(201);
    // The alarm finds nothing more to write, and a write for a token never replaces its result.
    await runDurableObjectAlarm(env.GAME.get(env.GAME.idFromString(g.gameId)));
    await notesOf(env).writeResult(g.white.token, { outcome: "rated", score: 2, conduct: 0, opponent: { rating: 150000, deviation: 35000 } });
    expect((await settle(g.white.note)).json.settled).toEqual([{ token: g.white.token, outcome: "unrated" }]);
    // Settled: emptied and kept, so a later write does not bring it back.
    await notesOf(env).writeResult(g.white.token, { outcome: "rated", score: 2, conduct: 0, opponent: { rating: 150000, deviation: 35000 } });
    const rows = await runInDurableObject(notesOf(env), (_i, state) => state.storage.sql.exec("SELECT sealed FROM results").toArray());
    expect(rows.filter((r) => r.sealed === null).length).toBeGreaterThanOrEqual(1);
    expect((await settle(g.white.note)).json.settled).toEqual([{ token: g.white.token, outcome: "unrated" }]);
  });
});

describe("old clients and note-less Tickets", () => {
  it("leaves a 3.2 client's answers unchanged, and a 3.4 phone paired with it settles an unrated Game", async () => {
    const old = newToken();
    const rated = newToken();
    const waiting = await open(old, undefined, "3.2");
    expect(waiting.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    const matched = await open(rated, "new");
    expect(matched.json).toMatchObject({ status: "matched", note: expect.any(String), token: expect.any(String) });
    expect(matched.json.rating).toBeUndefined();
    const oldRead = await call("GET", "/v3/match", { ip: freshV6(), secret: old });
    expect(Object.keys(oldRead.json).sort()).toEqual(["gameId", "serverTime", "side", "startedAt", "status", "timeControl", "v"]);
    const white = oldRead.json.side === "white" ? old : rated;
    const game = await read3(matched.json.gameId, old);
    expect(game.game.rating).toBeUndefined();
    await append3(matched.json.gameId, white, matched.json.v, { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    await append3(matched.json.gameId, old, matched.json.v, { seq: 2, ply: 1, kind: "resign" });
    expect((await settle(matched.json.note)).json.settled).toEqual([{ token: matched.json.token, outcome: "unrated" }]);
  });

  it("answers a note sent for an existing Ticket it did not open with the Ticket's state, and leaves the note unused", async () => {
    const secret = newToken();
    await open(secret, undefined, "3.2", 7);
    const ignored = await open(secret, "new", "3.4", 7);
    expect(ignored.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
  });
});

describe("Using a note once", () => {
  it("finishes a hold after a hang-up between the Matchmaker and the record: same token, a note of the hold's day", async () => {
    const secret = newToken();
    const seatHash = await sha256Hex(secret);
    const body = { v: "3.4", timeControl: { kind: "correspondence" as const, days: 7 }, community: "commons" as const };
    const held = await notesOf(env).hold("new", seatHash, body, Date.now() - 3 * DAY);
    if (held.kind !== "held") throw new Error("not held");
    expect(((await matchmaker().enterNoted(body.v, seatHash, body.timeControl, "test", held.hold)) as unknown as { opened: boolean }).opened).toBe(true);
    const retry = await open(secret, "new", "3.4", 7);
    expect(retry.json).toMatchObject({ status: "waiting", token: held.hold.token });
    expect(fields(retry.json.note)).toMatchObject({ day: new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10), open: [expect.any(Uint8Array)] });
    expect((await open(secret, "new", "3.4", 7)).json).toEqual(retry.json);
    const tickets = await runInDurableObject(matchmaker(), (_i, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM tickets").one().n);
    expect(tickets).toBe(1);
  });

  it("gives two tries at once the same answer and opens one Ticket", async () => {
    const secret = newToken();
    const [a, b] = await Promise.all([open(secret, "new", "3.4", 7), open(secret, "new", "3.4", 7)]);
    expect(a.status).toBe(200);
    expect(b.json).toEqual(a.json);
    const next = newToken();
    const [c, d] = await Promise.all([open(next, a.json.note, "3.4", 1), open(next, a.json.note, "3.4", 1)]);
    expect(c.json).toMatchObject({ status: "waiting", token: expect.any(String) });
    expect(d.json).toEqual(c.json);
    expect(fields(c.json.note).open).toHaveLength(2);
  });

  it("refuses a malformed note, and \"new\" anywhere but a Ticket, with bad_request", async () => {
    expect((await open(newToken(), "not a note")).json.error.code).toBe("bad_request");
    expect((await settle("new")).json.error.code).toBe("bad_request");
    expect((await post3("/note/renew", { v: "3.4" })).json.error.code).toBe("bad_request");
  });
});

describe("a Ticket that ends unpaired", () => {
  it("writes an unrated result when it expires, from the Matchmaker's alarm", async () => {
    const secret = newToken();
    const opened = await open(secret, "new", "3.4", 7);
    const seatHash = await sha256Hex(secret);
    await runInDurableObject(matchmaker(), (_i, state) => {
      state.storage.sql.exec("UPDATE tickets SET expires_at = ? WHERE seat_hash = ?", Date.now() - 1, seatHash);
    });
    expect(await runDurableObjectAlarm(matchmaker())).toBe(true);
    expect((await settle(opened.json.note)).json.settled).toEqual([{ token: opened.json.token, outcome: "unrated" }]);
  });

  it("writes an unrated result when it is cancelled", async () => {
    const secret = newToken();
    const opened = await open(secret, "new", "3.4", 7);
    expect((await post3("/match/cancel", { v: "3.4" }, { secret })).json).toEqual({ cancelled: true });
    expect((await settle(opened.json.note)).json.settled).toEqual([{ token: opened.json.token, outcome: "unrated" }]);
  });
});

describe("GET /v3/note/keys", () => {
  it("lists every accepted key, the signing key first, cacheable for an hour", async () => {
    const res = await call("GET", "/v3/note/keys");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const [k1, k2] = vectors.keys;
    expect(res.json).toEqual({
      keys: [
        { kid: 2, publicKey: k2.publicKey, signs: true, acceptedUntil: null },
        { kid: 1, publicKey: k1.publicKey, signs: false, acceptedUntil: "2099-12-31" },
      ],
    });
    expect((await call("GET", "/v3/note/keys?x")).status).toBe(400);
  });
});

describe("the note rate limit", () => {
  it("refuses the 11th settle or renewal in a minute from one address, before the body is read", async () => {
    await oneWindow();
    const ip = freshV6();
    for (let i = 0; i < 10; i++) {
      const path = i % 2 ? "/note/settle" : "/note/renew";
      expect((await post3(path, { v: "3.4", note: "x" }, { ip })).status).toBe(400);
    }
    const refused = await post3("/note/renew", { v: "3.4", note: "x" }, { ip });
    expect([refused.status, refused.json.error.code, refused.headers.get("Retry-After")]).toEqual([429, "rate_limited", "60"]);
  });
});
