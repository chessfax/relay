// v2 section 3: `result` on the final Move, and `ended` on reads.
import { describe, expect, it } from "vitest";
import { append2, events2, play2, start2 } from "./helpers";

// Fool's mate: Black mates on ply 4.
const FOOLS_MATE = ["f2f3", "e7e5", "g2g4", "d8h4"];
// Scholar's mate: White mates on ply 7.
const SCHOLARS_MATE = ["e2e4", "e7e5", "f1c4", "b8c6", "d1h5", "g8f6", "h5f7"];
// The Position after 1.e4 occurs a third time on ply 9, White's: a draw by repetition.
const REPETITION = ["e2e4", "g8f6", "g1f3", "f6g8", "f3g1", "g8f6", "g1f3", "f6g8", "f3g1"];

describe("a Move with end", () => {
  it("must carry the mover's win or a draw", async () => {
    const game = await start2();
    await play2(game, FOOLS_MATE.slice(0, 3));
    const mate = { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true };
    for (const result of [undefined, "1-0", "2-0", "", 1]) {
      const res = await append2(game.gameId, game.black, { ...mate, result: result as string });
      expect(res.status, String(result)).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
    const ok = await append2(game.gameId, game.black, { ...mate, result: "0-1" });
    expect(ok.status).toBe(201);
    expect(ok.json.entry).toMatchObject({ kind: "move", end: true, result: "0-1" });
    const read = await events2(game.gameId, game.white);
    expect(read.json).toMatchObject({ status: "closed", deadline: null, ended: { reason: "final-move", result: "0-1" } });
    expect(read.json.entries[3].result).toBe("0-1");
  });

  it("may be a draw from either side, and White's win from White", async () => {
    const draw = await start2();
    await play2(draw, REPETITION.slice(0, 8));
    expect((await append2(draw.gameId, draw.white, { seq: 9, ply: 9, kind: "move", uci: "f3g1", end: true, result: "1/2-1/2" })).status).toBe(201);
    expect((await events2(draw.gameId, draw.black)).json.ended).toEqual({ reason: "final-move", result: "1/2-1/2" });
    const win = await start2();
    await play2(win, SCHOLARS_MATE.slice(0, 6));
    expect((await append2(win.gameId, win.white, { seq: 7, ply: 7, kind: "move", uci: "h5f7", end: true, result: "0-1" })).status).toBe(400);
    expect((await append2(win.gameId, win.white, { seq: 7, ply: 7, kind: "move", uci: "h5f7", end: true, result: "1-0" })).status).toBe(201);
  });

  it("is the only entry with result", async () => {
    const game = await start2();
    expect((await append2(game.gameId, game.white, { seq: 1, ply: 1, kind: "move", uci: "e2e4", result: "1-0" })).json.error.code).toBe("bad_request");
    await play2(game, ["e2e4"]);
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign", result: "1-0" })).json.error.code).toBe("bad_request");
  });

  it("is re-appended idempotently only with the same result; another answer is game_closed (PV16)", async () => {
    const game = await start2();
    await play2(game, FOOLS_MATE.slice(0, 3));
    const mate = { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true, result: "0-1" };
    expect((await append2(game.gameId, game.black, mate)).status).toBe(201);
    expect((await append2(game.gameId, game.black, mate)).status).toBe(200);
    expect((await append2(game.gameId, game.black, { ...mate, result: "1/2-1/2" })).json.error.code).toBe("game_closed");
    // A closed log refuses before seq is looked at.
    expect((await append2(game.gameId, game.white, { seq: 9, ply: 5, kind: "move", uci: "a2a3" })).json.error.code).toBe("game_closed");
  });
});

describe("ended", () => {
  it("names the side that resigned", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    expect((await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "resign" })).status).toBe(201);
    expect((await events2(game.gameId, game.black)).json).toMatchObject({ status: "closed", ended: { reason: "resignation", side: "white" } });
  });

  it("is an agreement after drawAccept, with no side and no result", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "drawOffer" });
    expect((await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "drawAccept" })).status).toBe(201);
    expect((await events2(game.gameId, game.white)).json.ended).toEqual({ reason: "agreement" });
  });

  it("stays null through draw offers and declines", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "drawOffer" });
    await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "drawDecline" });
    expect((await events2(game.gameId, game.white)).json).toMatchObject({ status: "active", ended: null });
  });

  it("leaves the rematch kinds working as in v1", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "resign" });
    expect((await append2(game.gameId, game.black, { seq: 3, ply: 2, kind: "move", uci: "e7e5" })).json.error.code).toBe("game_closed");
    const offer = await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "rematchOffer", rematch: { gameId: "f".repeat(64), joinToken: "t".repeat(43) } });
    expect(offer.status).toBe(201);
    expect((await append2(game.gameId, game.white, { seq: 4, ply: 1, kind: "rematchAccept" })).status).toBe(201);
  });
});
