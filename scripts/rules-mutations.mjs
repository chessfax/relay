#!/usr/bin/env node
// Plants one bug at a time in a copy of public/chess.js and runs scripts/rules-conformance.mjs
// against each copy: a planted bug the vectors do not catch is a hole in the suite.
//
//   node scripts/rules-mutations.mjs
//
// Each bug replaces one line's text, found exactly once in chess.js. Prints caught or NOT CAUGHT per
// bug and exits non-zero if any bug is not caught, if its text is not found exactly once, or if the
// unchanged copy fails. Not run in CI: it takes a few minutes.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = readFileSync(join(ROOT, "public", "chess.js"), "utf8");
const RUNNER = join(ROOT, "scripts", "rules-conformance.mjs");

const BUGS = [
  ["castling rights kept after a rook is captured on its corner",
    "for (const sq of [move.from, move.to]) for (const right", "for (const sq of [move.from]) for (const right"],
  ["the FEN fields leave out castling rights",
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;',
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} - ${ep < 0 ? "-" : squareName(ep)}`;'],
  ["the FEN fields leave out the side to move",
    'return `${ranks.join("/")} ${pos.white ? "w" : "b"} ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;',
    'return `${ranks.join("/")} w ${pos.castling || "-"} ${ep < 0 ? "-" : squareName(ep)}`;'],
  ["the 50-move rule is tested before repetition",
    'if (repeated) return "repetition";', 'if (pos.halfmove >= 100) return "fifty-move"; if (repeated) return "repetition";'],
  ["the 50-move rule only at exactly 100",
    'if (pos.halfmove >= 100) return "fifty-move";', 'if (pos.halfmove === 100) return "fifty-move";'],
  ["king and knight against king and knight is a draw",
    'if (rest.length === 1) return "BN".includes(kind(rest[0]));',
    'if (rest.length === 1 || (rest.length === 2 && rest.every((p) => kind(p) === "N") && isWhite(rest[0]) !== isWhite(rest[1]))) return rest.every((p) => "BN".includes(kind(p)));'],
  ["castling SAN returned before its check suffix",
    'text = move.to > move.from ? "O-O" : "O-O-O";', 'return move.to > move.from ? "O-O" : "O-O-O";'],
  ["a promotion that mates is written with +",
    'if (inCheck(after)) text += legalMoves(after).length ? "+" : "#";',
    'if (inCheck(after)) text += legalMoves(after).length || move.promo ? "+" : "#";'],
  ["en passant that gives check has no suffix",
    'if (inCheck(after)) text += legalMoves(after).length ? "+" : "#";',
    'if (inCheck(after) && !(kind(piece) === "P" && move.to === pos.ep)) text += legalMoves(after).length ? "+" : "#";'],
  ["Moves accepted after a Result",
    "const legal = end ? [] : legalMoves(pos);", "const legal = legalMoves(pos);"],
  ["castling through an attacked square",
    "if (empty.some((s) => board[s]) || safe.some((s) => attacked(board, s, !white))) continue;",
    "if (empty.some((s) => board[s]) || attacked(board, safe[1], !white)) continue;"],
  ["castling out of check",
    "if (from !== home || attacked(board, home, !white)) return;", "if (from !== home) return;"],
  ["queenside castling refused when b1 is attacked",
    '[white ? "Q" : "q", home - 4, [home - 1, home - 2, home - 3], [home - 1, home - 2]],',
    '[white ? "Q" : "q", home - 4, [home - 1, home - 2, home - 3], [home - 1, home - 2, home - 3]],'],
  ["castling rights kept after a king Move",
    'const lost = { 0: "Q", 4: "KQ", 7: "K", 56: "q", 60: "kq", 63: "k" };', 'const lost = { 0: "Q", 4: "", 7: "K", 56: "q", 60: "", 63: "k" };'],
  ["bishops on both colours are insufficient material",
    "return shades.size === 1;", "return true;"],
  ["stalemate reported as checkmate",
    'if (!legalMoves(pos).length) return inCheck(pos) ? "checkmate" : "stalemate";', 'if (!legalMoves(pos).length) return "checkmate";'],
  ["en passant SAN without x",
    "const capture = Boolean(pos.board[move.to]) || (kind(piece) === \"P\" && move.to === pos.ep);", "const capture = Boolean(pos.board[move.to]);"],
  ["the halfmove clock not reset by a capture",
    'const halfmove = kind(piece) === "P" || captured ? 0 : pos.halfmove + 1;', 'const halfmove = kind(piece) === "P" ? 0 : pos.halfmove + 1;'],
  ["the FEN fields keep an en passant square with no legal capture",
    'legalMoves(pos).some((m) => m.to === pos.ep && kind(pos.board[m.from]) === "P") ? pos.ep : -1);',
    'true ? pos.ep : -1);'],
  ["a lone king wins on time",
    'if (left.length === 1) return "1/2-1/2";', 'if (left.length === 0) return "1/2-1/2";'],
  ["a king and knight draw on time",
    'if (left.length === 1) return "1/2-1/2";', 'if (left.length <= 2) return "1/2-1/2";'],
  ["promotion to a queen only",
    'if (Math.floor(to / 8) === last) for (const promo of "qrbn")', 'if (Math.floor(to / 8) === last) for (const promo of "q")'],
  ["SAN disambiguates by rank before file",
    "if (!rivals.some((m) => m.from % 8 === move.from % 8)) from = name[0];",
    "if (!rivals.some((m) => Math.floor(m.from / 8) === Math.floor(move.from / 8))) from = name[1];"],
  ["a promotion letter accepted on a Move that is no promotion",
    'm.promo === (text[4] ?? ""))', '(m.promo === (text[4] ?? "") || !m.promo))'],
];

const work = mkdtempSync(join(tmpdir(), "rules-mutations-"));

function run(name, source) {
  const path = join(work, `${String(run.n = (run.n ?? 0) + 1).padStart(2, "0")}.mjs`);
  writeFileSync(path, source);
  return new Promise((done) => {
    const child = spawn(process.execPath, [RUNNER, path], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ name, code, first: out.split("\n").find((l) => l.includes(" | ")) ?? "" }));
  });
}

let bad = 0;
const jobs = [() => run("unchanged", SOURCE)];
for (const [name, find, replace] of BUGS) {
  const found = SOURCE.split(find).length - 1;
  if (found !== 1) {
    console.log(`TEXT NOT FOUND ONCE (${found}): ${name}`);
    bad++;
    continue;
  }
  jobs.push(() => run(name, SOURCE.replace(find, replace)));
}

const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, async () => {
  while (next < jobs.length) results.push(await jobs[next++]());
}));
rmSync(work, { recursive: true, force: true });

const control = results.find((r) => r.name === "unchanged");
if (control.code !== 0) {
  console.log(`the unchanged chess.js fails the vectors: ${control.first}`);
  bad++;
}
let caught = 0;
for (const [name] of BUGS) {
  const r = results.find((x) => x.name === name);
  if (!r) continue;
  if (r.code !== 0) {
    caught++;
    console.log(`caught: ${name}\n    ${r.first}`);
  } else {
    bad++;
    console.log(`NOT CAUGHT: ${name}`);
  }
}
console.log(`rules-mutations: ${caught} of ${BUGS.length} planted bugs caught`);
process.exit(bad ? 1 : 0);
