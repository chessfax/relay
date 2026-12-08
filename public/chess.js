// SPDX-License-Identifier: MIT
// The chess rules of ChessFax in JavaScript (rules/README.md): legal Moves, SAN, the Position key the
// digest is taken of, the Result rules and the time rule of vectors/README.md. The Relay's referee and
// its page both run this file. A square is rank * 8 + file (a1 = 0, h8 = 63); a piece is one letter,
// upper case for White ("PNBRQK"), lower case for Black.

const KNIGHT = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const KING = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]];

export const isWhite = (piece) => piece === piece.toUpperCase();
export const kind = (piece) => piece.toUpperCase();
export const squareName = (sq) => "abcdefgh"[sq % 8] + (Math.floor(sq / 8) + 1);
export const squareOf = (name) => (name.charCodeAt(0) - 97) + (Number(name[1]) - 1) * 8;

export function startPosition() {
  const board = Array(64).fill("");
  [..."RNBQKBNR"].forEach((p, f) => {
    board[f] = p;
    board[8 + f] = "P";
    board[48 + f] = "p";
    board[56 + f] = p.toLowerCase();
  });
  return { board, white: true, castling: "KQkq", ep: -1, halfmove: 0 };
}

const at = (board, file, rank) => (file >= 0 && file < 8 && rank >= 0 && rank < 8 ? board[rank * 8 + file] : null);

/** Whether [sq] is attacked by White ([byWhite]) or Black. */
export function attacked(board, sq, byWhite) {
  const f = sq % 8, r = Math.floor(sq / 8);
  const ours = (p) => p && isWhite(p) === byWhite;
  for (const [df, dr] of KNIGHT) {
    const p = at(board, f + df, r + dr);
    if (ours(p) && kind(p) === "N") return true;
  }
  for (const df of [-1, 1]) {
    const p = at(board, f + df, r + (byWhite ? -1 : 1));
    if (ours(p) && kind(p) === "P") return true;
  }
  for (const [df, dr] of KING) {
    const p = at(board, f + df, r + dr);
    if (ours(p) && kind(p) === "K") return true;
  }
  for (const [dirs, sliders] of [[DIAGONAL, "BQ"], [STRAIGHT, "RQ"]]) {
    for (const [df, dr] of dirs) {
      for (let x = f + df, y = r + dr; x >= 0 && x < 8 && y >= 0 && y < 8; x += df, y += dr) {
        const p = board[y * 8 + x];
        if (!p) continue;
        if (ours(p) && sliders.includes(kind(p))) return true;
        break;
      }
    }
  }
  return false;
}

export function inCheck(pos, white = pos.white) {
  const king = pos.board.indexOf(white ? "K" : "k");
  return king >= 0 && attacked(pos.board, king, !white);
}

function pseudoMoves(pos) {
  const { board, white } = pos;
  const moves = [];
  const mine = (p) => p && isWhite(p) === white;
  for (let from = 0; from < 64; from++) {
    const piece = board[from];
    if (!mine(piece)) continue;
    const f = from % 8, r = Math.floor(from / 8);
    const add = (to) => moves.push({ from, to, promo: "" });
    const type = kind(piece);
    if (type === "P") {
      const dir = white ? 1 : -1, last = white ? 7 : 0, home = white ? 1 : 6;
      const push = (to) => {
        if (Math.floor(to / 8) === last) for (const promo of "qrbn") moves.push({ from, to, promo });
        else add(to);
      };
      const one = from + 8 * dir;
      if (!board[one]) {
        push(one);
        if (r === home && !board[one + 8 * dir]) add(one + 8 * dir);
      }
      for (const df of [-1, 1]) {
        if (f + df < 0 || f + df > 7) continue;
        const to = one + df;
        if ((board[to] && !mine(board[to])) || to === pos.ep) push(to);
      }
    } else if (type === "N" || type === "K") {
      for (const [df, dr] of type === "N" ? KNIGHT : KING) {
        const p = at(board, f + df, r + dr);
        if (p !== null && !mine(p)) add((r + dr) * 8 + f + df);
      }
      if (type === "K") castles(pos, from, moves);
    } else {
      const dirs = type === "B" ? DIAGONAL : type === "R" ? STRAIGHT : [...DIAGONAL, ...STRAIGHT];
      for (const [df, dr] of dirs) {
        for (let x = f + df, y = r + dr; x >= 0 && x < 8 && y >= 0 && y < 8; x += df, y += dr) {
          const p = board[y * 8 + x];
          if (mine(p)) break;
          add(y * 8 + x);
          if (p) break;
        }
      }
    }
  }
  return moves;
}

function castles(pos, from, moves) {
  const { board, white, castling } = pos;
  const home = white ? 4 : 60;
  if (from !== home || attacked(board, home, !white)) return;
  const sides = [
    [white ? "K" : "k", home + 3, [home + 1, home + 2], [home + 1, home + 2]],
    [white ? "Q" : "q", home - 4, [home - 1, home - 2, home - 3], [home - 1, home - 2]],
  ];
  for (const [right, rook, empty, safe] of sides) {
    if (!castling.includes(right) || board[rook] !== (white ? "R" : "r")) continue;
    if (empty.some((s) => board[s]) || safe.some((s) => attacked(board, s, !white))) continue;
    moves.push({ from, to: safe[1], promo: "" });
  }
}

/** [move] played on [pos] with no legality check; the new Position and the piece it captured. */
export function playMove(pos, move) {
  const board = pos.board.slice();
  const piece = board[move.from];
  let captured = board[move.to];
  if (kind(piece) === "P" && move.to === pos.ep && !captured) {
    const victim = move.to + (pos.white ? -8 : 8);
    captured = board[victim];
    board[victim] = "";
  }
  if (kind(piece) === "K" && Math.abs(move.to - move.from) === 2) {
    const [rookFrom, rookTo] = move.to > move.from ? [move.from + 3, move.from + 1] : [move.from - 4, move.from - 1];
    board[rookTo] = board[rookFrom];
    board[rookFrom] = "";
  }
  board[move.to] = move.promo ? (pos.white ? move.promo.toUpperCase() : move.promo) : piece;
  board[move.from] = "";
  const lost = { 0: "Q", 4: "KQ", 7: "K", 56: "q", 60: "kq", 63: "k" };
  let castling = pos.castling;
  for (const sq of [move.from, move.to]) for (const right of lost[sq] ?? "") castling = castling.replace(right, "");
  const ep = kind(piece) === "P" && Math.abs(move.to - move.from) === 16 ? (move.from + move.to) / 2 : -1;
  const halfmove = kind(piece) === "P" || captured ? 0 : pos.halfmove + 1;
  return { pos: { board, white: !pos.white, castling, ep, halfmove }, captured };
}

export function legalMoves(pos) {
  return pseudoMoves(pos).filter((m) => !inCheck(playMove(pos, m).pos, pos.white));
}

function san(pos, move, legal, after) {
  const piece = pos.board[move.from];
  let text;
  if (kind(piece) === "K" && Math.abs(move.to - move.from) === 2) {
    text = move.to > move.from ? "O-O" : "O-O-O";
  } else {
    const capture = Boolean(pos.board[move.to]) || (kind(piece) === "P" && move.to === pos.ep);
    if (kind(piece) === "P") {
      text = (capture ? squareName(move.from)[0] + "x" : "") + squareName(move.to);
      if (move.promo) text += "=" + move.promo.toUpperCase();
    } else {
      const rivals = legal.filter((m) => m.to === move.to && m.from !== move.from && pos.board[m.from] === piece);
      let from = "";
      if (rivals.length) {
        const name = squareName(move.from);
        if (!rivals.some((m) => m.from % 8 === move.from % 8)) from = name[0];
        else if (!rivals.some((m) => Math.floor(m.from / 8) === Math.floor(move.from / 8))) from = name[1];
        else from = name;
      }
      text = kind(piece) + from + (capture ? "x" : "") + squareName(move.to);
    }
  }
  if (inCheck(after)) text += legalMoves(after).length ? "+" : "#";
  return text;
}

/** [pos]'s en passant square if a pawn can take there, else -1. */
const playableEp = (pos) => (pos.ep >= 0 && legalMoves(pos).some((m) => m.to === pos.ep && kind(pos.board[m.from]) === "P") ? pos.ep : -1);

/**
 * A Position as the first four fields of its FEN (placement, side to move, castling, en passant), with
 * the en passant square only when a pawn can take there: the same Position reached by any Move order
 * gives the same key. Opening names are looked up by it (decision log PV61); a Position repeats
 * when it repeats, and the digest is its SHA-256 (protocol.md).
 */
export function positionKey(pos) {
  const ranks = [];
  for (let r = 7; r >= 0; r--) {
    let row = "", empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = pos.board[r * 8 + f];
      if (!p) empty++;
      else {
        if (empty) row += empty;
        row += p;
        empty = 0;
      }
    }
    ranks.push(row + (empty || ""));
  }
  const ep = playableEp(pos);
  return `${ranks.join("/")} ${pos.white ? "w" : "b"} ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;
}

/** The legal Move on [pos] whose SAN is [text] (check marks ignored), or undefined. */
export function moveOfSan(pos, text) {
  const want = text.replace(/[+#]$/, "");
  const legal = legalMoves(pos);
  return legal.find((m) => san(pos, m, legal, playMove(pos, m).pos).replace(/[+#]$/, "") === want);
}

function insufficient(board) {
  const rest = board.filter((p) => p && kind(p) !== "K");
  if (rest.length === 0) return true;
  if (rest.length === 1) return "BN".includes(kind(rest[0]));
  if (rest.every((p) => kind(p) === "B")) {
    const shades = new Set();
    board.forEach((p, sq) => p && kind(p) === "B" && shades.add((sq % 8 + Math.floor(sq / 8)) % 2));
    return shades.size === 1;
  }
  return false;
}

/** How [pos] stands after a Move: "checkmate", "stalemate", "insufficient", "repetition", "fifty-move" or null. */
export function endOf(pos, repeated) {
  if (!legalMoves(pos).length) return inCheck(pos) ? "checkmate" : "stalemate";
  if (insufficient(pos.board)) return "insufficient";
  if (repeated) return "repetition";
  if (pos.halfmove >= 100) return "fifty-move";
  return null;
}

/** The Result, as on the wire, when the side to move in [pos] runs out of time: a lone king can only draw. */
export function timeResult(pos) {
  const winner = pos.white ? "b" : "w";
  const left = pos.board.filter((p) => p && (isWhite(p) ? "w" : "b") === winner);
  if (left.length === 1) return "1/2-1/2";
  return pos.white ? "0-1" : "1-0";
}

/**
 * Replays [uci] Moves from [start], the start Position unless given. Each ply carries its Position
 * after the Move, the Move's squares, its SAN, the piece it captured and `end`, how the Game stands
 * after it (see endOf). A Game is over once `end` is set: the replay stops at the first Move that is
 * not legal or that comes after the end, and reports it in `error`. `end` is the last ply's, or null
 * when there is an error.
 */
export function replay(uci, start = startPosition()) {
  let pos = start;
  const seen = new Map([[positionKey(pos), 1]]);
  let end = endOf(pos, false);
  const plies = [{ pos, from: -1, to: -1, san: "", captured: "", end }];
  let error = null;
  for (const [i, text] of uci.entries()) {
    const legal = end ? [] : legalMoves(pos);
    const move = /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(text)
      ? legal.find((m) => squareName(m.from) === text.slice(0, 2) && squareName(m.to) === text.slice(2, 4) && m.promo === (text[4] ?? ""))
      : undefined;
    if (!move) {
      error = { ply: i + 1, move: text };
      break;
    }
    const next = playMove(pos, move);
    pos = next.pos;
    const key = positionKey(pos);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    end = endOf(pos, seen.get(key) >= 3);
    plies.push({ pos, from: move.from, to: move.to, san: san(plies.at(-1).pos, move, legal, pos), captured: next.captured, end });
  }
  return { plies, error, end: error ? null : end };
}
