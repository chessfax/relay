// The chess rules module: protocol/rules/chess.js (chessfax/protocol's, under MIT, held there to its
// vectors and to random Games, PV70), stepped one entry at a time from a stored state.
//
// The state is the first four fields of the canonical FEN, the halfmove clock, and the digests (their
// first 16 hex characters) of the Positions since the last pawn Move or capture: no earlier Position
// can occur again, so those are all that threefold repetition needs.

import { endOf, positionKey, legalMoves, playMove, squareName, startPosition, timeResult } from "../../protocol/rules/chess.js";
import type { Judged, RulesModule, Verdict } from "./index";
import { sha256Hex } from "./sha256";

const FORMAT = 1;

interface State {
  format: typeof FORMAT;
  fen: string;
  halfmove: number;
  digest: string;
  seen: string[];
}

type Position = ReturnType<typeof startPosition>;

const KEY = 16;
const digestOf = (pos: Position): string => sha256Hex(positionKey(pos));

/** The Position a state's FEN fields name. Throws on anything else: the Relay wrote the state itself. */
function positionOf(state: State): Position {
  const [rows, side, castling, ep] = state.fen.split(" ");
  const board: string[] = Array(64).fill("");
  const ranks = rows?.split("/") ?? [];
  if (ranks.length !== 8) throw new Error("a stored FEN has eight ranks");
  ranks.forEach((row, i) => {
    let file = 0;
    for (const c of row) {
      if (/[1-8]/.test(c)) file += Number(c);
      else board[(7 - i) * 8 + file++] = c;
    }
  });
  return {
    board,
    white: side === "w",
    castling: castling === "-" ? "" : castling!,
    ep: ep === "-" ? -1 : (ep!.charCodeAt(0) - 97) + (Number(ep![1]) - 1) * 8,
    halfmove: state.halfmove,
  };
}

function read(text: string): State {
  const state = JSON.parse(text) as State;
  if (state.format !== FORMAT) throw new Error(`a chess state of format ${String(state.format)}`);
  return state;
}

const write = (pos: Position, digest: string, seen: string[]): string =>
  JSON.stringify({ format: FORMAT, fen: positionKey(pos), halfmove: pos.halfmove, digest, seen } satisfies State);

const refuse = (code: "illegal_move" | "wrong_result" | "wrong_hash", extra: Record<string, unknown> = {}): Verdict => ({ ok: false, code, extra });

function judgeMove(state: State, entry: Judged): Verdict {
  const pos = positionOf(state);
  const uci = entry.uci ?? "";
  const move = legalMoves(pos).find(
    (m) => squareName(m.from) === uci.slice(0, 2) && squareName(m.to) === uci.slice(2, 4) && m.promo === (uci[4] ?? ""),
  );
  if (!move || uci.length > 5) return refuse("illegal_move");
  const next = playMove(pos, move).pos;
  const digest = digestOf(next);
  const seen = [...(next.halfmove === 0 ? [] : state.seen), digest.slice(0, KEY)];
  const repeated = seen.filter((key) => key === seen.at(-1)).length >= 3;
  const end = endOf(next, repeated);
  const result = end === null ? null : end === "checkmate" ? (pos.white ? "1-0" : "0-1") : "1/2-1/2";
  if ((entry.end === true) !== (result !== null) || (entry.result !== undefined && entry.result !== result)) {
    return refuse("wrong_result", { result });
  }
  if (entry.hash !== digest) return refuse("wrong_hash", { hash: digest });
  return { ok: true, state: write(next, digest, seen) };
}

export const chess: RulesModule = {
  start() {
    const pos = startPosition();
    const digest = digestOf(pos);
    return write(pos, digest, [digest.slice(0, KEY)]);
  },

  judge(text, entry) {
    const state = read(text);
    if (entry.kind === "move") return judgeMove(state, entry);
    if (entry.kind === "timeResult") {
      const result = timeResult(positionOf(state));
      if (entry.result !== result) return refuse("wrong_result", { result });
    }
    if (entry.hash !== state.digest) return refuse("wrong_hash", { hash: state.digest });
    return { ok: true, state: text };
  },

  timeResult(text) {
    return timeResult(positionOf(read(text)));
  },
};
