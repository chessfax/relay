#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Replays Games written by another rules book through rules/chess.js and stops at the first
// disagreement (rules/README.md "Random Games"). Reads one Game per line on stdin:
//
//   { "by": "python-chess 1.11.2", "seed": "42", "game": 7, "start": "<FEN, optional>",
//     "moves": ["e2e4", ...],
//     "plies": [{ "legal": "a2a3 a2a4 ...", "digest": "<hex>", "halfmove": 0, "result": null,
//                 "onTime": { ... }, "san": "e4" }, ...] }
//
// plies[i] is the Position after i Moves (plies[0] is the start): its legal Moves in UCI, sorted and
// joined by spaces; its digest; its halfmove clock; its Result, or null; when the Result is null, the
// Result if the side to move runs out of time; and, but for the last ply, the SAN of moves[i]. Each
// Game is also replayed whole through replay(), the strict reader the page uses, which must accept
// every Move and end as the last ply does.
//
//   <generator> | node rules/check-games.mjs [--expect <games>]
//
// Prints the Games and Positions checked and how fast, or the first disagreement with the seed and
// the shortest Game that shows it, and then exits 1. With --expect, any other number of Games fails.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { endOf, legalMoves, playMove, positionKey, replay, squareName, squareOf, startPosition, timeResult } from "./chess.js";

/** A FEN as chess.js's Position: { board, white, castling (in KQkq order), ep, halfmove }. */
export function readFen(fen) {
  const fields = fen.split(" ");
  if (fields.length !== 6) throw new Error(`a FEN has six fields: ${fen}`);
  const [rows, side, castling, ep, halfmove] = fields;
  const board = Array(64).fill("");
  const ranks = rows.split("/");
  if (ranks.length !== 8) throw new Error(`a FEN has eight ranks: ${fen}`);
  ranks.forEach((row, i) => {
    let file = 0;
    for (const c of row) {
      if (/[1-8]/.test(c)) file += Number(c);
      else if (/[pnbrqkPNBRQK]/.test(c) && file < 8) board[(7 - i) * 8 + file++] = c;
      else throw new Error(`a FEN rank is eight squares of pieces and digits: ${fen}`);
    }
    if (file !== 8) throw new Error(`a FEN rank is eight squares of pieces and digits: ${fen}`);
  });
  if (!/^[wb]$/.test(side) || !/^(-|K?Q?k?q?)$/.test(castling) || !/^(-|[a-h][36])$/.test(ep) || !/^\d+$/.test(halfmove)) {
    throw new Error(`a FEN's side, castling, en passant and halfmove fields: ${fen}`);
  }
  return {
    board,
    white: side === "w",
    castling: castling === "-" ? "" : castling,
    ep: ep === "-" ? -1 : squareOf(ep),
    halfmove: Number(halfmove),
  };
}

const REASONS = { stalemate: "stalemate", insufficient: "insufficientMaterial", repetition: "repetition", "fifty-move": "fiftyMoveRule" };

/** chess.js's endOf for [pos] as a Result on the wire, or null. */
export function wireResult(end, pos) {
  if (end === null) return null;
  if (end === "checkmate") return { result: pos.white ? "0-1" : "1-0", reason: "checkmate" };
  if (!REASONS[end]) throw new Error(`chess.js gave an end this file does not know: ${end}`);
  return { result: "1/2-1/2", reason: REASONS[end] };
}

/** The Result if the side to move in [pos] runs out of time, as on the wire. */
export function wireTimeResult(pos) {
  const result = timeResult(pos);
  return { result, reason: result === "1/2-1/2" ? "insufficientMaterial" : "time" };
}

export const uci = (m) => squareName(m.from) + squareName(m.to) + m.promo;
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
/** [value] with its object keys sorted, so a generator's key order does not matter. */
const sorted = (value) => (value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])])) : value ?? null);
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** The first disagreement between chess.js and [game], or null. */
export function disagreement(game) {
  if (!Array.isArray(game.moves) || !Array.isArray(game.plies) || game.plies.length !== game.moves.length + 1) {
    return { ply: 0, what: "shape", theirs: "plies has one entry more than moves", ours: `${game.moves?.length} moves, ${game.plies?.length} plies` };
  }
  let pos = game.start ? readFen(game.start) : startPosition();
  const seen = new Map();
  for (let ply = 0; ply < game.plies.length; ply++) {
    const key = positionKey(pos);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const legal = legalMoves(pos);
    const result = wireResult(endOf(pos, seen.get(key) >= 3), pos);
    const ours = { legal: legal.map(uci).sort().join(" "), digest: sha256(key), halfmove: pos.halfmove, result };
    if (result === null) ours.onTime = wireTimeResult(pos);
    const theirs = game.plies[ply];
    for (const what of ["legal", "digest", "halfmove", "result", "onTime"]) {
      if (!same(theirs[what], ours[what])) return { ply, what, theirs: theirs[what] ?? null, ours: ours[what] ?? null };
    }
    if (ply === game.moves.length) {
      const whole = replay(game.moves, game.start ? readFen(game.start) : startPosition());
      if (whole.error) return { ply: whole.error.ply - 1, what: "replay() refuses a Move", theirs: whole.error.move, ours: null };
      const end = wireResult(whole.end, whole.plies.at(-1).pos);
      if (!same(end, result)) return { ply, what: "replay()'s end", theirs: result, ours: end };
      for (let i = 0; i < game.moves.length; i++) {
        const san = whole.plies[i + 1].san;
        if (game.plies[i].san !== san) return { ply: i, what: `the SAN of ${game.moves[i]}`, theirs: game.plies[i].san ?? null, ours: san, move: game.moves[i] };
      }
      return null;
    }
    if (result !== null) return { ply, what: "a Move after the Result", theirs: game.moves[ply], ours: result, move: game.moves[ply] };
    const move = legal.find((m) => uci(m) === game.moves[ply]);
    if (!move) return { ply, what: "a Move outside the legal Moves", theirs: game.moves[ply], ours: ours.legal, move: game.moves[ply] };
    pos = playMove(pos, move).pos;
  }
  return null;
}

/** For each line of [lines], the Game it holds; stops at the first disagreement. */
export async function check(lines, expect, log = console.log) {
  const began = performance.now();
  let games = 0, positions = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let game, found;
    try {
      game = JSON.parse(line);
      found = disagreement(game);
    } catch (e) {
      log(`check-games: line ${games + 1} (game ${game?.game} of seed ${game?.seed}) threw: ${e.stack ?? e}`);
      return false;
    }
    if (found) {
      const shortest = { start: game.start, moves: game.moves.slice(0, found.ply) };
      if (found.move) shortest.then = found.move;
      log(`check-games: chess.js disagrees with ${game.by} on game ${game.game} of seed ${game.seed}, ` +
        `after ${found.ply} Moves, on ${found.what}`);
      log(`  ${game.by}: ${JSON.stringify(found.theirs)}`);
      log(`  chess.js: ${JSON.stringify(found.ours)}`);
      log(`  the shortest Game that shows it: ${JSON.stringify(shortest)}`);
      return false;
    }
    games++;
    positions += game.plies.length;
  }
  const seconds = (performance.now() - began) / 1000;
  log(`check-games: chess.js agrees on ${games} Games and ${positions} Positions ` +
    `(${seconds.toFixed(1)} s, ${Math.round(games / seconds)} Games/s)`);
  if (expect !== undefined && games !== expect) {
    log(`check-games: expected ${expect} Games, got ${games}: the generator stopped early`);
    return false;
  }
  return games > 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--expect");
  const expect = at < 0 ? undefined : Number(process.argv[at + 1]);
  if (expect !== undefined && !Number.isInteger(expect)) throw new Error("--expect takes a number of Games");
  process.exit((await check(createInterface({ input: process.stdin, crlfDelay: Infinity }), expect)) ? 0 : 1);
}
