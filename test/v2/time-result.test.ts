// A Game closed by time. One the referee judges takes the time rule's Result at the close and enters
// the Public Log at once, and a phone's `timeResult` then gets `game_closed` (PV86). One it does not
// judge keeps V4 for v2 (PV36, PV37): a phone supplies the Result with `timeResult`, and the Public
// Log takes the reported Result, or the projection 3 days after the close if none arrives.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ENTRIES } from "../../src/protocol";
import { sha256Hex } from "../../src/secrets";
import { append, call, patchMeta, play, start, stub } from "../helpers";
import { DAY, MINUTE, age, append2, events2, meta, play2, publicLog, publishNow, setBeats, start2, steadyBeats, type Game2 } from "./helpers";

beforeEach(async () => {
  await setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now()));
  await publicLog().open(Date.now());
});

/** A Game in which Black takes every White piece but the king, then has to move. */
const LONE_KING = [
  "d2d4", "c7c5", "b2b4", "c5d4", "c2c3", "d4c3", "d1d7", "e8d7", "b1d2", "c3d2", "c1d2", "d7c7", "h2h3", "c8h3", "d2h6",
  "h3g2", "a1d1", "d8d1", "e1d1", "g8h6", "e2e4", "g2h1", "g1f3", "h1f3", "f1e2", "f3e2", "d1e1", "f7f5", "f2f3", "e2f3",
  "e4f5", "h6f5", "b4b5", "g7g5", "b5b6", "c7b6", "e1f1", "f5d6", "f1g1", "a7a6", "g1h2", "a6a5", "h2g3", "b6c6", "g3f2",
  "d6f5", "a2a4", "c6d6", "f2g1", "g5g4", "g1f1", "b8c6", "f1e1", "c6b8", "e1d2", "d6c5", "d2d3", "f5d4", "d3e3", "f3d5",
  "e3f2", "d5h1", "f2g1", "d4f3", "g1f1", "f3h4", "f1e2", "h4g6", "e2f2", "b8d7", "f2g1", "d7b6", "g1f2", "b6a4", "f2g3",
];

/** Marks the Game not judged, as the referee does when it cannot rebuild it (PV67 rule 4). */
const unjudge = (gameId: string) => runInDurableObject(stub(gameId), (_i, state) => state.storage.sql.exec("UPDATE rules SET state = NULL"));

/**
 * A 1-day Game where White played [moves] and Black ran out of time; closed by a read. The referee
 * judges it unless [judged] is false, and then the close carries the time rule's Result (PV86):
 * after the default 1.e4 White's win; after LONE_KING, where White has only the king, a draw.
 */
async function blackRanOut(moves = ["e2e4"], judged = true): Promise<Game2> {
  const game = await start2(1);
  await play2(game, moves);
  if (!judged) await unjudge(game.gameId);
  await age(game.gameId, DAY + MINUTE);
  const read = await events2(game.gameId, game.white);
  expect(read.json.ended).toEqual(judged ? { reason: "time", side: "black", result: moves === LONE_KING ? "1/2-1/2" : "1-0" } : { reason: "time", side: "black" });
  return game;
}

/** Black loses every piece but the king, and White is to move: White out of time draws (time rule). */
const BLACK_LONE_KING = [
  "b2b3", "e7e6", "c1a3", "c7c5", "a3c5", "d8e7", "c5e7", "d7d6", "e7f8", "g8e7", "f8g7", "e6e5", "g7h8", "f7f6", "h8f6",
  "c8h3", "g1h3", "b8c6", "f6e7", "c6d8", "e7d8", "a7a5", "d8a5", "b7b6", "a5b6", "a8a7", "b6a7", "e8f7", "a7d4", "f7e8",
  "d4e5", "d6d5", "h3f4", "d5d4", "e5d4", "h7h5", "f4h5", "e8d7",
];

/** A 1-day Game where both played [moves], White to move, and White ran out of time; closed by a read. */
async function whiteRanOut(moves: string[], judged = true): Promise<Game2> {
  const game = await start2(1);
  await play2(game, moves);
  if (!judged) await unjudge(game.gameId);
  await age(game.gameId, DAY + MINUTE);
  const read = await events2(game.gameId, game.black);
  expect(read.json.ended).toMatchObject({ reason: "time", side: "white" });
  return game;
}

const timeResult = (seq: number, result: string, ply = 1) => ({ seq, ply, kind: "timeResult", result });
const LAST = LONE_KING.length;

const logged = async (gameId: string): Promise<{ day: string; json: string } | null> => {
  const game = await sha256Hex(gameId);
  return runInDurableObject(publicLog(), (_i, state) =>
    state.storage.sql.exec<{ day: string; json: string }>("SELECT day, json FROM entries WHERE game = ?", game).toArray()[0] ?? null,
  );
};
const loggedJson = async (gameId: string): Promise<string | null> => (await logged(gameId))?.json ?? null;

describe("a judged Game closed by time (PV86)", () => {
  it("takes the time rule's Result at the close, both Seats read it, and the entry goes to the Public Log at once", async () => {
    for (const [moves, result] of [[["e2e4"], "1-0"], [LONE_KING, "1/2-1/2"]] as const) {
      const game = await blackRanOut(moves as unknown as string[]);
      for (const reader of [game.white, game.black]) {
        const read = await events2(game.gameId, reader);
        expect(read.json).toMatchObject({ status: "closed", latestSeq: moves.length, deadline: null, ended: { reason: "time", side: "black", result } });
        expect(Object.keys(read.json.ended)).toEqual(["reason", "side", "result"]);
      }
      const { endedAt } = await meta(game.gameId);
      // No time passes: the alarm due at the close sends it, with no wait for a timeResult.
      await runDurableObjectAlarm(stub(game.gameId));
      expect((await meta(game.gameId)).published).toBe(true);
      const entry = await logged(game.gameId);
      expect(JSON.parse(entry!.json)).toEqual({
        game: await sha256Hex(game.gameId),
        timeControl: { kind: "correspondence", days: 1 },
        moves,
        days: moves.map(() => 1),
        endDay: 2,
        ending: "time",
        result,
      });
      expect(entry!.day, "the Log Day is the close's UTC date").toBe(new Date(endedAt).toISOString().slice(0, 10));
    }
  });

  it("takes Black's win when White runs out, and a draw against Black's lone king", async () => {
    for (const [moves, result] of [[["e2e4", "e7e5"], "0-1"], [BLACK_LONE_KING, "1/2-1/2"]] as const) {
      const game = await whiteRanOut([...moves]);
      expect((await events2(game.gameId, game.white)).json.ended).toEqual({ reason: "time", side: "white", result });
      await publishNow(game.gameId);
      expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves, ending: "time", result });
    }
  });

  it("answers a phone's later timeResult with 409 game_closed, whatever its result, and keeps the Relay's", async () => {
    for (const [moves, result, other] of [[["e2e4"], "1-0", "1/2-1/2"], [LONE_KING, "1/2-1/2", "1-0"]] as const) {
      const game = await blackRanOut(moves as unknown as string[]);
      const [seq, ply] = [moves.length + 1, moves.length];
      for (const [secret, said] of [[game.white, result], [game.black, result], [game.white, other]] as const) {
        const res = await append2(game.gameId, secret, timeResult(seq, said, ply));
        expect(res.status, said).toBe(409);
        expect(res.json.error.code).toBe("game_closed");
      }
      // The phone reads the Game and compares the stored result with its own (PV36): they match.
      const read = await events2(game.gameId, game.black);
      expect(read.json).toMatchObject({ latestSeq: moves.length, ended: { result } });
    }
  });

  it("closes by time on a timeResult that arrives past the Deadline, and refuses it with game_closed", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY + MINUTE);
    const res = await append2(game.gameId, game.black, timeResult(2, "1-0"));
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("game_closed");
    expect((await meta(game.gameId)).ended).toEqual({ reason: "time", side: "black", result: "1-0" });
  });

  it("rebuilds a missing or stale rules state at the close", async () => {
    for (const change of ["DROP TABLE rules", "UPDATE rules SET seq = -1"]) {
      const game = await start2(1);
      await play2(game, LONE_KING);
      await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.sql.exec(change));
      await age(game.gameId, DAY + MINUTE);
      expect((await events2(game.gameId, game.white)).json.ended, change).toEqual({ reason: "time", side: "black", result: "1/2-1/2" });
      await publishNow(game.gameId);
      expect(JSON.parse((await loggedJson(game.gameId))!).result, change).toBe("1/2-1/2");
    }
  });

  it("writes the same analytics as before: one game_ended:time and nothing from the referee", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY + MINUTE);
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await events2(game.gameId, game.white);
    const events = spy.mock.calls.map(([p]) => p!.blobs!).filter((b) => b.length === 1).map((b) => b[0]);
    expect(events).toEqual(["game_ended:time"]);
    spy.mockRestore();
  });
});

describe("timeResult on a Game the referee does not judge (PV36, unchanged)", () => {
  it("is accepted after a close by time from either Seat, and sets ended.result", async () => {
    for (const [seat, result, moves] of [["white", "1-0", ["e2e4"]], ["black", "1/2-1/2", LONE_KING]] as const) {
      const game = await blackRanOut([...moves], false);
      const [seq, ply] = [moves.length + 1, moves.length];
      const res = await append2(game.gameId, game[seat], timeResult(seq, result, ply));
      expect(res.status, seat).toBe(201);
      expect(res.json.entry).toMatchObject({ seq, ply, side: seat, kind: "timeResult", result });
      for (const reader of [game.white, game.black]) {
        const read = await events2(game.gameId, reader);
        expect(read.json).toMatchObject({ status: "closed", latestSeq: seq, latestPly: ply, deadline: null, ended: { reason: "time", side: "black", result } });
        expect(Object.keys(read.json.ended)).toEqual(["reason", "side", "result"]);
        expect(read.json.entries[seq - 1]).toMatchObject({ kind: "timeResult", result });
      }
    }
  });

  it("refuses the win of the side that ran out, and a malformed or missing result, with 400", async () => {
    const game = await blackRanOut(["e2e4"], false);
    for (const result of ["0-1", "2-0", "", undefined]) {
      const res = await append2(game.gameId, game.white, timeResult(2, result as string));
      expect(res.status, String(result)).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
    const withUci = await call("POST", `/v2/games/${game.gameId}/events`, { secret: game.white, body: { v: "2.0", ...timeResult(2, "1-0"), uci: "e7e5", hash: "0".repeat(64) } });
    expect(withUci.json.error.code).toBe("bad_request");
    expect((await events2(game.gameId, game.white)).json.ended).toEqual({ reason: "time", side: "black" });
  });

  it("gets 409 game_not_over on an open Game", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    const res = await append2(game.gameId, game.white, timeResult(2, "1-0"));
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("game_not_over");
  });

  it("gets 409 game_closed on a Game closed by resignation, agreement or a final Move", async () => {
    const resigned = await start2(1);
    await play2(resigned, ["e2e4"]);
    await append2(resigned.gameId, resigned.black, { seq: 2, ply: 1, kind: "resign" });
    const drawn = await start2(1);
    await play2(drawn, ["e2e4"]);
    await append2(drawn.gameId, drawn.white, { seq: 2, ply: 1, kind: "drawOffer" });
    await append2(drawn.gameId, drawn.black, { seq: 3, ply: 1, kind: "drawAccept" });
    const mated = await start2(1);
    await play2(mated, ["f2f3", "e7e5", "g2g4", "d8h4"], { end: true, result: "0-1" });
    for (const [game, seq, ply] of [[resigned, 3, 1], [drawn, 4, 1], [mated, 5, 4]] as const) {
      const res = await append2(game.gameId, game.white, { seq, ply, kind: "timeResult", result: "1/2-1/2" });
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe("game_closed");
    }
  });

  it("is stored once: a second gets 409 game_closed, an identical re-append 200", async () => {
    const game = await blackRanOut(["e2e4"], false);
    const first = await append2(game.gameId, game.white, timeResult(2, "1-0"));
    expect(first.status).toBe(201);
    const retry = await append2(game.gameId, game.white, timeResult(2, "1-0"));
    expect(retry.status).toBe(200);
    expect(retry.json.entry).toEqual(first.json.entry);
    for (const [secret, body] of [
      [game.black, timeResult(3, "1-0")],
      [game.black, timeResult(2, "1/2-1/2")],
      [game.white, timeResult(3, "1/2-1/2")],
    ] as const) {
      const again = await append2(game.gameId, secret, body);
      expect(again.status).toBe(409);
      expect(again.json.error.code).toBe("game_closed");
    }
    expect((await events2(game.gameId, game.black)).json).toMatchObject({ latestSeq: 2, ended: { result: "1-0" } });
  });

  it("past the Deadline on an open Game closes it by time and is accepted in the same request", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await unjudge(game.gameId);
    await age(game.gameId, DAY + MINUTE);
    expect((await meta(game.gameId)).closed).toBe(false);
    const res = await append2(game.gameId, game.black, timeResult(2, "1-0"));
    expect(res.status).toBe(201);
    expect((await meta(game.gameId)).ended).toEqual({ reason: "time", side: "black", result: "1-0" });
  });

  it("is exempt from time_up and the cap, and leaves the log closed by time", async () => {
    const game = await blackRanOut(["e2e4"], false);
    await patchMeta(game.gameId, (m) => (m.latestSeq = MAX_ENTRIES));
    const res = await append2(game.gameId, game.white, timeResult(MAX_ENTRIES + 1, "1-0"));
    expect(res.status).toBe(201);
    const late = await append2(game.gameId, game.black, { seq: MAX_ENTRIES + 2, ply: 2, kind: "move", uci: "e7e5" });
    expect(late.json.error).toMatchObject({ code: "time_up", side: "black" });
    expect((await append2(game.gameId, game.black, { seq: MAX_ENTRIES + 2, ply: 1, kind: "contactOffer", contact: "c".repeat(43) })).status).toBe(201);
    const offer = await append2(game.gameId, game.white, { seq: MAX_ENTRIES + 3, ply: 1, kind: "rematchOffer", rematch: { gameId: "f".repeat(64), joinToken: "t".repeat(43) } });
    expect(offer.status).toBe(201);
    expect((await events2(game.gameId, game.white, MAX_ENTRIES)).json).toMatchObject({ status: "closed", deadline: null, ended: { reason: "time", side: "black", result: "1-0" } });
  });

  it("is a kind of major 2 only: v1 is unchanged", async () => {
    const game = await start({ daysPerMove: 1 });
    await play(game, ["e2e4"]);
    const res = await append(game.gameId, game.white, { seq: 2, ply: 1, kind: "timeResult" });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toBe('"kind" must be one of move, resign, drawOffer, drawAccept, drawDecline, claim, rematchOffer, rematchAccept, rematchDecline');
    await patchMeta(game.gameId, (m) => (m.lastMoveAt -= DAY + MINUTE));
    expect((await append(game.gameId, game.white, { seq: 2, ply: 1, kind: "claim" })).status).toBe(201);
  });
});

describe("the Public Log after a close by time of a Game the referee does not judge (PV37, unchanged)", () => {
  it("takes the entry as soon as a timeResult is stored, with the reported draw", async () => {
    const game = await blackRanOut(LONE_KING, false);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await loggedJson(game.gameId)).toBeNull();
    expect((await append2(game.gameId, game.black, timeResult(LAST + 1, "1/2-1/2", LAST))).status).toBe(201);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves: LONE_KING, endDay: 2, ending: "time", result: "1/2-1/2" });
  });

  it("with no timeResult, takes the side that did not run out as the winner 3 days after the close, not before", async () => {
    const game = await blackRanOut(LONE_KING, false);
    const { endedAt } = await meta(game.gameId);
    const alarmOf = () => runInDurableObject(stub(game.gameId), (_i, state) => state.storage.getAlarm());
    expect(await alarmOf()).toBe(endedAt + 3 * DAY);
    await runDurableObjectAlarm(stub(game.gameId));
    await age(game.gameId, 3 * DAY - MINUTE);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await loggedJson(game.gameId)).toBeNull();
    expect((await meta(game.gameId)).published).toBe(false);
    await age(game.gameId, MINUTE);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves: LONE_KING, endDay: 2, ending: "time", result: "1-0" });
    const late = await append2(game.gameId, game.black, timeResult(LAST + 1, "1/2-1/2", LAST));
    expect(late.status).toBe(201);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(JSON.parse((await loggedJson(game.gameId))!).result, "the entry sent never changes").toBe("1-0");
  });

  it("waits the same for White out of time", async () => {
    const game = await whiteRanOut(["e2e4", "e7e5"], false);
    expect((await events2(game.gameId, game.white)).json.ended).toEqual({ reason: "time", side: "white" });
    const { endedAt, publishAt } = await meta(game.gameId);
    expect(publishAt).toBe(endedAt + 3 * DAY);
  });
});
