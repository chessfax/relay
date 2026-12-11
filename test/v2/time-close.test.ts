// A Game the referee judges, closed by time (PV86): its Public Log entry is sent at the close with the
// time rule's Result, ended.result still waits for a phone's timeResult (PV36), and that report can
// only match the entry (PV67).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { newToken } from "../../src/secrets";
import { stub } from "../helpers";
import { DAY, MINUTE, age, append2, events2, meta, play2, publicLog, publishNow, setBeats, start2, steadyBeats } from "./helpers";
import { BLACK_LONE_KING, LAST, LONE_KING, blackRanOut, logged, loggedJson, timeResult, whiteRanOut } from "./time-loss";

beforeEach(async () => {
  await setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now()));
  await publicLog().open(Date.now());
});

describe("a judged Game closed by time (PV86)", () => {
  it("rebuilds a missing or stale rules state at the close", async () => {
    for (const change of ["DROP TABLE rules", "UPDATE rules SET seq = -1"]) {
      const game = await start2(1);
      await play2(game, LONE_KING);
      await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.sql.exec(change));
      await age(game.gameId, DAY + MINUTE);
      await events2(game.gameId, game.white);
      expect((await meta(game.gameId)).timeRule, change).toBe("1/2-1/2");
      const row = await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.sql.exec<{ seq: number; state: string | null }>("SELECT seq, state FROM rules").one());
      expect(row.seq, "the state rebuilt at the close is kept, so the next append doesn't replay the Game").toBe(LAST);
      expect(row.state).not.toBeNull();
      await publishNow(game.gameId);
      expect(JSON.parse((await loggedJson(game.gameId))!).result, change).toBe("1/2-1/2");
    }
  });

  it("takes a judged Game at the close, on the close's Log Day, with the time rule's Result, and leaves ended.result to the phones (PV86)", async () => {
    for (const [moves, result] of [[["e2e4"], "1-0"], [LONE_KING, "1/2-1/2"]] as const) {
      const game = await blackRanOut([...moves]);
      const { endedAt, publishAt, timeRule } = await meta(game.gameId);
      expect({ publishAt, timeRule }).toEqual({ publishAt: endedAt, timeRule: result });
      // No time passes: the alarm due at the close sends it.
      await runDurableObjectAlarm(stub(game.gameId));
      expect((await meta(game.gameId)).published).toBe(true);
      const [entry] = await logged(game.gameId);
      expect(JSON.parse(entry!.json)).toMatchObject({ moves, endDay: 2, ending: "time", result });
      expect(entry!.day, "the close's UTC date").toBe(new Date(endedAt).toISOString().slice(0, 10));
      expect((await events2(game.gameId, game.black)).json.ended, "PV36 unchanged").toEqual({ reason: "time", side: "black" });
    }
  });

  it("takes a phone's later timeResult as PV36 has it, and does not publish the Game again", async () => {
    const game = await blackRanOut(LONE_KING);
    await publishNow(game.gameId);
    const before = await logged(game.gameId);
    const res = await append2(game.gameId, game.white, timeResult(LAST + 1, "1/2-1/2", LAST));
    expect(res.status).toBe(201);
    expect((await events2(game.gameId, game.black)).json.ended).toEqual({ reason: "time", side: "black", result: "1/2-1/2" });
    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    expect((await meta(game.gameId)).published).toBe(true);
    expect(await logged(game.gameId), "one entry, unchanged").toEqual(before);
    expect((await append2(game.gameId, game.black, timeResult(LAST + 2, "1/2-1/2", LAST))).json.error.code).toBe("game_closed");
  });

  it("refuses a timeResult that disagrees with the published entry (PV67), so a stored one can only match it", async () => {
    for (const [moves, wrong, right] of [[LONE_KING, "1-0", "1/2-1/2"], [["e2e4"], "1/2-1/2", "1-0"]] as const) {
      const game = await blackRanOut([...moves]);
      await publishNow(game.gameId);
      const before = await logged(game.gameId);
      const res = await append2(game.gameId, game.white, timeResult(moves.length + 1, wrong, moves.length));
      expect(res.status).toBe(422);
      expect(res.json.error).toMatchObject({ code: "wrong_result", result: right });
      expect((await events2(game.gameId, game.black)).json).toMatchObject({ latestSeq: moves.length, ended: { reason: "time", side: "black" } });
      expect((await events2(game.gameId, game.black)).json.ended.result).toBeUndefined();
      await runDurableObjectAlarm(stub(game.gameId));
      expect(await logged(game.gameId)).toEqual(before);
      expect(JSON.parse(before[0]!.json).result).toBe(right);
    }
  });

  it("projects Black's win when White runs out, and a draw against Black's lone king", async () => {
    for (const [moves, result] of [[["e2e4", "e7e5"], "0-1"], [BLACK_LONE_KING, "1/2-1/2"]] as const) {
      const game = await whiteRanOut([...moves]);
      await publishNow(game.gameId);
      expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves, ending: "time", result });
    }
  });

  it("projects the same Result after a rematch offer and a contact offer appended after the close", async () => {
    const game = await blackRanOut(LONE_KING);
    const rematch = { gameId: "f".repeat(64), joinToken: "t".repeat(43) };
    expect((await append2(game.gameId, game.black, { seq: LAST + 1, ply: LAST, kind: "rematchOffer", rematch })).status).toBe(201);
    expect((await append2(game.gameId, game.white, { seq: LAST + 2, ply: LAST, kind: "contactOffer", contact: newToken() })).status).toBe(201);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ moves: LONE_KING, ending: "time", result: "1/2-1/2" });
  });

});
