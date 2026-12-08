// The chess rules module stepped one entry at a time from its stored state, the way the referee runs
// it: every Game of games.json from the start Position, and every case of referee-v3.1.json. The page's
// replay() is held to the same vectors in chessfax/protocol (scripts/rules-vectors.mjs); this holds the stepped path.
import { describe, expect, it } from "vitest";
import gamesText from "../../protocol/vectors/games.json?raw";
import refereeText from "../../protocol/vectors/referee-v3.1.json?raw";
import { sha256Hex } from "../../src/rules/sha256";
import { RULES, type Judged } from "../../src/rules";

const chess = RULES.chess;
const games = JSON.parse(gamesText).cases as { name: string; start?: string; events?: unknown[]; moves: string[]; digests: string[]; result: { result: string } | null }[];
const referee = JSON.parse(refereeText).cases as {
  name: string;
  entries: (Judged & { seq: number })[];
  append: Judged;
  expect: { status: number; error?: Record<string, unknown> };
}[];

/** The state after [entries], each judged in turn and stored as text, as the Relay stores it. */
function stateAfter(entries: Judged[]): string {
  let state = chess.start();
  for (const [i, entry] of entries.entries()) {
    const verdict = chess.judge(state, entry);
    if (!verdict.ok) throw new Error(`entry ${i + 1} refused: ${verdict.code} ${JSON.stringify(verdict.extra)}`);
    state = String(JSON.parse(JSON.stringify(verdict.state)));
  }
  return state;
}

describe("the chess module, stepped", () => {
  it("hashes as SHA-256 does", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -")).toBe("05bd4852088c5cfdb74e9b435432b63d6699f8e7502ddb7f44235aa0b1953c6c");
  });

  for (const game of games.filter((g) => !g.start && !g.events)) {
    it(`accepts every Move of ${game.name} with its digest and Result, and nothing else at the end`, () => {
      const entries: Judged[] = game.moves.map((uci, i) => {
        const last = i === game.moves.length - 1 && game.result !== null;
        return { kind: "move", side: i % 2 === 0 ? "white" : "black", uci, hash: game.digests[i]!, ...(last ? { end: true, result: game.result!.result } : {}) };
      });
      const before = stateAfter(entries.slice(0, -1));
      const last = entries.at(-1)!;
      expect(chess.judge(before, last).ok).toBe(true);
      const silent = { ...last };
      delete silent.end;
      delete silent.result;
      expect(chess.judge(before, silent)).toEqual(game.result ? { ok: false, code: "wrong_result", extra: { result: game.result.result } } : expect.objectContaining({ ok: true }));
    });
  }

  for (const c of referee) {
    it(`answers ${c.name} as the vector says`, () => {
      const verdict = chess.judge(stateAfter(c.entries), c.append);
      if (c.expect.status === 201) expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
      else {
        const { code, ...extra } = c.expect.error!;
        expect(verdict).toEqual({ ok: false, code, extra });
      }
    });
  }

  it("refuses a state of another format rather than guess", () => {
    expect(() => chess.judge(JSON.stringify({ format: 0 }), { kind: "resign", side: "white", hash: "0".repeat(64) })).toThrow();
  });
});
