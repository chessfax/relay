#!/usr/bin/env node
// Builds public/openings.json, the opening names the page shows, from Lichess's chess-openings list
// (https://github.com/lichess-org/chess-openings, CC0-1.0) at a pinned commit (decision log PV61).
//
//   node scripts/openings.mjs            download a.tsv..e.tsv at COMMIT and write public/openings.json
//   node scripts/openings.mjs --check    download them again and fail unless the committed file is what they give
//   node scripts/openings.mjs --from DIR read a.tsv..e.tsv from DIR instead of downloading (with or without --check)
//
// Each line of the list (eco, name, pgn) is replayed with the page's own rules (public/chess.js), and
// its last Position is kept under its key (chess.js positionKey) with the line's name; a Position a
// line only passes through takes the name of the last named Position before it on that line. Names are
// kept as the list spells them. The file holds the names once, then [key, name index] pairs, so the page looks a Position up
// without replaying the list.

import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public", "openings.json");
const REPO = "lichess-org/chess-openings";
export const COMMIT = "48a8c0e733facfdc9a3723fe882e51ec28014074";
const FILES = ["a", "b", "c", "d", "e"].map((x) => `${x}.tsv`);

const { startPosition, playMove, moveOfSan, positionKey } = await import(join(ROOT, "public", "chess.js"));

async function download(name) {
  const url = `https://raw.githubusercontent.com/${REPO}/${COMMIT}/${name}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url} answered ${r.status}`);
      return await r.text();
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
}

/** The list's lines as {eco, name, sans}. */
export function parseTsv(text) {
  const [header, ...rows] = text.split("\n").filter(Boolean);
  if (header !== "eco\tname\tpgn") throw new Error(`unexpected header ${JSON.stringify(header)}`);
  return rows.map((row) => {
    const [eco, name, pgn] = row.split("\t");
    return { eco, name, sans: pgn.replace(/\d+\.(\.\.)?/g, " ").split(/\s+/).filter(Boolean) };
  });
}

export function build(lines) {
  const names = [];
  const index = new Map();
  const named = new Map(); // a line's last Position: the list's own name for it
  const passed = new Map(); // a Position a line goes through on the way: the name of the last named Position before it
  const nameIndex = (name) => (index.has(name) ? index.get(name) : index.set(name, names.push(name) - 1).get(name));
  const walks = lines.map(({ name, sans }) => {
    let pos = startPosition();
    const keys = [];
    for (const [k, s] of sans.entries()) {
      const move = moveOfSan(pos, s);
      if (!move) throw new Error(`${name}: ${s} is not legal after ${sans.slice(0, k).join(" ")}`);
      pos = playMove(pos, move).pos;
      keys.push(positionKey(pos));
    }
    // The list names each Position once; if a later line repeats one, the first name stays.
    if (!named.has(keys.at(-1))) named.set(keys.at(-1), nameIndex(name));
    return keys;
  });
  for (const keys of walks) {
    let last = null;
    for (const key of keys) {
      if (named.has(key)) last = named.get(key);
      else if (last !== null && !passed.has(key)) passed.set(key, last);
    }
  }
  return {
    source: `https://github.com/${REPO}/tree/${COMMIT}`,
    licence: "CC0-1.0",
    names,
    positions: [...named, ...passed],
  };
}

const args = process.argv.slice(2);
const from = args.includes("--from") ? args[args.indexOf("--from") + 1] : null;
const texts = await Promise.all(FILES.map((f) => (from ? readFile(join(from, f), "utf8") : download(f))));
const lines = texts.flatMap(parseTsv);
const json = JSON.stringify(build(lines)) + "\n";
if (args.includes("--check")) {
  const committed = await readFile(OUT, "utf8");
  if (committed !== json) {
    console.error(`public/openings.json is not what ${REPO}@${COMMIT.slice(0, 12)} gives: run node scripts/openings.mjs`);
    process.exit(1);
  }
  console.log(`public/openings.json matches ${REPO}@${COMMIT.slice(0, 12)} (${lines.length} lines)`);
} else {
  await writeFile(OUT, json);
  console.log(`wrote public/openings.json: ${lines.length} lines, ${json.length} bytes`);
}
