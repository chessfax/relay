// Games lost on time, shared by time-result.test.ts (PV36, PV37) and time-close.test.ts (PV86). The
// PV86 tests have their own file: every SELF.fetch in a test file is slower than the one before it
// (@cloudflare/vitest-pool-workers 0.22.0, even for a static asset), so a file that plays many long
// Games ends with tests far slower than their own work.
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { sha256Hex } from "../../src/secrets";
import { stub } from "../helpers";
import { DAY, MINUTE, age, events2, play2, publicLog, start2, type Game2 } from "./helpers";

/** A Game in which Black takes every White piece but the king, then has to move. */
export const LONE_KING = [
  "d2d4", "c7c5", "b2b4", "c5d4", "c2c3", "d4c3", "d1d7", "e8d7", "b1d2", "c3d2", "c1d2", "d7c7", "h2h3", "c8h3", "d2h6",
  "h3g2", "a1d1", "d8d1", "e1d1", "g8h6", "e2e4", "g2h1", "g1f3", "h1f3", "f1e2", "f3e2", "d1e1", "f7f5", "f2f3", "e2f3",
  "e4f5", "h6f5", "b4b5", "g7g5", "b5b6", "c7b6", "e1f1", "f5d6", "f1g1", "a7a6", "g1h2", "a6a5", "h2g3", "b6c6", "g3f2",
  "d6f5", "a2a4", "c6d6", "f2g1", "g5g4", "g1f1", "b8c6", "f1e1", "c6b8", "e1d2", "d6c5", "d2d3", "f5d4", "d3e3", "f3d5",
  "e3f2", "d5h1", "f2g1", "d4f3", "g1f1", "f3h4", "f1e2", "h4g6", "e2f2", "b8d7", "f2g1", "d7b6", "g1f2", "b6a4", "f2g3",
];

/**
 * A 1-day Game where White played [moves] and Black ran out of time; closed by a read. After the
 * default 1.e4 the Result is White's win; after LONE_KING, where White has only the king, a draw.
 */
export async function blackRanOut(moves = ["e2e4"], judged = true): Promise<Game2> {
  const game = await start2(1);
  await play2(game, moves);
  if (!judged) await unjudge(game.gameId);
  await age(game.gameId, DAY + MINUTE);
  const read = await events2(game.gameId, game.white);
  expect(read.json.ended).toEqual({ reason: "time", side: "black" });
  return game;
}

/** Marks the Game not judged at its latest entry, as the referee does when it cannot rebuild it (PV67 rule 4). */
export async function unjudge(gameId: string): Promise<void> {
  await runInDurableObject(stub(gameId), (_i, state) => state.storage.sql.exec("UPDATE rules SET state = NULL"));
}

/** Black loses every piece but the king, and White is to move: White out of time draws (time rule). */
export const BLACK_LONE_KING = [
  "b2b3", "e7e6", "c1a3", "c7c5", "a3c5", "d8e7", "c5e7", "d7d6", "e7f8", "g8e7", "f8g7", "e6e5", "g7h8", "f7f6", "h8f6",
  "c8h3", "g1h3", "b8c6", "f6e7", "c6d8", "e7d8", "a7a5", "d8a5", "b7b6", "a5b6", "a8a7", "b6a7", "e8f7", "a7d4", "f7e8",
  "d4e5", "d6d5", "h3f4", "d5d4", "e5d4", "h7h5", "f4h5", "e8d7",
];

/** A 1-day Game where both played [moves], White to move, and White ran out of time; closed by a read. */
export async function whiteRanOut(moves: string[]): Promise<Game2> {
  const game = await start2(1);
  await play2(game, moves);
  await age(game.gameId, DAY + MINUTE);
  const read = await events2(game.gameId, game.black);
  expect(read.json.ended).toEqual({ reason: "time", side: "white" });
  return game;
}

export const timeResult = (seq: number, result: string, ply = 1) => ({ seq, ply, kind: "timeResult", result });
export const LAST = LONE_KING.length;

export const logged = async (gameId: string): Promise<{ day: string; json: string }[]> => {
  const game = await sha256Hex(gameId);
  return runInDurableObject(publicLog(), (_i, state) =>
    state.storage.sql.exec<{ day: string; json: string }>("SELECT day, json FROM entries WHERE game = ?", game).toArray(),
  );
};
export const loggedJson = async (gameId: string): Promise<string | null> => (await logged(gameId))[0]?.json ?? null;
