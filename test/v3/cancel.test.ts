// Protocol v3.5's cancel end to end on the real clock, beyond the vectors: a cancel and White's first
// Move sent at once, a rated Game cancelled and settled, what the Game's object keeps, and the retries
// that must not bring a cancelled Game back.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { newToken } from "../../src/secrets";
import { DAY, resetMatchmaker, tc } from "../v2/helpers";
import { trueHash } from "../helpers";
import { create3, post3, read3, redeem3 } from "./helpers";

const cancel = (gameId: string, secret: string) => post3("/games/cancel", { v: "3.5", gameId }, { secret });
const stubOf = (gameId: string) => env.GAME.get(env.GAME.idFromString(gameId));

async function started() {
  const created = await create3();
  const black = newToken();
  expect((await redeem3(created.inviteCode, black)).status).toBe(200);
  return { gameId: created.gameId as string, white: created.seatSecret as string, black, inviteCode: created.inviteCode as string };
}

beforeEach(resetMatchmaker);

describe("a cancel and White's first Move sent at once", () => {
  it("lets exactly one win, 40 times, and the loser gets the winner's refusal", async () => {
    const winners = { cancel: 0, move: 0 };
    const e4 = { seq: 1, ply: 1, kind: "move", uci: "e2e4" };
    for (let i = 0; i < 40; i++) {
      const g = await started();
      const hash = await trueHash(g.gameId, e4);
      const move = () => post3("/events", { ...e4, hash, v: "2.0", gameId: g.gameId }, { secret: g.white });
      // Each order of sending, so both outcomes are seen.
      const [c, m] = i % 2 ? await Promise.all([cancel(g.gameId, g.black), move()]) : await Promise.all([move(), cancel(g.gameId, g.black)]).then(([mv, cn]) => [cn, mv] as const);
      const read = await read3(g.gameId, g.black);
      if (c.status === 200) {
        winners.cancel++;
        expect(m.json.error).toMatchObject({ code: "game_not_found", cancelled: true });
        expect(read).toMatchObject({ ok: false, error: { code: "game_not_found", cancelled: true } });
      } else {
        winners.move++;
        expect([c.status, c.json.error.code, m.status]).toEqual([409, "move_played", 201]);
        expect(read.game).toMatchObject({ status: "active", latestPly: 1 });
      }
    }
    expect(winners.cancel + winners.move).toBe(40);
    expect(winners.cancel > 0 && winners.move > 0, JSON.stringify(winners)).toBe(true);
  });
});

describe("a cancelled Game", () => {
  it("leaves a rated Game unrated for both players when Black cancels once it opens", async () => {
    const [a, b] = [newToken(), newToken()];
    const first = await post3("/match", { v: "3.4", timeControl: tc(3), seatSecret: a, note: "new" });
    const second = await post3("/match", { v: "3.4", timeControl: tc(3), seatSecret: b, note: "new" });
    const gameId = second.json.gameId as string;
    const [white, black] = second.json.side === "white" ? [second.json, first.json] : [first.json, second.json];
    const [whiteSecret, blackSecret] = second.json.side === "white" ? [b, a] : [a, b];
    expect((await cancel(gameId, whiteSecret)).json.error.code).toBe("cancel_not_allowed");
    expect((await cancel(gameId, blackSecret)).json.error).toMatchObject({ code: "cancel_too_early", opensAt: expect.any(Number) });
    await runInDurableObject(stubOf(gameId), (_i, state) => {
      const meta = JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta").one().json);
      meta.startedAt -= DAY;
      state.storage.sql.exec("UPDATE meta SET json = ?", JSON.stringify(meta));
    });
    expect((await cancel(gameId, blackSecret)).status).toBe(200);
    for (const p of [white, black]) {
      const settled = await post3("/note/settle", { v: "3.4", note: p.note });
      expect(settled.json.settled).toEqual([{ token: p.token, outcome: "unrated" }]);
    }
  });

  it("keeps only its tombstone, and its alarm deletes that 30 days on", async () => {
    const g = await started();
    expect((await cancel(g.gameId, g.white)).status).toBe(200);
    const kept = await runInDurableObject(stubOf(g.gameId), (_i, state) => ({
      tables: state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
        .toArray()
        .map((r) => r.name),
      tomb: JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM tombstone").one().json),
    }));
    expect(kept.tables).toEqual(["tombstone"]);
    expect(kept.tomb.deleteAt - kept.tomb.cancelledAt).toBe(30 * DAY);
    expect(await runInDurableObject(stubOf(g.gameId), (_i, state) => state.storage.getAlarm())).toBe(kept.tomb.deleteAt);
  });

  it("is not made again by a Matchmaker's retry, and a retried redeem is told it was cancelled", async () => {
    const g = await started();
    expect((await cancel(g.gameId, g.black)).status).toBe(200);
    expect((await redeem3(g.inviteCode, g.black)).json.error).toMatchObject({ code: "invite_not_found", cancelled: true });
    await stubOf(g.gameId).createMatched("3.0", { kind: "correspondence", days: 3 }, { white: "a".repeat(64), black: "b".repeat(64) }, Date.now());
    expect(await read3(g.gameId, g.white)).toMatchObject({ ok: false, error: { code: "game_not_found", cancelled: true } });
    await runDurableObjectAlarm(stubOf(g.gameId));
    expect(await read3(g.gameId, g.white)).toMatchObject({ ok: false, error: { code: "game_not_found", cancelled: true } });
  });
});
