#!/usr/bin/env node
// Holds the page's chess rules (public/chess.js) to the rules conformance vectors in protocol/vectors
// (protocol/vectors/README.md).
//
//   node scripts/rules-conformance.mjs [chess.js]
//
// The optional argument names another copy of chess.js (scripts/rules-mutations.mjs uses it). Prints
// one line per disagreement and the checks passed, failed and skipped per file, and exits non-zero on
// any failure, on a file manifest.json does not vouch for, or on skips other than those in SKIPS.
//
// chess.js keeps no fullmove number, so a canonical FEN is compared on its first five fields. The FEN
// reader, the canonical FEN writer and the digest live here, not in chess.js.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHESS = resolve(process.argv[2] ?? join(ROOT, "public", "chess.js"));
const { replay, legalMoves, playMove, kind, squareName, squareOf } = await import(pathToFileURL(CHESS).href);
const VECTORS = join(ROOT, "protocol", "vectors");

const FORMAT = 2;
const REQUIRED = {
  "perft.json": ["name", "fen", "counts"],
  "moves.json": ["name", "fen", "canonicalFen", "digest", "moves"],
  "results.json": ["name", "fen", "result"],
  "games.json": ["name", "moves", "san", "fens", "digests", "result"],
  "refusals.json": ["name"],
};

// What chess.js cannot compute, by file and reason, and how many vector values each covers. The page
// replays Moves only: it has no time rule, no resignation or draw offer, and reads no FEN. Any other
// skip, or another count, fails the run.
const SKIPS = {
  "results.json": { "the time rule (sideToMoveRunsOut)": 13 },
  "games.json": { "a Result given by a Game Event other than a Move": 9 },
  "refusals.json": {
    "a refused Game Event other than a Move, or after one": 18,
    "a stated Result in a Game with a Game Event other than a Move": 1,
    "a FEN (the page reads none)": 22,
  },
};

const tally = {};
const disagreements = [];
const show = (value) => JSON.stringify(value ?? null);
const count = (file) => (tally[file] ??= { passed: 0, failed: 0, skipped: {} });

function check(file, name, where, what, expected, got) {
  const t = count(file);
  if (JSON.stringify(expected) === JSON.stringify(got)) t.passed++;
  else {
    t.failed++;
    disagreements.push(`${file} | ${name} | ${where} | ${what}: expected ${show(expected)}, got ${show(got)}`);
  }
}

function skip(file, reason) {
  const s = count(file).skipped;
  s[reason] = (s[reason] ?? 0) + 1;
}

const manifest = JSON.parse(await readFile(join(VECTORS, "manifest.json"), "utf8"));
check("manifest.json", "format", "manifest.json", "format", FORMAT, manifest.format);
check("manifest.json", "files", "manifest.json", "the rules files", Object.keys(REQUIRED).sort(), Object.keys(manifest.files ?? {}).sort());

/** A rules file's cases, once manifest.json vouches for its bytes and count and every case has its fields. */
async function vectors(file) {
  const bytes = await readFile(join(VECTORS, file));
  const entry = manifest.files?.[file] ?? {};
  check("manifest.json", file, file, "SHA-256", entry.sha256, createHash("sha256").update(bytes).digest("hex"));
  let cases = [];
  try {
    cases = JSON.parse(bytes.toString("utf8")).cases ?? [];
  } catch (e) {
    check("manifest.json", file, file, "parses", true, e.message);
  }
  check("manifest.json", file, file, "number of cases", entry.cases, cases.length);
  for (const c of cases) check("manifest.json", file, c.name, "required fields", [], REQUIRED[file].filter((f) => !(f in c)));
  return cases;
}

/** A FEN as chess.js's Position: { board, white, castling (in KQkq order), ep, halfmove }. */
function readFen(fen) {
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

/** The canonical FEN's first five fields: en passant only when chess.js has a legal pawn capture onto it. */
function canonicalFen(pos) {
  const rows = [];
  for (let rank = 7; rank >= 0; rank--) {
    let row = "";
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const piece = pos.board[rank * 8 + file];
      if (!piece) empty++;
      else {
        row += (empty || "") + piece;
        empty = 0;
      }
    }
    rows.push(row + (empty || ""));
  }
  const ep = pos.ep >= 0 && legalMoves(pos).some((m) => m.to === pos.ep && kind(pos.board[m.from]) === "P") ? squareName(pos.ep) : "-";
  return [rows.join("/"), pos.white ? "w" : "b", pos.castling || "-", ep, pos.halfmove].join(" ");
}

const firstFields = (fen, n) => fen.split(" ").slice(0, n).join(" ");
const digest = (fen) => createHash("sha256").update(firstFields(fen, 4), "utf8").digest("hex");
const uci = (m) => squareName(m.from) + squareName(m.to) + m.promo;
const start = (c) => (c.start ? readFen(c.start) : undefined);
const onlyMoves = (events) => events.every((e) => typeof e === "string");

/** chess.js's `end` for [pos] as a Result on the wire, or null. */
function result(end, pos) {
  if (end === null) return null;
  if (end === "checkmate") return { result: pos.white ? "0-1" : "1-0", reason: "checkmate" };
  const reason = { stalemate: "stalemate", insufficient: "insufficientMaterial", repetition: "repetition", "fifty-move": "fiftyMoveRule" }[end];
  if (!reason) throw new Error(`chess.js gave an end the runner does not know: ${end}`);
  return { result: "1/2-1/2", reason };
}

/** Perft counts for depths 1..[depth], one walk: a node's legal Moves count at its depth. */
function perft(pos, depth) {
  const counts = Array(depth).fill(0);
  const walk = (p, level) => {
    const legal = legalMoves(p);
    counts[level] += legal.length;
    if (level + 1 < depth) for (const m of legal) walk(playMove(p, m).pos, level + 1);
  };
  walk(pos, 0);
  return counts;
}

for (const c of await vectors("perft.json")) {
  const got = perft(readFen(c.fen), c.counts.length);
  c.counts.forEach((n, i) => check("perft.json", c.name, `fen ${c.fen}`, `perft ${i + 1}`, n, got[i]));
}

for (const c of await vectors("moves.json")) {
  const where = `fen ${c.fen}`;
  const pos = readFen(c.fen);
  const legal = legalMoves(pos).map(uci).sort();
  check("moves.json", c.name, where, "legal Moves", Object.keys(c.moves).sort(), legal);
  for (const [move, san] of Object.entries(c.moves)) {
    if (legal.includes(move)) check("moves.json", c.name, where, `SAN of ${move}`, san, replay([move], pos).plies[1].san);
  }
  const fen = canonicalFen(pos);
  check("moves.json", c.name, where, "canonical FEN (five fields)", firstFields(c.canonicalFen, 5), fen);
  check("moves.json", c.name, where, "digest", c.digest, digest(fen));
}

for (const c of await vectors("results.json")) {
  const pos = readFen(c.fen);
  check("results.json", c.name, `fen ${c.fen}`, "Result", c.result, result(replay([], pos).end, pos));
  if ("sideToMoveRunsOut" in c) skip("results.json", "the time rule (sideToMoveRunsOut)");
}

for (const c of await vectors("games.json")) {
  const where = `start ${c.start ?? "the start Position"}`;
  const events = c.events ?? c.moves;
  const game = replay(c.moves, start(c));
  check("games.json", c.name, where, "replay error", null, game.error);
  c.moves.forEach((move, i) => {
    const ply = game.plies[i + 1];
    const at = `ply ${i + 1} (${move})`;
    check("games.json", c.name, where, `SAN at ${at}`, c.san[i], ply?.san ?? null);
    const fen = ply ? canonicalFen(ply.pos) : null;
    check("games.json", c.name, where, `canonical FEN (five fields) at ${at}`, firstFields(c.fens[i], 5), fen);
    check("games.json", c.name, where, `digest at ${at}`, c.digests[i], fen && digest(fen));
    const last = i === c.moves.length - 1 && typeof events.at(-1) === "string";
    if (!last) check("games.json", c.name, where, `no Result at ${at}`, null, ply ? result(ply.end, ply.pos) : null);
  });
  if (typeof events.at(-1) === "string") check("games.json", c.name, where, "Result", c.result, result(game.end, game.plies.at(-1).pos));
  else skip("games.json", "a Result given by a Game Event other than a Move");
}

for (const c of await vectors("refusals.json")) {
  if ("fen" in c) {
    skip("refusals.json", "a FEN (the page reads none)");
    continue;
  }
  const where = `start ${c.start ?? "the start Position"}`;
  if ("refused" in c) {
    if (!onlyMoves([...c.events, c.refused])) {
      skip("refusals.json", "a refused Game Event other than a Move, or after one");
      continue;
    }
    const game = replay([...c.events, c.refused], start(c));
    check("refusals.json", c.name, where, `${c.refused} refused`, { ply: c.events.length + 1, move: c.refused }, game.error);
    continue;
  }
  if (!onlyMoves(c.events)) {
    skip("refusals.json", "a stated Result in a Game with a Game Event other than a Move");
    continue;
  }
  const game = replay(c.events, start(c));
  const got = result(game.end, game.plies.at(-1).pos);
  check("refusals.json", c.name, where, "Result", c.result, got);
  check("refusals.json", c.name, where, "the stated Result is refused", false, JSON.stringify(got) === JSON.stringify(c.claimed));
}

for (const [file, reasons] of Object.entries(SKIPS)) check("skips", file, "SKIPS", "skipped values", reasons, count(file).skipped);
for (const file of Object.keys(tally)) if (!SKIPS[file] && Object.keys(tally[file].skipped).length) check("skips", file, "SKIPS", "skipped values", {}, tally[file].skipped);

for (const line of disagreements) console.log(line);
let failed = 0;
for (const [file, t] of Object.entries(tally)) {
  const skipped = Object.values(t.skipped).reduce((a, b) => a + b, 0);
  console.log(`rules-conformance: ${file}: ${t.passed} passed, ${t.failed} failed, ${skipped} skipped`);
  failed += t.failed;
}
if (failed) {
  console.error(`rules-conformance: ${failed} checks failed`);
  process.exit(1);
}
console.log("rules-conformance: chess.js agrees with every vector it can compute");
