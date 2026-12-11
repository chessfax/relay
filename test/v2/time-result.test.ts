// V4 for v2 (PV36, PV37): after a close by time a phone supplies the Result with `timeResult`. A Game
// the referee does not judge waits for that report, or 3 days, before it enters the Public Log; a
// judged one enters it at the close (PV86, time-close.test.ts).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_ENTRIES } from "../../src/protocol";
import { sha256Hex } from "../../src/secrets";
import { append, call, patchMeta, play, start, stub } from "../helpers";
import { DAY, MINUTE, age, append2, events2, meta, play2, publicLog, publishNow, setBeats, start2, steadyBeats } from "./helpers";
import { LAST, LONE_KING, blackRanOut, loggedJson, timeResult, unjudge } from "./time-loss";

beforeEach(async () => {
  await setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now()));
  await publicLog().open(Date.now());
});

describe("timeResult", () => {
  it("is accepted after a close by time from either Seat, and sets ended.result", async () => {
    for (const [seat, result, moves] of [["white", "1-0", ["e2e4"]], ["black", "1/2-1/2", LONE_KING]] as const) {
      const game = await blackRanOut([...moves]);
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
    const game = await blackRanOut();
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
    const game = await blackRanOut();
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
    await age(game.gameId, DAY + MINUTE);
    expect((await meta(game.gameId)).closed).toBe(false);
    const res = await append2(game.gameId, game.black, timeResult(2, "1-0"));
    expect(res.status).toBe(201);
    expect((await meta(game.gameId)).ended).toEqual({ reason: "time", side: "black", result: "1-0" });
  });

  it("is exempt from time_up and the cap, and leaves the log closed by time", async () => {
    const game = await blackRanOut();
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

describe("the Public Log after a close by time of a Game the referee does not judge (PV37)", () => {
  it("takes the entry of a Game the referee does not judge as soon as a timeResult is stored, with the reported draw", async () => {
    const game = await blackRanOut(LONE_KING, false);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await loggedJson(game.gameId)).toBeNull();
    expect((await append2(game.gameId, game.black, timeResult(LAST + 1, "1/2-1/2", LAST))).status).toBe(201);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toEqual({
      game: await sha256Hex(game.gameId),
      timeControl: { kind: "correspondence", days: 1 },
      moves: LONE_KING,
      days: LONE_KING.map(() => 1),
      endDay: 2,
      ending: "time",
      result: "1/2-1/2",
    });
  });

  it("with no timeResult, takes a Game the referee does not judge 3 days after the close, not before (PV37)", async () => {
    const game = await blackRanOut(["e2e4"], false);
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
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves: ["e2e4"], endDay: 2, ending: "time", result: "1-0" });
    const late = await append2(game.gameId, game.black, timeResult(2, "1-0"));
    expect(late.status).toBe(201);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(JSON.parse((await loggedJson(game.gameId))!).result).toBe("1-0");
  });

  it("projects the side that did not run out the winner for a Game the referee does not judge", async () => {
    const game = await blackRanOut(LONE_KING, false);
    expect((await meta(game.gameId)).timeRule).toBeNull();
    await age(game.gameId, 3 * DAY);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!).result).toBe("1-0");
  });
});
