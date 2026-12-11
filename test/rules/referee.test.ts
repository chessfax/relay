// The referee through the append path (protocol.md "v3.1"): every case of referee-v3.1.json played
// against the Worker, and the Games the referee judges only after a rebuild, or not at all.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import gamesText from "../../protocol/vectors/games.json?raw";
import refereeText from "../../protocol/vectors/referee-v3.1.json?raw";
import { newToken } from "../../src/secrets";
import { call, freshIp, freshV6, stub, type Res } from "../helpers";
import { DAY, MINUTE, age, setBeats, steadyBeats } from "../v2/helpers";

// The longest vectors play 319 entries through the Worker, one request each.
const LONG = 180_000;

type Side = "white" | "black";
interface WireEntry {
  side: Side;
  seq: number;
  ply: number;
  kind: string;
  [field: string]: unknown;
}
interface Case {
  name: string;
  pin: "1.0" | "2.0" | "3.0";
  entries: WireEntry[];
  closedByTime?: boolean;
  append: WireEntry;
  expect: { status: number; error?: Record<string, unknown> };
}
interface Game {
  gameId: string;
  pin: string;
  secrets: Record<Side, string>;
}

const cases = (JSON.parse(refereeText) as { cases: Case[] }).cases;
const games = (JSON.parse(gamesText) as { cases: { name: string; start?: string; events?: unknown[]; moves: string[]; digests: string[] }[] }).cases;

/** A started Game of [pin], White the creator, played through /v3/ as a 3.x client plays it. */
async function startGame(pin: Case["pin"]): Promise<Game> {
  const black = newToken();
  if (pin === "1.0") {
    const created = await call("POST", "/v1/games", { ip: freshV6(), body: { v: "1.0", side: "white", daysPerMove: 3, invite: "code" } });
    const redeemed = await call("POST", `/v1/invites/${created.json.inviteCode}/redeem`, { ip: freshIp(), body: { v: "1.0", seatSecret: black } });
    expect(redeemed.status).toBe(200);
    return { gameId: created.json.gameId, pin, secrets: { white: created.json.seatSecret, black } };
  }
  const created = await call("POST", "/v3/games", {
    ip: freshV6(),
    body: { v: "3.0", side: "white", timeControl: { kind: "correspondence", days: 3 }, invite: "code", gameV: pin },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const redeemed = await call("POST", "/v3/invites/redeem", { ip: freshIp(), body: { v: "3.0", inviteCode: created.json.inviteCode, seatSecret: black } });
  expect(redeemed.status).toBe(200);
  return { gameId: created.json.gameId, pin, secrets: { white: created.json.seatSecret, black } };
}

function send(game: Game, { side, ...entry }: WireEntry): Promise<Res> {
  return call("POST", "/v3/events", { secret: game.secrets[side], body: { ...entry, v: game.pin, gameId: game.gameId } });
}

async function play(game: Game, entries: WireEntry[]): Promise<void> {
  for (const entry of entries) {
    const res = await send(game, entry);
    if (res.status !== 201) throw new Error(`entry ${entry.seq} (${entry.kind} ${String(entry.uci ?? "")}): ${res.status} ${JSON.stringify(res.json)}`);
  }
}

const latestSeq = async (game: Game): Promise<number> => {
  const res = await call("POST", "/v3/sync", { body: { v: "3.0", games: [{ gameId: game.gameId, seatSecret: game.secrets.white, since: 0 }] } });
  return res.json.results[0].game.latestSeq;
};

const sql = <T>(gameId: string, run: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(stub(gameId), (_instance, state) => run(state.storage.sql));

const rulesRow = (gameId: string) =>
  sql(gameId, (s) => s.exec<{ seq: number; state: string | null }>("SELECT seq, state FROM rules WHERE id = 1").toArray()[0] ?? null);

const moveEntries = (moves: string[], digests: string[]): WireEntry[] =>
  moves.map((uci, i) => ({ side: i % 2 === 0 ? "white" : "black", seq: i + 1, ply: i + 1, kind: "move", uci, hash: digests[i] }));

beforeEach(async () => {
  await setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now()));
});

describe("referee-v3.1.json through the append path", () => {
  for (const c of cases) {
    it(`${c.name}: ${c.expect.status} ${String(c.expect.error?.code ?? "")}`, async () => {
      const game = await startGame(c.pin);
      await play(game, c.entries);
      if (c.closedByTime && c.append.kind === "timeResult") {
        // A judged Game takes the time rule's Result at the close, and a timeResult then gets
        // game_closed (PV86). The referee still judges one that reaches it: a Game whose rules module
        // failed at the close (PV67 rule 5), as here, where the close finds no module for its kind.
        await sql(game.gameId, (s) => s.exec("UPDATE rules SET kind = 'none'"));
        await age(game.gameId, 3 * DAY + MINUTE);
        await latestSeq(game);
        await sql(game.gameId, (s) => s.exec("UPDATE rules SET kind = 'chess'"));
      } else if (c.closedByTime) await age(game.gameId, 3 * DAY + MINUTE);
      const res = await send(game, c.append);
      expect(res.status, JSON.stringify(res.json)).toBe(c.expect.status);
      if (c.expect.error) {
        const { code, ...extra } = c.expect.error;
        expect(res.json.error).toMatchObject({ code, ...extra });
        expect(Object.keys(res.json.error).sort()).toEqual(["code", "message", ...Object.keys(extra)].sort());
        expect(await latestSeq(game), "a refused entry is not stored").toBe(c.entries.length);
        expect((await rulesRow(game.gameId))?.seq, "the rules state stays at the stored log").toBe(c.entries.length);
      } else {
        expect((await rulesRow(game.gameId))?.seq).toBe(c.append.seq);
      }
    }, LONG);
  }
});

describe("the referee and a refused entry", () => {
  it("lets the same Seat append a legal Move at the seq it was refused at, and the retry of the refusal gets the same answer", async () => {
    const game = await startGame("3.0");
    const [e4, e5] = moveEntries(["e2e4", "e7e5"], games.find((g) => g.moves[0] === "e2e4" && g.moves[1] === "e7e5" && !g.start)!.digests);
    await play(game, [e4!]);
    const illegal = { ...e5!, uci: "e7e4" };
    for (let i = 0; i < 2; i++) expect((await send(game, illegal)).json.error.code).toBe("illegal_move");
    expect((await send(game, e5!)).status).toBe(201);
  });

  it("counts each refusal by its code, and nothing that names the Game", async () => {
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    const game = await startGame("3.0");
    await send(game, { side: "white", seq: 1, ply: 1, kind: "move", uci: "e2e5", hash: "0".repeat(64) });
    const blobs = spy.mock.calls.map(([p]) => p!.blobs!);
    expect(blobs.filter((b) => b.length === 1)).toContainEqual(["referee_refused:illegal_move"]);
    expect(blobs.filter((b) => b.length === 5).map((b) => b.slice(2, 4)), "its request's error word (PV64)").toContainEqual(["4xx", "illegal_move"]);
    expect(JSON.stringify(blobs)).not.toContain(game.gameId);
    spy.mockRestore();
  });
});

describe("Games the referee did not see from the start", () => {
  const long = games.find((g) => !g.start && !g.events && g.moves.length > 160)!;

  it("rebuilds the state of a Game with no rules table (one created before the referee) and judges it", async () => {
    const game = await startGame("2.0");
    await play(game, moveEntries(long.moves.slice(0, 10), long.digests));
    await sql(game.gameId, (s) => s.exec("DROP TABLE rules"));
    const res = await send(game, { side: "white", seq: 11, ply: 11, kind: "move", uci: "a1a8", hash: "0".repeat(64) });
    expect(res.json.error.code).toBe("illegal_move");
    expect(await rulesRow(game.gameId), "the refusal keeps the state it rebuilt").toMatchObject({ seq: 10 });
    await play(game, moveEntries(long.moves.slice(0, 11), long.digests).slice(10));
    expect((await rulesRow(game.gameId))?.seq).toBe(11);
  });

  it("rebuilds a stale state (left by a rollback to a Relay without the referee) instead of judging against it", async () => {
    const game = await startGame("3.0");
    await play(game, moveEntries(long.moves.slice(0, 4), long.digests));
    const stale = await sql(game.gameId, (s) => s.exec<{ state: string }>("SELECT state FROM rules").one().state);
    await play(game, moveEntries(long.moves.slice(0, 6), long.digests).slice(4));
    await sql(game.gameId, (s) => s.exec("UPDATE rules SET seq = 4, state = ?", stale));
    await play(game, moveEntries(long.moves.slice(0, 7), long.digests).slice(6));
    expect((await rulesRow(game.gameId))?.seq).toBe(7);
  });

  it("does not judge a Game with more than 150 Moves and no state, and keeps 3.0's checks", async () => {
    const game = await startGame("2.0");
    await play(game, moveEntries(long.moves.slice(0, 151), long.digests));
    await sql(game.gameId, (s) => s.exec("DROP TABLE rules"));
    const res = await send(game, { side: "black", seq: 152, ply: 152, kind: "move", uci: "a1a1", hash: "0".repeat(64) });
    expect(res.status).toBe(201);
    expect(await rulesRow(game.gameId)).toEqual({ seq: 152, state: null });
  }, LONG);

  it("does not judge a Game whose stored entries the rules refuse", async () => {
    const game = await startGame("3.0");
    await play(game, moveEntries(long.moves.slice(0, 2), long.digests));
    await sql(game.gameId, (s) => {
      s.exec("DROP TABLE rules");
      s.exec("UPDATE entries SET hash = ? WHERE seq = 1", "0".repeat(64));
    });
    expect((await send(game, { side: "white", seq: 3, ply: 3, kind: "move", uci: "a1a8", hash: "1".repeat(64) })).status).toBe(201);
    expect((await send(game, { side: "black", seq: 4, ply: 4, kind: "move", uci: "a1a8", hash: "1".repeat(64) })).status).toBe(201);
  });

  it("accepts the entry with 3.0's checks when the rules module fails, and counts it", async () => {
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    const game = await startGame("3.0");
    await sql(game.gameId, (s) => s.exec("UPDATE rules SET state = '{'"));
    expect((await send(game, { side: "white", seq: 1, ply: 1, kind: "move", uci: "e2e5", hash: "0".repeat(64) })).status).toBe(201);
    expect(spy.mock.calls.map(([p]) => p!.blobs)).toContainEqual(["referee_failed"]);
    expect(await rulesRow(game.gameId), "left stale, not marked not judged").toEqual({ seq: -1, state: null });
    spy.mockRestore();
    // The stored e2e5 is illegal, so the rebuild marks the Game not judged; a Game whose stored
    // entries are legal is judged again from its next append:
    const next = await startGame("3.0");
    const [e4, e5] = moveEntries(["e2e4", "e7e5"], games.find((g) => g.moves[0] === "e2e4" && g.moves[1] === "e7e5" && !g.start)!.digests);
    await play(next, [e4!]);
    await sql(next.gameId, (s) => s.exec("UPDATE rules SET state = '{'"));
    expect((await send(next, e5!)).status).toBe(201);
    expect(await rulesRow(next.gameId)).toEqual({ seq: -1, state: null });
    expect((await send(next, { side: "white", seq: 3, ply: 3, kind: "move", uci: "a1a8", hash: "0".repeat(64) })).json.error.code).toBe("illegal_move");
  });
});
