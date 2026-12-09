// Protocol v3.4's three steps of opening a Ticket with a note, interleaved by hand: the Matchmaker's
// answer for a token is final, the store lets a note go only for the token the Matchmaker refused, a
// hold replays on its own community, the Matchmaker's clear columns, and every noted Ticket that ends
// without a Game gets its result without waiting for a request.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { b64u } from "../../protocol/rating/note.js";
import { keyringFrom, seal } from "../../src/notes/keys";
import { matchWithNote } from "../../src/notes/match";
import { SEAL_TICKET, notesOf, type Hold, type MatchBody } from "../../src/notes/store";
import { newToken, sha256Hex } from "../../src/secrets";
import { DAY, matchmaker, resetMatchmaker, tc } from "../v2/helpers";
import { post3 } from "./helpers";

type Step = { opened: boolean; reply: { status: number; body: any } };

const open = (seatSecret: string, note?: string, days = 7) => post3("/match", { v: "3.4", timeControl: tc(days), seatSecret, ...(note ? { note } : {}) });
const settle = (note: string) => post3("/note/settle", { v: "3.4", note });
const cancel = (secret: string) => post3("/match/cancel", { v: "3.4" }, { secret });
const body = (days = 7): MatchBody => ({ v: "3.4", timeControl: { kind: "correspondence", days }, community: "commons" });
const dayOf = (now: number) => Math.floor(now / DAY);

async function hold(note: string, seatHash: string, b = body(), now = Date.now()): Promise<Hold> {
  const held = await notesOf(env).hold(note, seatHash, b, now);
  if (held.kind !== "held") throw new Error(`not held: ${JSON.stringify(held)}`);
  return held.hold;
}

const step = async (seatHash: string, h: Hold, mm = matchmaker()): Promise<Step> =>
  (await mm.enterNoted(h.body.v, seatHash, h.body.timeControl, "test", h)) as unknown as Step;

const sql = <T>(query: string, ...args: unknown[]) =>
  runInDurableObject(matchmaker(), (_i, state) => state.storage.sql.exec(query, ...args).toArray() as T[]);

/** A first note taken [daysAgo] days ago, holding one waiting Ticket: the next note and that Ticket's token. */
async function aNote(daysAgo = 0): Promise<{ note: string; token: string }> {
  const seatHash = await sha256Hex(newToken());
  const h = await hold("new", seatHash, body(1), Date.now() - daysAgo * DAY);
  expect((await step(seatHash, h)).opened).toBe(true);
  const done = await notesOf(env).finish("new", seatHash, { status: "waiting" });
  return JSON.parse(done.text) as { note: string; token: string };
}

beforeEach(resetMatchmaker);

describe("the Matchmaker's answer for a token is final", () => {
  it("refuses a retry's step after it refused the token, also once the Ticket that refused it is gone", async () => {
    const secret = newToken();
    const seatHash = await sha256Hex(secret);
    await open(secret);
    const { note } = await aNote();
    const first = await hold(note, seatHash);
    expect((await step(seatHash, first)).opened).toBe(false);
    expect((await cancel(secret)).json).toEqual({ cancelled: true });
    // The retry found the hold before the first try let it go: the same token, refused again.
    const retry = await hold(note, seatHash);
    expect(retry.token).toBe(first.token);
    const again = await step(seatHash, retry);
    expect(again.opened).toBe(false);
    expect(again.reply.status).toBe(429);
    await notesOf(env).release(note, seatHash, first.token);
    await notesOf(env).release(note, seatHash, retry.token);
    expect(await sql("SELECT 1 FROM tickets WHERE seat_hash = ?", seatHash)).toHaveLength(0);
    // The note was never used: it opens the Ticket now, with a new token.
    const opened = await open(secret, note);
    expect(opened.json).toMatchObject({ status: "waiting", token: expect.any(String), note: expect.any(String) });
    expect(opened.json.token).not.toBe(first.token);
  });

  it("opens for a retry's step that came first, and answers the slower try's step as opened", async () => {
    const seatHash = await sha256Hex(newToken());
    const { note } = await aNote();
    const first = await hold(note, seatHash);
    const retry = await hold(note, seatHash);
    expect((await step(seatHash, retry)).opened).toBe(true);
    expect((await step(seatHash, first)).opened).toBe(true);
    const a = await notesOf(env).finish(note, seatHash, { status: "waiting" });
    const b = await notesOf(env).finish(note, seatHash, { status: "waiting" });
    expect(a.status).toBe(200);
    expect(b).toEqual(a);
    expect(JSON.parse(a.text).token).toBe(first.token);
  });

  it("lets a note go only for the refused token: a stale try never drops the next try's hold", async () => {
    const secret = newToken();
    const seatHash = await sha256Hex(secret);
    await open(secret);
    const { note } = await aNote();
    const stale = await hold(note, seatHash);
    expect((await step(seatHash, stale)).opened).toBe(false);
    await cancel(secret);
    await notesOf(env).release(note, seatHash, stale.token);
    const next = await hold(note, seatHash, body(), Date.now() + 1);
    expect(next.token).not.toBe(stale.token);
    // The stale try's step comes late: refused, and its release leaves the next hold alone.
    expect((await step(seatHash, stale)).opened).toBe(false);
    await notesOf(env).release(note, seatHash, stale.token);
    expect((await step(seatHash, next)).opened).toBe(true);
    const done = await notesOf(env).finish(note, seatHash, { status: "waiting" });
    expect([done.status, JSON.parse(done.text).token]).toEqual([200, next.token]);
  });

  it("never answers two honest tries at once with note_spent when an existing Ticket refuses them", async () => {
    const secret = newToken();
    await open(secret);
    const { note } = await aNote();
    const answers = await Promise.all([open(secret, note), open(secret, note)]);
    for (const a of answers) expect(a.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    await cancel(secret);
    expect((await open(secret, note)).json).toMatchObject({ status: "waiting", token: expect.any(String) });
  });
});

describe("what the Matchmaker keeps in the clear", () => {
  it("keys a Ticket apart from the opened token, and keeps each token to its hold's day + 181, not the note's", async () => {
    const old = await aNote(10);
    const seatHash = await sha256Hex(newToken());
    const h = await hold(old.note, seatHash);
    expect((await step(seatHash, h)).opened).toBe(true);
    const [ticket] = await sql<{ note_key: string }>("SELECT note_key FROM tickets WHERE seat_hash = ?", seatHash);
    expect(ticket!.note_key).toBe(h.ticketKey);
    expect(h.ticketKey).not.toBe(h.openedKey);
    expect(await sql("SELECT 1 FROM opened_tokens WHERE key = ?", h.ticketKey)).toHaveLength(0);
    const [kept] = await sql<{ until_day: number }>("SELECT until_day FROM opened_tokens WHERE key = ?", h.openedKey);
    expect(kept!.until_day).toBe(dayOf(Date.now()) + 181);
  });

  it("keeps a refused token to its hold's day + 181", async () => {
    const secret = newToken();
    const seatHash = await sha256Hex(secret);
    await open(secret);
    const { note } = await aNote(10);
    const h = await hold(note, seatHash);
    await step(seatHash, h);
    const rows = await sql<{ until_day: number }>("SELECT until_day FROM refused_tokens WHERE key = ?", h.openedKey);
    expect(rows).toEqual([{ until_day: dayOf(Date.now()) + 181 }]);
  });
});

describe("a hold's community", () => {
  it("replays a held request on the Matchmaker of the community it was held for", async () => {
    const seatHash = await sha256Hex(newToken());
    const elsewhere = env.MATCHMAKER.getByName("note-races-elsewhere");
    const { note } = await aNote();
    await hold(note, seatHash, { ...body(), community: "elsewhere" as never });
    const mmOf = (c: string) => (c === "commons" ? matchmaker() : elsewhere);
    const res = await matchWithNote(notesOf(env), mmOf as never, { ...body(), seatHash, note }, "test");
    expect(res.status).toBe(200);
    expect(await sql("SELECT 1 FROM tickets WHERE seat_hash = ?", seatHash)).toHaveLength(0);
    const there = await runInDurableObject(elsewhere, (_i, state) => state.storage.sql.exec("SELECT 1 FROM tickets WHERE seat_hash = ?", seatHash).toArray());
    expect(there).toHaveLength(1);
  });
});

describe("a noted Ticket that ends without a Game", () => {
  it("writes unrated results for a matched pair whose Game was never created when the Tickets are dropped", async () => {
    const a = await open(newToken(), "new", 3);
    const b = await open(newToken(), "new", 3);
    expect(b.json, JSON.stringify([a.json, b.json])).toMatchObject({ status: "matched" });
    await sql("UPDATE tickets SET game_ready = 0, expires_at = ? WHERE game_id = ?", Date.now() - 1, b.json.gameId);
    expect((await open(newToken(), undefined, 7)).json.status).toBe("waiting");
    // The alarm, set at once, writes both results with no other request to the Matchmaker.
    for (const p of [a.json, b.json]) {
      await vi.waitFor(async () => expect((await settle(p.note)).json.settled).toEqual([{ token: p.token, outcome: "unrated" }]));
    }
  });

  it("sets the alarm at once when a request without a note drops a noted Ticket heard on a retired major", async () => {
    const secret = newToken();
    const opened = await open(secret, "new", 3);
    await sql("UPDATE tickets SET major = 99 WHERE seat_hash = ?", await sha256Hex(secret));
    expect((await open(newToken(), undefined, 7)).json.status).toBe("waiting");
    await vi.waitFor(async () => expect((await settle(opened.json.note)).json.settled).toEqual([{ token: opened.json.token, outcome: "unrated" }]));
  });

  it("sets the alarm at once for a Ticket that ended while it wrote the results it had read", async () => {
    const late = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const sealed = await seal(env, SEAL_TICKET, { token: late, shown: { rating: 0, deviation: 0, games: 0, conduct: 0, open: 1 } });
    const first = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const firstSealed = await seal(env, SEAL_TICKET, { token: first, shown: { rating: 0, deviation: 0, games: 0, conduct: 0, open: 1 } });
    const alarm = await runInDurableObject(matchmaker(), async (instance, state) => {
      state.storage.sql.exec("DELETE FROM unpaired");
      state.storage.sql.exec("INSERT INTO unpaired (key, sealed) VALUES ('first', ?)", firstSealed);
      const real = (instance as any).env as Env;
      const notes = real.NOTES.getByName("notes");
      (instance as any).env = Object.assign(Object.create(real), {
        NOTES: {
          getByName: () => ({
            writeResult: async (token: string, result: never) => {
              // Another request ends a noted Ticket while this write is under way.
              state.storage.sql.exec("INSERT OR IGNORE INTO unpaired (key, sealed) VALUES ('late', ?)", sealed);
              return notes.writeResult(token, result);
            },
          }),
        },
      });
      try {
        await (instance as any).settleNotes();
      } finally {
        (instance as any).env = real;
      }
      return state.storage.getAlarm();
    });
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now());
  });
});

describe("the note keyring", () => {
  it("refuses a signing kid with an acceptedUntil, saying to add a new signing kid first", async () => {
    const seed = () => crypto.getRandomValues(new Uint8Array(32));
    const specs = [
      { kid: 1, seed: seed(), acceptedUntil: null },
      { kid: 2, seed: seed(), acceptedUntil: "2027-01-01" },
    ];
    await expect(keyringFrom(specs, 2)).rejects.toThrow(/add a new signing kid/);
  });
});
