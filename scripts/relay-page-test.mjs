#!/usr/bin/env node
// Tests the Relay's public page logic (public) on fixture logs, and serves the page with them.
//
//   node scripts/relay-page-test.mjs                       run the assertions
//   node scripts/relay-page-test.mjs --serve <name> [port]  serve public with the fixture <name>
//                                                          (unpublished, empty, quiet, three-days, tampered, famous, mixed, busy)
//                                                          on 127.0.0.1
//   node scripts/relay-page-test.mjs --samples [--check]   write public/sample/<name>.json from the
//                                                          fixtures the page's ?sample= reads, or check them
//                                                          (full = busy, short = three-days, empty, lone-king)
//
// The checks marked "(browser)" load the page in headless Chrome (CHROME, or the usual install paths)
// with --dump-dom and read what it drew. Without Chrome they are skipped, except under CI, where
// they fail.
//
// The fixtures' Entry Hashes, Merkle roots and Fingerprints are computed here with node:crypto from
// hand-written canonical JSON and RFC 6962's rules (protocol/protocol.md, "The Public Log"), not with the
// page's own code, so the page's verification is checked against an independent reading of the format.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
// The contract both sides read (protocol/README.md, PV42): the word list's source and the vectors.
const PROTOCOL = join(dirname(fileURLToPath(import.meta.url)), "..", "protocol");
const entryVector = JSON.parse(await readFile(join(PROTOCOL, "vectors", "log-entry.json"), "utf8"));
const codeVectors = JSON.parse(await readFile(join(PROTOCOL, "vectors", "log-code.json"), "utf8"));
const { replay, startPosition, legalMoves, playMove, moveOfSan, squareName } = await import(join(PUBLIC, "chess.js"));
const { verifyDay, expectedDay, readEntry, dayFigures, ZERO, openingOf, setNames, famousOf, famousLabel, NO_OPENING, OPENING_UNREAD, FOLLOW_PAST, FOLLOW_FLOOR, famousLeaves, famousFollowsFrom, followsOf, famousNamed, capturedPieces } = await import(join(PUBLIC, "log.js"));
const OPENINGS = JSON.parse(await readFile(join(PUBLIC, "openings.json"), "utf8"));
const FAMOUS = JSON.parse(await readFile(join(PUBLIC, "famous.json"), "utf8"));
setNames({ openings: OPENINGS, famous: FAMOUS });
// The follows sample's Games (PV63): each built from a famous score, then other legal Moves.
const FOLLOWS = [
  // The Opera Game to 12...Rd8, then 13.a3 (not 13.Rxd7): follows it, leaving after a Black Move.
  { id: "opera", moves: ["e2e4","e7e5","g1f3","d7d6","d2d4","c8g4","d4e5","g4f3","d1f3","d6e5","f1c4","g8f6","f3b3","d8e7","b1c3","c7c6","c1g5","b7b5","c3b5","c6b5","c4b5","b8d7","e1c1","a8d8","a2a3","a7a5","a3a4","d8a8","b3a2","a8a6"], ending: "resignation", result: "0-1" },
  // The Immortal Game to 11.Rg1, then 11...a5 (not 11...cxb5): follows it, leaving after a White Move.
  { id: "immortal", moves: [...FAMOUS.find((f) => f.id === "immortal").moves.slice(0, 21), "a7a5","a2a3","a5a4","a1a2","a8a5","a2a1"], ending: "agreement", result: "1/2-1/2" },
  // Lasker–Bauer whole, then two more Moves before Black resigns: follows it to its last Move.
  { id: "lasker-bauer", moves: [...FAMOUS.find((f) => f.id === "lasker-bauer").moves, "b6b5", "a2a3"], ending: "resignation", result: "1-0" },
  // The Opera Game's Philidor, left at 3...Nd7: opening theory only, so it follows nothing.
  { id: "theory", moves: ["e2e4","e7e5","g1f3","d7d6","d2d4","b8d7","f1c4","c7c6","e1g1","g8f6"], ending: "resignation", result: "1-0" },
];
const { boardSvg, capturedSvg, capturedLabel } = await import(join(PUBLIC, "board.js"));
const { num, glides } = await import(join(PUBLIC, "parts.js"));
const { latestHeading, figureList, searchKind, readHash, logFailure, dayFailure, parseSan, findByMoves, findByName, searchesNames, findByCodeStart, moveStart, findByMoveStart, SAMPLES, FILE_SAMPLES, showsSampleSwitch, sampleHref, sampleOf, searchOf, searchHash } = await import(join(PUBLIC, "page.js"));
const { hugeSample } = await import(join(PUBLIC, "sample.js"));
const { WORDLIST_FILE, WORDLIST_SHA256, parseWordList, logCode, codeNumber, digits, readCode, readCodeStart, suggest, SPACE } = await import(join(PUBLIC, "logcode.js"));

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** RFC 6962's Merkle Tree Hash of Entry Hashes [hashes] (hex), with node:crypto: leaves 0x00 || h, nodes 0x01 || l || r. */
function mth(hashes) {
  const hash = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
  const tree = (leaves) => {
    if (leaves.length === 1) return leaves[0];
    let k = 1;
    while (k * 2 < leaves.length) k *= 2;
    return hash(Buffer.of(1), tree(leaves.slice(0, k)), tree(leaves.slice(k)));
  };
  return hashes.length ? tree(hashes.map((h) => hash(Buffer.of(0), Buffer.from(h, "hex")))).toString("hex") : sha("");
}

/** A day record's Fingerprint, from hand-written canonical JSON. */
const dayFingerprint = (day, prev, hashes) => {
  const root = mth(hashes);
  return { root, fingerprint: sha(`{"day":"${day}","prev":"${prev}","count":${hashes.length},"root":"${root}"}`) };
};
// The owner's literal words (decision log PV40): the panel must carry them (PV50).
const INDEPENDENT = "ChessFax is an independent project, not made or endorsed by Light, the company that makes the Light Phone III. Light Phone is a trademark of Light.";

function entry({ id, days = 3, live = null, moves, dayOf, endDay, ending, result }) {
  const game = sha(id);
  const tc = live ? `{"kind":"live","base":${live.base},"increment":${live.increment}}` : `{"kind":"correspondence","days":${days}}`;
  const json =
    `{"game":"${game}","timeControl":${tc},` +
    `"moves":[${moves.map((m) => `"${m}"`).join(",")}],"days":[${dayOf.join(",")}],` +
    `"endDay":${endDay},"ending":"${ending}","result":"${result}"}`;
  const timeControl = live ? { kind: "live", ...live } : { kind: "correspondence", days };
  return { h: sha(json), game, timeControl, moves, days: dayOf, endDay, ending, result };
}

/** Seals [days] ({day, entries}) into a served log: the listing and each day record, chained. */
function seal(first, days) {
  const records = {};
  const listing = [];
  let prev = ZERO;
  for (const { day, entries } of days) {
    const hashes = entries.map((e) => e.h).sort();
    const { root, fingerprint } = dayFingerprint(day, prev, hashes);
    const count = entries.length;
    records[day] = { day, prev, count, root, fingerprint, entries: [...entries].sort((a, b) => (a.h < b.h ? -1 : 1)) };
    listing.push({ day, prev, count, root, fingerprint });
    prev = fingerprint;
  }
  return { log: { first, latest: listing.length ? listing[listing.length - 1].day : null, days: listing }, records };
}

const FOOLS = "f2f3 e7e5 g2g4 d8h4".split(" ");
const CASTLES = "g1f3 g8f6 b1c3 b8c6 e2e4 e7e5 f1c4 f8c5 e1g1 e8g8 d2d3 d7d6 c1g5 h7h6 g5f6 d8f6 c3d5 f6d8".split(" ");
const SCANDI = "e2e4 d7d5 e4d5 d8d5 b1c3 d5a5".split(" ");
const SCHOLAR = "e2e4 e7e5 f1c4 b8c6 d1h5 g8f6 h5f7".split(" ");
const ones = (n) => Array.from({ length: n }, (_, i) => 1 + Math.floor(i / 4));

const fools = entry({ id: "game-fools", moves: FOOLS, dayOf: [1, 1, 2, 2], endDay: 2, ending: "final-move", result: "0-1" });
const castles = entry({ id: "game-castles", days: 1, moves: CASTLES, dayOf: ones(CASTLES.length), endDay: 6, ending: "resignation", result: "1-0" });
const scandi = entry({ id: "game-scandi", days: 7, moves: SCANDI, dayOf: [1, 1, 2, 3, 3, 4], endDay: 12, ending: "time", result: "0-1" });
const loneKing = entry({ id: "game-lone-king", moves: SCHOLAR.slice(0, 6), dayOf: [1, 1, 2, 2, 3, 3], endDay: 6, ending: "time", result: "1/2-1/2" });
const agreed = entry({ id: "game-agreed", moves: ["d2d4", "d7d5"], dayOf: [1, 1], endDay: 1, ending: "agreement", result: "1/2-1/2" });
// A live Game (protocol: reserved kind): counted, never timed. Its day numbers are all 1.
const live = entry({ id: "game-live", live: { base: 300, increment: 3 }, moves: SCANDI, dayOf: [1, 1, 1, 1, 1, 1], endDay: 1, ending: "resignation", result: "1-0" });
const removed = { h: entry({ id: "game-removed", moves: SCHOLAR, dayOf: ones(7), endDay: 2, ending: "final-move", result: "1-0" }).h, redacted: true };

const FIXTURES = {
  unpublished: () => ({ log: null, records: {} }),
  "before-heartbeat": () => ({ log: { first: null, latest: null, days: [] }, records: {} }),
  empty: () => seal("2026-12-04", []),
  // The log as production first served it: one sealed day, no Games yet.
  quiet: () => seal("2026-12-04", [{ day: "2026-12-04", entries: [] }]),
  // One day, one Game: a draw on time against a lone king.
  loneKing: () => seal("2026-12-03", [{ day: "2026-12-03", entries: [loneKing] }]),
  "three-days": () =>
    seal("2026-12-01", [
      { day: "2026-12-01", entries: [fools, castles] },
      { day: "2026-12-02", entries: [] },
      { day: "2026-12-03", entries: [scandi, agreed, removed] },
    ]),
  // three-days with one Move of a sealed entry changed after the seal: that day must not match.
  tampered: () => {
    const sealed = FIXTURES["three-days"]();
    const day = sealed.records["2026-12-01"];
    const j = day.entries.findIndex((e) => e.moves?.length === 4);
    day.entries[j] = { ...day.entries[j], moves: ["f2f4", "e7e5", "g2g4", "d8h4"] };
    return sealed;
  },
  // three-days served with a word list one byte off the EFF's: the page must compute no Log code.
  "bad-wordlist": () => ({ ...FIXTURES["three-days"](), wordList: (bytes) => Buffer.from(bytes.toString("utf8").replace("acid", "acie")) }),
  // The owner's first two famous Games, as the Public Log holds them (PV61).
  famous: () =>
    seal("2026-12-06", ["immortal", "evergreen"].map((id, i) => {
      const f = FAMOUS.find((x) => x.id === id);
      return { day: `2026-12-0${6 + i}`, entries: [entry({ id: `famous ${id}`, moves: f.moves, dayOf: f.moves.map(() => 1), endDay: 1, ending: "final-move", result: f.result })] };
    })),
  // Every Game in public/famous.json, one a day from 2026-12-06 in the file's order: the "famous" sample.
  "famous-all": () =>
    seal("2026-12-06", FAMOUS.map((f, i) => ({
      day: `2026-12-${String(6 + i).padStart(2, "0")}`,
      entries: [entry({ id: `famous ${f.id}`, moves: f.moves, dayOf: f.moves.map(() => 1), endDay: 1, ending: f.end === "checkmate" ? "final-move" : f.end, result: f.result })],
    }))),
  // Games that follow a famous Game and leave it, and one that plays only theory: the "follows" sample (PV63).
  follows: () =>
    seal("2026-12-06", [{ day: "2026-12-06", entries: FOLLOWS.map(({ id, moves, ending, result }) => entry({ id: `follows ${id}`, moves, dayOf: moves.map(() => 1), endDay: 1, ending, result })) }]),
  mixed: () =>
    seal("2026-12-02", [
      { day: "2026-12-02", entries: [castles] },
      { day: "2026-12-03", entries: [fools, live] },
    ]),
  busy: () => {
    const pool = [
      [FOOLS, "final-move", "0-1"], [SCHOLAR, "final-move", "1-0"], [CASTLES, "resignation", "1-0"],
      [SCANDI, "time", "0-1"], [SCHOLAR.slice(0, 6), "time", "1/2-1/2"], [["d2d4", "d7d5", "c2c4", "e7e6"], "agreement", "1/2-1/2"],
      [["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4", "f3d4"], "resignation", "0-1"],
    ];
    const days = [];
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 70; i++) {
      const day = new Date(Date.UTC(2026, 8, 25 + i)).toISOString().slice(0, 10);
      const n = i === 69 ? 6 : Math.floor(rnd() * rnd() * 9 * Math.min(1, i / 30));
      const entries = Array.from({ length: n }, (_, j) => {
        const [moves, ending, result] = pool[Math.floor(rnd() * pool.length)];
        const dayOf = moves.map((_, k) => 1 + Math.floor(k / 3));
        return entry({ id: `${day}-${j}`, days: [1, 3, 7][j % 3], moves, dayOf, endDay: dayOf[dayOf.length - 1] + (ending === "final-move" ? 0 : 1), ending, result });
      });
      days.push({ day, entries });
    }
    // Two Games with long opening names, for the search by name and the list's wrapping.
    const named = [
      ["e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 c1g5 d5e4 c3e4 f8e7 g5f6 e7f6 g1f3 e8g8", "1-0"],
      ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 c1e3 e7e5 d4b3 c8e6 f2f3", "0-1"],
    ];
    for (const [i, [line, result]] of named.entries()) {
      const moves = line.split(" "), dayOf = moves.map((_, k) => 1 + Math.floor(k / 3));
      days[68].entries.push(entry({ id: `named-${i}`, moves, dayOf, endDay: dayOf.at(-1) + 1, ending: "resignation", result }));
    }
    return seal("2026-09-25", days);
  },
};

/** The page's sample files (?sample=<name>): each fixture's log and day records, as served. */
const SAMPLE_DIR = join(PUBLIC, "sample");
const SAMPLE_FIXTURES = { full: "busy", short: "three-days", empty: "empty", "lone-king": "loneKing", famous: "famous-all", follows: "follows" };
const sampleJson = (name) => JSON.stringify(FIXTURES[SAMPLE_FIXTURES[name]]()) + "\n";

/** Writes the sample files, or with [check] lists those that differ from the fixtures. */
async function samples(check) {
  const stale = [];
  if (!check) await mkdir(SAMPLE_DIR, { recursive: true });
  for (const name of FILE_SAMPLES) {
    const file = join(SAMPLE_DIR, `${name}.json`);
    if (check) {
      const shipped = await readFile(file, "utf8").catch(() => null);
      if (shipped !== sampleJson(name)) stale.push(`public/sample/${name}.json`);
    } else {
      await writeFile(file, sampleJson(name));
    }
  }
  return stale;
}

function perft(pos, depth) {
  if (depth === 0) return 1;
  let n = 0;
  for (const m of legalMoves(pos)) n += perft(playMove(pos, m).pos, depth - 1);
  return n;
}

async function test() {
  const results = [];
  const check = async (name, f) => {
    await f();
    results.push(name);
    console.log(`ok - ${name}`);
  };

  await check("the panel ends with who makes this: independent of Light, LightChess free, the coffee link; the panel opens with ChessFax", async () => {
    const html = (await readFile(join(PUBLIC, "index.html"), "utf8")).replace(/\s+/g, " ");
    // Owner, 2026-12-06 (PV50): the credits are in "What is this?" only; the footer is empty unless
    // staging's sample switch fills it.
    assert.match(html, /<footer class="pagefoot" hidden><\/footer>/, "an empty, hidden footer");
    const credits = html.match(/<h3>Who makes this<\/h3>(.*?)<p class="foot">/)?.[1] ?? "";
    assert.ok(credits.includes(`<p>${INDEPENDENT}</p>`), "the independence sentence");
    assert.ok(credits.includes('<p><a href="https://github.com/yarosz/light-chess">LightChess</a> is free. If you enjoy it, you can <a href="https://buymeacoffee.com/yarosz">buy me a coffee</a>.</p>'), "LightChess, linked to its repository, and the coffee link");
    assert.equal(html.split(INDEPENDENT).length - 1, 1, "the sentence is in the panel only");
    assert.ok(!/approved/i.test(html), "the page never says approved");
    const about = html.match(/<aside [^>]*id="about"[^>]*>(.*?)<\/aside>/)?.[1] ?? "";
    // Owner, 2026-12-08 (#39): a few plain sentences for a first-time visitor; the protocol has the rest.
    const opening = about.match(/<h2>What is this\?<\/h2>(.*?)<h3>/)?.[1] ?? "";
    assert.equal((opening.match(/<p>/g) ?? []).length, 3, "three short opening paragraphs");
    assert.ok(opening.startsWith(" <p>This is the ChessFax Public Log. It shows every finished online Game of"), "the panel opens with what the page is");
    assert.ok(opening.includes('<a href="https://github.com/yarosz/light-chess">Chess for the Light Phone III</a>'), "the opening links the Tool's repository");
    assert.ok(opening.includes("checks it by the same chess rules the phones use"), "and says the Relay checks each Move");
    assert.ok(opening.includes("a Log code so either player can find their Game. It never publishes names, times of day or which phones played."), "what the log never shows, in a sentence of its own");
    assert.ok(opening.includes('<b id="protocol">') && opening.includes('<a href="https://github.com/chessfax/protocol">source</a>') && opening.includes('<a href="https://github.com/chessfax/protocol/tags">versions</a>'), "the protocol version, its source and its versions");
    assert.ok(!/<h3>What the Relay checks/.test(about), "no section on what the relay checks and keeps");
    assert.ok(html.includes('<a href="https://github.com/chessfax/relay/tree/log-witness">log-witness branch</a>'), "the Fingerprints link the witness branch in chessfax/relay");
    assert.ok(html.includes('The source is at <a href="https://github.com/chessfax/relay">github.com/chessfax/relay</a>'), "the page's source is chessfax/relay");
    // Owner, 2026-12-08 (#39): the panel's sentences, chips and hover text use no colons.
    const prose = [...about.matchAll(/<(p|h3|span)( class="(?:chip|foot)[^"]*"| tabindex="0" data-tip="[^"]*")?[^>]*>(.*?)<\/\1>/g)].filter((m) => !/class="json"/.test(m[0])).map((m) => m[3].replace(/<[^>]+>/g, ""));
    const tips = [...about.matchAll(/data-tip="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(prose.length > 10 && tips.length >= 7, "the colon check reads the panel");
    for (const t of [...prose, ...tips]) assert.ok(!t.includes(":"), `no colon in "${t}"`);
    assert.ok(html.includes("<title>ChessFax: Public Log</title>") && html.includes('<link rel="icon" href="favicon.ico"'));
  });

  await check("the page's sample files match the fixtures, and the switch shows on staging only", async () => {
    assert.deepEqual(SAMPLES, ["full", "short", "empty", "lone-king", "famous", "follows", "huge"]);
    assert.deepEqual(FILE_SAMPLES, Object.keys(SAMPLE_FIXTURES));
    assert.equal(sampleOf("?sample"), "full");
    assert.equal(sampleOf("?sample="), "full");
    assert.equal(sampleOf("?q=e4&sample=lone-king"), "lone-king");
    assert.equal(sampleOf("?sample=busy"), null, "only the plain names");
    assert.equal(sampleOf("?q=e4"), null);
    assert.deepEqual(await samples(true), [], "run: node scripts/relay-page-test.mjs --samples");
    assert.ok(showsSampleSwitch("staging.chessfax.com"));
    assert.ok(showsSampleSwitch("localhost") && showsSampleSwitch("127.0.0.1"));
    for (const host of ["chessfax.com", "chess-relay.yarosz.com", "xstaging.chessfax.com", "staging.chessfax.com.example", "chessfax-staging.example.workers.dev"]) assert.ok(!showsSampleSwitch(host), host);
    assert.equal(sampleHref("https://chessfax.com/?sample=short&q=e4#2026-12-01", null), "/?q=e4");
    assert.equal(sampleHref("https://chessfax.com/?sample=huge", "full"), "/?sample");
    assert.equal(sampleHref("https://chessfax.com/", "lone-king"), "/?sample=lone-king");
    assert.equal(sampleHref("https://chessfax.com/?sample", null), "/");
  });

  await check("the huge sample, built small, is sealed as the Relay seals: every day verifies", async () => {
    const { log, records } = await hugeSample({ days: 10, last: "2026-12-04", seed: 7 });
    assert.equal(log.days.length, 10);
    assert.equal(log.first, "2026-11-25");
    assert.equal(log.days.at(-1).count, 80, "the last day has 80 Games");
    let before = ZERO;
    for (const [i, d] of log.days.entries()) {
      const v = await verifyDay(records[d.day], d, before, expectedDay(log, i));
      assert.ok(v.ok, `${d.day} verifies`);
      before = d.fingerprint;
    }
    // One entry's hash, recomputed here from hand-written canonical JSON with node:crypto.
    const e = records["2026-12-04"].entries[0];
    const tc = e.timeControl.kind === "live" ? `{"kind":"live","base":${e.timeControl.base},"increment":${e.timeControl.increment}}` : `{"kind":"correspondence","days":${e.timeControl.days}}`;
    const json = `{"game":"${e.game}","timeControl":${tc},"moves":[${e.moves.map((m) => `"${m}"`).join(",")}],"days":[${e.days.join(",")}],"endDay":${e.endDay},"ending":"${e.ending}","result":"${e.result}"}`;
    assert.equal(sha(json), e.h);
    const read = Object.values(records).flatMap((r) => r.entries.map(readEntry));
    assert.ok(read.every((x) => !x.game.error), "every Game replays to its end");
    assert.ok(read.every((x) => x.days.every((n, k) => k === 0 || n >= x.days[k - 1]) && x.endDay >= x.days.at(-1)), "day numbers never go back");
    const again = await hugeSample({ days: 10, last: "2026-12-04", seed: 7 });
    assert.equal(again.log.days.at(-1).fingerprint, log.days.at(-1).fingerprint, "the same seed, the same sample");
  });

  await check("SAN of 1. f3 e5 2. g4 Qh4#, checkmate by the queen", () => {
    const g = replay(FOOLS);
    assert.deepEqual(g.plies.slice(1).map((p) => p.san), ["f3", "e5", "g4", "Qh4#"]);
    assert.equal(g.end, "checkmate");
    const e = readEntry(fools);
    assert.equal(e.endingText, "Checkmate, by queen");
    assert.equal(e.mated, "h4");
    assert.equal(e.opening, "Barnes Opening: Fool's Mate");
  });

  await check("SAN of castling, captures and a recapture", () => {
    const sans = replay(CASTLES).plies.slice(1).map((p) => p.san);
    assert.deepEqual(sans.slice(8), ["O-O", "O-O", "d3", "d6", "Bg5", "h6", "Bxf6", "Qxf6", "Nd5", "Qd8"]);
    assert.equal(openingOf(replay(CASTLES).plies), "Italian Game: Giuoco Pianissimo");
    assert.equal(openingOf(replay(SCHOLAR).plies), "King's Pawn Game: Wayward Queen Attack");
  });

  // Opening names come from Lichess's list (public/openings.json, scripts/openings.mjs), looked up by
  // Position, so a Game that reaches a named Position by another Move order gets its name (PV61).
  const fromSan = (text) => {
    let pos = startPosition();
    return parseSan(text).map((s) => {
      const m = moveOfSan(pos, s);
      assert.ok(m, `${s} is legal in ${text}`);
      pos = playMove(pos, m).pos;
      return squareName(m.from) + squareName(m.to) + m.promo;
    });
  };
  const named = (text) => openingOf(replay(fromSan(text)).plies);
  await check("opening names by Position, whatever the Move order", () => {
    assert.equal(named("1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. b4"), "Italian Game: Evans Gambit");
    assert.equal(named("1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6"), "Sicilian Defense: Najdorf Variation");
    // Byrne–Fischer, New York 1956, starts as a Réti and reaches a Grünfeld at 5...d5.
    assert.equal(named("1. Nf3 Nf6 2. c4 g6 3. Nc3 Bg7 4. d4 O-O 5. Bf4 d5 6. Qb3 dxc4"), "Grünfeld Defense: Three Knights Variation, Hungarian Attack");
    // Fischer–Spassky, Reykjavík 1972, game 6, starts as an English and reaches the Queen's Gambit Declined.
    assert.equal(named("1. c4 e6 2. Nf3 d5 3. d4 Nf6 4. Nc3 Be7 5. Bg5 O-O 6. e3 h6 7. Bh4 b6"), "Queen's Gambit Declined: Tartakower Defense");
    // The same Position by two Move orders.
    assert.equal(named("1. Nf3 d5 2. d4 Nf6 3. c4 e6 4. Nc3"), named("1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Nf3"));
    // The list names a Position the Game passes on the way, not one it never reached: Ed. Lasker–Thomas
    // (1. d4 e6 2. Nf3 f5 3. Nc3 Nf6 4. Bg5) reaches no Dutch Position the list names.
    assert.equal(named("1. d4 e6 2. Nf3 f5 3. Nc3 Nf6 4. Bg5 Be7"), "Horwitz Defense");
    assert.equal(named("1. a3"), "Anderssen's Opening");
    assert.equal(openingOf(replay([]).plies), NO_OPENING, "a Game with no Move has no opening");
    setNames({ openings: null, famous: FAMOUS });
    assert.equal(openingOf(replay(SCHOLAR).plies), OPENING_UNREAD, "without the list, no name is made up");
    setNames({ openings: OPENINGS, famous: FAMOUS });
  });

  await check("public/openings.json is the pinned list, every Position replayable", () => {
    assert.equal(OPENINGS.licence, "CC0-1.0");
    assert.match(OPENINGS.source, /^https:\/\/github\.com\/lichess-org\/chess-openings\/tree\/[0-9a-f]{40}$/);
    assert.equal(new Set(OPENINGS.positions.map(([k]) => k)).size, OPENINGS.positions.length, "each Position once");
    assert.ok(OPENINGS.positions.every(([, i]) => typeof OPENINGS.names[i] === "string"));
  });

  // Famous Games (public/famous.json): the label only for the whole score, ended the same way (PV61).
  const famousEntry = (f, over = {}) => {
    const moves = over.moves ?? f.moves;
    return entry({ id: `famous ${f.id} ${JSON.stringify(over)}`, moves, dayOf: moves.map(() => 1), endDay: 1, ending: over.ending ?? (f.end === "checkmate" ? "final-move" : "resignation"), result: over.result ?? f.result });
  };
  await check("famous Games: labelled only when replayed whole and ended the same way", () => {
    const by = Object.fromEntries(FAMOUS.map((f) => [f.id, f]));
    assert.equal(FAMOUS.length, 12);
    for (const f of FAMOUS) {
      assert.ok(f.sources.length >= 2 && f.sources.every((u) => u.startsWith("https://")), `${f.id} cites two sources`);
      const g = replay(f.moves);
      assert.ok(!g.error, `${f.id} replays`);
      assert.equal(g.end === "checkmate", f.end === "checkmate", `${f.id} ends as recorded`);
      assert.equal(readEntry(famousEntry(f)).famous, famousLabel(f));
    }
    // The three already in the Public Log: 2026-12-06, 2026-12-07 and 2026-12-08.
    assert.equal(readEntry(famousEntry(by.immortal)).famous, "The Immortal Game: Anderssen–Kieseritzky, London 1851");
    assert.equal(readEntry(famousEntry(by.evergreen)).famous, "The Evergreen Game: Anderssen–Dufresne, Berlin 1852");
    assert.equal(readEntry(famousEntry(by.opera)).famous, "The Opera Game: Morphy–Duke of Brunswick and Count Isouard, Paris 1858");
    assert.equal(readEntry(famousEntry(by["lasker-bauer"])).famous, "Lasker–Bauer, Amsterdam 1889");
    assert.equal(readEntry(famousEntry(by["fischer-spassky-6"])).famous, "Fischer–Spassky, Reykjavík 1972, game 6");
    // One ply short, another ending, another Result: no label.
    assert.equal(readEntry(famousEntry(by.immortal, { moves: by.immortal.moves.slice(0, -1), ending: "resignation" })).famous, null);
    assert.equal(readEntry(famousEntry(by.immortal, { ending: "resignation" })).famous, null);
    assert.equal(readEntry(famousEntry(by["lasker-bauer"], { ending: "final-move" })).famous, null);
    assert.equal(readEntry(famousEntry(by["lasker-bauer"], { result: "0-1" })).famous, null);
    assert.equal(readEntry(famousEntry(by["lasker-bauer"], { moves: [...by["lasker-bauer"].moves, "d6d3"] })).famous, null);
    assert.equal(readEntry(fools).famous, null);
    assert.equal(famousOf(famousEntry(by.opera)), by.opera);
  });

  // Follows (PV63): FOLLOW_PAST plies past the famous Game's own exit from the opening list, and FOLLOW_FLOOR plies in all.
  await check("follows: each famous Game cut where following starts follows it, one ply fewer does not", () => {
    assert.equal(FOLLOW_FLOOR, 20, "10 Moves shared");
    for (const f of FAMOUS) {
      const leaves = famousLeaves(f.id), from = famousFollowsFrom(f.id);
      assert.equal(from, Math.max(leaves + FOLLOW_PAST, FOLLOW_FLOOR));
      assert.ok(leaves > 0 && from <= f.moves.length, `${f.id} leaves the list at ply ${leaves}, early enough to be followed`);
      const at = famousEntry(f, { moves: f.moves.slice(0, from), ending: "agreement", result: "1/2-1/2" });
      assert.equal(readEntry(at).follows?.id, f.id, `${f.id} cut at ${from}`);
      assert.equal(readEntry(at).follows.at, from);
      const short = famousEntry(f, { moves: f.moves.slice(0, from - 1), ending: "agreement", result: "1/2-1/2" });
      assert.equal(readEntry(short).follows, null, `${f.id} cut at ${from - 1}`);
      assert.equal(readEntry(famousEntry(f)).follows, null, `${f.id} replayed whole is famous, not a follow`);
    }
    // A transposition into the theory still follows: Ed. Lasker–Thomas by 1.Nf3 e6 2.d4 (review of #27).
    const et = FAMOUS.find((f) => f.id === "edlasker-thomas");
    assert.deepEqual(et.moves.slice(0, 3), ["d2d4", "e7e6", "g1f3"]);
    const moved = famousEntry(et, { moves: ["g1f3", "e7e6", "d2d4", ...et.moves.slice(3, 26), "a2a3"], ending: "agreement", result: "1/2-1/2" });
    assert.equal(readEntry(moved).follows?.id, "edlasker-thomas", "another Move order into the same theory");
    assert.equal(readEntry(moved).follows.at, 26);
    assert.equal(readEntry(moved).follows.label, readEntry(famousEntry(et, { moves: [...et.moves.slice(0, 26), "a2a3"], ending: "agreement", result: "1/2-1/2" })).follows.label);
    const lb = FAMOUS.find((f) => f.id === "lasker-bauer");
    assert.equal(readEntry(famousEntry(lb, { moves: lb.moves.slice(0, 7), ending: "agreement", result: "1/2-1/2" })).follows, null, "1.f4 d5 2.e3 Nf6 3.b3 e6 4.Bb2 follows nothing");
  });

  await check("follows: wording, the leaving mark, theory alone, and the opening list missing", () => {
    const read = (id) => readEntry(entry({ id: `t ${id}`, ...FOLLOWS.find((x) => x.id === id), dayOf: [1], endDay: 1 }));
    assert.deepEqual(read("opera").follows, { id: "opera", label: "Follows the Opera Game to 12…Rd8", leaves: "Leaves the Opera Game here", at: 24 });
    assert.equal(read("immortal").follows.label, "Follows the Immortal Game to 11.Rg1");
    assert.equal(read("lasker-bauer").follows.label, "Follows Lasker–Bauer to its last Move");
    assert.equal(read("lasker-bauer").famous, null);
    assert.equal(read("theory").follows, null, "theory only");
    assert.ok(famousNamed("Lasker-Bauer").has("lasker-bauer"), "a plain hyphen finds the en dash");
    const fs6 = FAMOUS.find((f) => f.id === "fischer-spassky-6");
    const cut = famousEntry(fs6, { moves: fs6.moves.slice(0, 39), ending: "agreement", result: "1/2-1/2" });
    assert.match(readEntry(cut).follows.label, /^Follows Fischer–Spassky game 6 to 20\./);
    assert.equal(readEntry(fools).follows, null);
    setNames({ openings: null, famous: FAMOUS });
    assert.equal(read("opera").follows, null, "without the opening list nothing follows");
    setNames({ openings: OPENINGS, famous: FAMOUS });
  });

  await check("follows: the deepest match wins, then the older Game", () => {
    const opera = FAMOUS.find((f) => f.id === "opera");
    const plies = (moves) => replay(moves).plies;
    const game = { moves: opera.moves.slice(0, 20), result: "1/2-1/2", ending: "agreement" };
    // A made-up Game sharing the Opera Game's first plies, with another year.
    const twin = (keep, year) => ({ ...opera, id: "twin", name: "The Twin Game", year, moves: [...opera.moves.slice(0, keep), "a2a3"] });
    setNames({ openings: OPENINGS, famous: [opera, twin(16, 1700)] });
    assert.equal(followsOf(game, plies(game.moves)).f.id, "opera", "deeper wins over older");
    setNames({ openings: OPENINGS, famous: [opera, twin(20, 1700)] });
    assert.equal(followsOf(game, plies(game.moves)).f.id, "twin", "a tie goes to the older Game");
    setNames({ openings: OPENINGS, famous: [opera, twin(20, 1900)] });
    assert.equal(followsOf(game, plies(game.moves)).f.id, "opera");
    setNames({ openings: OPENINGS, famous: FAMOUS });
  });

  await check("search: a famous Game's name or players finds its replays and follows", () => {
    assert.deepEqual([...famousNamed("Immortal")], ["immortal"]);
    assert.deepEqual([...famousNamed("opera")], ["opera"]);
    assert.deepEqual([...famousNamed("fischer")].sort(), ["byrne-fischer", "fischer-spassky-6"]);
    assert.deepEqual([...famousNamed("reti")], ["reti-tartakower"], "read without accents");
    assert.deepEqual([...famousNamed("Ka")], [], "three letters at least");
    assert.deepEqual([...famousNamed("acid")], []);
    const items = [...FOLLOWS.map(({ id, moves, ending, result }) => entry({ id: `s ${id}`, moves, dayOf: [1], endDay: 1, ending, result })), famousEntry(FAMOUS.find((f) => f.id === "opera"))].map((e) => ({ entry: readEntry(e) }));
    assert.deepEqual(findByName(items, "opera").map((it) => it.entry.moves.length), [30, 33], "the follow and the whole replay");
    assert.equal(findByName(items, "Bauer").length, 1);
  });

  await check("search: an opening or famous Game by name, every word in it, without case or accents", () => {
    const busy = Object.values(FIXTURES.busy().records).flatMap((r) => r.entries).filter((e) => !e.redacted).map((e) => ({ entry: readEntry(e) }));
    const names = (text) => [...new Set(findByName(busy, text).map((it) => it.entry.opening))].sort();
    assert.deepEqual(names("French"), ["French Defense: Classical Variation, Burn Variation, Main Line"]);
    assert.deepEqual(names("sicilian najdorf"), ["Sicilian Defense: Najdorf Variation, English Attack"]);
    assert.deepEqual(names("Sicilian"), ["Sicilian Defense", "Sicilian Defense: Najdorf Variation, English Attack"]);
    assert.deepEqual(names("najdorf sicilian"), names("sicilian najdorf"), "the words in any order");
    assert.deepEqual(names("Sicilian French"), [], "every word, not any");
    const famous = Object.values(FIXTURES["famous-all"]().records).flatMap((r) => r.entries).map((e) => ({ entry: readEntry(e) }));
    assert.deepEqual(findByName(famous, "Opera").map((it) => it.entry.famous), ["The Opera Game: Morphy–Duke of Brunswick and Count Isouard, Paris 1858"]);
    assert.deepEqual(findByName(famous, "grunfeld").map((it) => it.entry.famousId), ["byrne-fischer"], "by its opening, read without accents");
    assert.ok(searchesNames("Ope") && !searchesNames("Op") && !searchesNames("e4"), "three letters at least");
  });

  await check("SAN disambiguation, en passant, promotion with check", () => {
    const sans = replay("g1f3 a7a6 b1c3 a6a5 c3e4 a5a4 e4g5 h7h6 e2e4 d7d5 e4d5 c7c5 d5c6 b7b6 c6c7 h6g5 c7d8q".split(" ")).plies.slice(1).map((p) => p.san);
    assert.deepEqual(sans.slice(-7), ["exd5", "c5", "dxc6", "b6", "c7", "hxg5", "cxd8=Q+"]);
    const both = replay("g1f3 a7a6 b1c3 a6a5 c3d5 a5a4 f3e5 a4a3 d5c3 h7h6 c3e4 h6h5 e4g5 h5h4 g5f3".split(" "));
    assert.equal(both.plies.at(-1).san, "Ngf3");
    assert.equal(replay(["e2e5"]).error.ply, 1, "an illegal Move stops the replay");
  });

  await check("perft from the start and from Kiwipete", () => {
    assert.equal(perft(startPosition(), 3), 8902);
    assert.equal(perft(kiwipete(), 3), 97862);
  });

  await check("captures counted per side", () => {
    const f = dayFigures([readEntry(castles), readEntry(fools)]);
    assert.deepEqual(f.captured.white, ["B"]);
    assert.deepEqual(f.captured.black, ["n"]);
    assert.equal(f.games, 2);
    assert.equal(f.moves, 22);
    assert.equal(f.daysPerGame, 4);
    assert.equal(f.mateShare, 50);
  });

  await check("captured pieces: en passant, a promoted pawn taken as what it became, and the Material Lead", () => {
    const none = { p: 0, n: 0, b: 0, r: 0, q: 0 };
    // 1.e4 d5 2.exd5 c6 3.dxc6 Nf6 4.cxb7 Nbd7 5.bxa8=Q Nb6 6.Nf3 Nxa8: the pawn that took three times is a queen when Black takes it.
    const promo = replay("e2e4 d7d5 e4d5 c7c6 d5c6 g8f6 c6b7 b8d7 b7a8q d7b6 g1f3 b6a8".split(" ")).plies;
    assert.equal(promo.length, 13, "every Move legal");
    assert.deepEqual(capturedPieces(promo, 0), { white: none, black: none, lead: 0 }, "nothing at the start");
    assert.deepEqual(capturedPieces(promo, 9), { white: { ...none, p: 3, r: 1 }, black: none, lead: 3 + 5 + 8 }, "after bxa8=Q: three pawns and a rook, and the new queen counts");
    const end = capturedPieces(promo, promo.length - 1);
    assert.deepEqual(end.white, { ...none, p: 3, r: 1 });
    assert.deepEqual(end.black, { ...none, q: 1 }, "the promoted pawn is taken as a queen");
    assert.equal(end.lead, 3 + 5 - 1, "three pawns and a rook up, the pawn that became a queen gone");
    // 1.e4 a6 2.e5 d5 3.exd6 e.p.: the pawn taken en passant was not on the square White moved to.
    const ep = replay("e2e4 a7a6 e4e5 d7d5 e5d6".split(" ")).plies;
    assert.deepEqual(capturedPieces(ep, 5), { white: { ...none, p: 1 }, black: none, lead: 1 });
    assert.deepEqual(capturedPieces(ep, 4).white, none, "one ply earlier, nothing yet");
    assert.equal(capturedLabel(end), "Captured by White: three pawns, a rook. Captured by Black: a queen. White is ahead by 7.");
    assert.equal(capturedLabel(capturedPieces(promo, 0)), "Material is even.");
    assert.equal(capturedLabel({ white: none, black: { ...none, n: 2 }, lead: -6 }), "Captured by Black: two knights. Black is ahead by 6.");
  });

  await check("the captured row: White's captures at the right end, Black's at the left, the lead inside the leader's end", () => {
    const none = { p: 0, n: 0, b: 0, r: 0, q: 0 };
    const svg = capturedSvg({ white: { ...none, p: 2, q: 1 }, black: { ...none, n: 1 }, lead: 7 });
    const uses = [...svg.matchAll(/<use href="pieces\.svg#([^"]+)" x="([\d.-]+)"/g)].map((m) => [m[1], Number(m[2])]);
    const at = (id) => uses.filter((u) => u[0] === id).map((u) => u[1]);
    const unit = 360 / 312;
    assert.deepEqual(at("geometric-captured-bP").map(Math.round), [Math.round(360 - 15 * unit), Math.round(360 - 20 * unit)], "pawns from the right edge, 5 apart");
    assert.equal(Math.round(at("geometric-captured-bQ")[0]), Math.round(360 - (20 + 14.5) * unit), "the queen 14.5 further in");
    assert.deepEqual(at("geometric-wN"), [0], "Black's knight at the left edge, drawn white");
    assert.match(svg, /text-anchor="end">\+7<\/text>/, "+7 just inside White's end");
    assert.match(svg, /aria-label="Captured by White: two pawns, a queen\. Captured by Black: a knight\. White is ahead by 7\."/);
    assert.ok(!/<text/.test(capturedSvg({ white: { ...none, p: 1 }, black: { ...none, p: 1 }, lead: 0 })), "nothing when even");
    assert.equal(capturedSvg({ white: none, black: none, lead: 0 }).match(/viewBox="([^"]+)"/)[1], svg.match(/viewBox="([^"]+)"/)[1], "the same height, empty or not");
  });

  await check("a log of three days verifies, the empty day included", async () => {
    const { log, records } = FIXTURES["three-days"]();
    let before = ZERO;
    for (const [i, d] of log.days.entries()) {
      const v = await verifyDay(records[d.day], d, before, expectedDay(log, i));
      assert.ok(v.ok, `${d.day} verifies`);
      before = d.fingerprint;
    }
    assert.deepEqual(log.days.map((d) => d.count), [2, 0, 3]);
    const last = await verifyDay(records["2026-12-03"], log.days[2], log.days[1].fingerprint);
    assert.deepEqual([...last.entries].sort(), ["moves not shown", "verified", "verified"]);
  });

  await check("a sealed day missing from the listing does not match", async () => {
    const { log, records } = FIXTURES["three-days"]();
    const dropped = { ...log, days: [log.days[0], log.days[2]] };
    const v = await verifyDay(records[log.days[2].day], dropped.days[1], dropped.days[0].fingerprint, expectedDay(dropped, 1));
    assert.equal(v.sequence, false);
    assert.equal(v.ok, false);
    assert.equal(v.expected, log.days[1].day);
    const late = { ...log, first: "2026-11-30" };
    assert.equal((await verifyDay(records[log.days[0].day], log.days[0], ZERO, expectedDay(late, 0))).ok, false);
  });

  await check("a changed Move or a broken chain does not match", async () => {
    const { log, records } = FIXTURES["three-days"]();
    const day = structuredClone(records["2026-12-01"]);
    const j = day.entries.findIndex((e) => e.moves?.length === 4);
    day.entries[j].moves = ["f2f4", "e7e5", "g2g4", "d8h4"];
    const v = await verifyDay(day, log.days[0], ZERO);
    assert.equal(v.entries[j], "does not match");
    assert.equal(v.ok, false);
    assert.equal(v.fingerprint, true, "the Fingerprint covers hashes, not Moves");
    const w = await verifyDay(records["2026-12-02"], log.days[1], ZERO);
    assert.equal(w.prev, false);
    const swapped = { ...records["2026-12-02"], fingerprint: log.days[2].fingerprint };
    assert.equal((await verifyDay(swapped, log.days[1], log.days[0].fingerprint)).fingerprint, false);
  });

  // A day served with [entries] in the given order, its root and Fingerprint taken over that order, and its listing row.
  const served = (day, prev, entries) => {
    const { root, fingerprint } = dayFingerprint(day, prev, entries.map((e) => e.h));
    const count = entries.length;
    return { record: { day, prev, count, root, fingerprint, entries }, listed: { day, prev, count, root, fingerprint } };
  };

  await check("entries out of ascending order of hash do not match", async () => {
    const [low, high] = [fools, castles].sort((a, b) => (a.h < b.h ? -1 : 1));
    const ok = served("2026-12-01", ZERO, [low, high]);
    assert.ok((await verifyDay(ok.record, ok.listed, ZERO)).ok);
    const { record, listed } = served("2026-12-01", ZERO, [high, low]);
    const v = await verifyDay(record, listed, ZERO);
    assert.equal(v.fingerprint, true, "the Fingerprint covers the served order");
    assert.equal(v.order, false);
    assert.deepEqual(v.entries, ["verified", "does not match"]);
    assert.equal(v.ok, false);
  });

  await check("a repeated entry does not match", async () => {
    const { record, listed } = served("2026-12-01", ZERO, [fools, fools]);
    const v = await verifyDay(record, listed, ZERO);
    assert.equal(v.fingerprint, true);
    assert.deepEqual(v.entries, ["verified", "does not match"]);
    assert.equal(v.ok, false);
    const redacted = served("2026-12-01", ZERO, [removed, removed]);
    assert.deepEqual((await verifyDay(redacted.record, redacted.listed, ZERO)).entries, ["moves not shown", "does not match"]);
  });

  await check("an entry with more Moves than day numbers does not match", async () => {
    const short = entry({ id: "game-short", moves: FOOLS, dayOf: [1, 1, 2], endDay: 2, ending: "final-move", result: "0-1" });
    const { record, listed } = served("2026-12-01", ZERO, [short]);
    const v = await verifyDay(record, listed, ZERO);
    assert.deepEqual(v.entries, ["does not match"], "its hash is right, its lengths are not");
    assert.equal(v.ok, false);
  });

  await check("RFC 6962 roots: the page's merkle.js and this file's node:crypto reading agree, 0 to 17 entries", async () => {
    const { merkleRoot, EMPTY_ROOT } = await import(join(PUBLIC, "merkle.js"));
    assert.equal(mth([]), EMPTY_ROOT);
    for (let n = 0; n <= 17; n++) {
      const hashes = Array.from({ length: n }, (_, k) => sha(`entry ${k}`)).sort();
      assert.equal(await merkleRoot(hashes), mth(hashes), `${n} entries`);
    }
  });

  await check("a root or count that does not match the entries served does not match", async () => {
    const { log, records } = FIXTURES["three-days"]();
    const day = records["2026-12-03"];
    // A dropped entry: the served root is the sealed one, the entries no longer give it.
    const dropped = { ...day, entries: day.entries.slice(1) };
    const v = await verifyDay(dropped, log.days[2], log.days[1].fingerprint);
    assert.equal(v.root, false);
    assert.equal(v.fingerprint, false);
    assert.equal(v.ok, false);
    const recounted = { ...day, count: 2 };
    const w = await verifyDay(recounted, log.days[2], log.days[1].fingerprint);
    assert.equal(w.root, false);
    assert.equal(w.ok, false);
    const otherRoot = { ...log.days[2], root: log.days[1].root };
    assert.equal((await verifyDay(day, otherRoot, log.days[1].fingerprint)).listed, false);
  });

  await check("a count or Fingerprint the listing disagrees on does not match", async () => {
    const { log, records } = FIXTURES["three-days"]();
    const v = await verifyDay(records["2026-12-03"], { ...log.days[2], count: 2 }, log.days[1].fingerprint);
    assert.equal(v.count, false);
    assert.equal(v.ok, false);
    const w = await verifyDay(records["2026-12-03"], { ...log.days[2], fingerprint: log.days[1].fingerprint }, log.days[1].fingerprint);
    assert.equal(w.fingerprint, true);
    assert.equal(w.listed, false);
    assert.equal(w.ok, false);
  });

  await check("the spec's test vector (protocol/vectors/log-entry.json) verifies", async () => {
    assert.equal(sha(entryVector.gameId), entryVector.entry.game);
    assert.equal(sha(entryVector.canonical), entryVector.h);
    const e = { h: entryVector.h, ...entryVector.entry };
    const [first, second] = entryVector.days;
    assert.equal(first.prev, ZERO);
    assert.equal(sha(first.canonical), first.fingerprint);
    assert.deepEqual(dayFingerprint(first.day, first.prev, first.entries), { root: first.root, fingerprint: first.fingerprint });
    assert.deepEqual(dayFingerprint(second.day, second.prev, second.entries), { root: second.root, fingerprint: second.fingerprint });
    const { day: d1, prev: p1, count: c1, root: r1, fingerprint: f1 } = first;
    const record = { day: d1, prev: p1, count: c1, root: r1, fingerprint: f1, entries: [e] };
    const v = await verifyDay(record, { day: d1, prev: p1, count: c1, root: r1, fingerprint: f1 }, ZERO);
    assert.deepEqual(v.entries, ["verified"]);
    assert.equal(v.computed, first.fingerprint);
    assert.ok(v.ok);
    const { day: d2, prev: p2, count: c2, root: r2, fingerprint: f2 } = second;
    const empty = { day: d2, prev: p2, count: c2, root: r2, fingerprint: f2, entries: [] };
    const w = await verifyDay(empty, { day: d2, prev: p2, count: c2, root: r2, fingerprint: f2 }, first.fingerprint);
    assert.equal(w.computed, second.fingerprint);
    assert.ok(w.ok);
  });

  await check("a bad URL hash does not throw and falls back", () => {
    assert.deepEqual(readHash("#%E0%A4%A"), { day: null, game: null });
    assert.deepEqual(readHash("#%"), { day: null, game: null });
    assert.deepEqual(readHash(""), { day: null, game: null });
    assert.deepEqual(readHash("#not-a-day/zz"), { day: null, game: null });
    assert.deepEqual(readHash("#2026-12-03/f7b3d7728729"), { day: "2026-12-03", game: "f7b3d7728729" });
  });

  await check("a search lives in the fragment; an older ?q= or ?code= link moves there", () => {
    assert.equal(searchHash("ebay paper spout"), "#q=ebay%20paper%20spout", "protocol.md's example");
    assert.deepEqual(readHash(searchHash("e4")), { day: null, game: null }, "#q= is not a day");
    assert.deepEqual(searchOf("https://chessfax.com/#q=ebay%20paper%20spout"), { q: "ebay paper spout", replace: null });
    assert.deepEqual(searchOf("https://chessfax.com/?q=1.%20f3%20e5"), { q: "1. f3 e5", replace: "/#q=1.%20f3%20e5" });
    assert.deepEqual(searchOf("https://chessfax.com/?code=ebay%20paper%20spout"), { q: "ebay paper spout", replace: "/#q=ebay%20paper%20spout" });
    assert.deepEqual(searchOf("https://chessfax.com/?q=e4&code=ebay"), { q: "e4", replace: "/#q=e4" }, "?q= before ?code=");
    assert.deepEqual(searchOf("https://chessfax.com/?sample&q=e4&check=1#2026-12-01"), { q: "e4", replace: "/?sample&check=1#q=e4" }, "the other parameters stay as written");
    assert.deepEqual(searchOf("https://chessfax.com/?q=#2026-12-01"), { q: null, replace: "/#2026-12-01" }, "an empty ?q= leaves the address");
    assert.deepEqual(searchOf("https://chessfax.com/?check=1#2026-12-01"), { q: null, replace: null });
    assert.deepEqual(searchOf("https://chessfax.com/#q=%E0%A4%A"), { q: null, replace: null });
  });

  await check("the page says why the log could not be read", () => {
    assert.equal(logFailure(Object.assign(new Error("/v2/log answered 404"), { status: 404 })), "The log is not published yet.");
    // An outage says that Games in progress are safe (PV41); a log not yet published is no outage.
    const safe = "Games in progress are safe; they continue when ChessFax is back.";
    assert.equal(logFailure(new TypeError("Failed to fetch")), `The log could not be reached. ${safe}`);
    assert.equal(logFailure(Object.assign(new Error("/v2/log answered 500"), { status: 500 })), `The log could not be read: /v2/log answered 500. ${safe}`);
    assert.equal(dayFailure(Object.assign(new Error("/v2/log/2026-12-03 answered 503"), { status: 503 })), `could not be read: /v2/log/2026-12-03 answered 503. ${safe}`);
  });

  await check("a redacted entry reads as moves not shown", async () => {
    const e = readEntry(removed);
    assert.equal(e.redacted, true);
    const f = dayFigures(FIXTURES["three-days"]().records["2026-12-03"].entries.map(readEntry));
    assert.equal(f.games, 3);
    assert.equal(f.covered, 2);
    assert.deepEqual(f.endings.map((r) => r[0]).sort(), ["Draw agreed", "Lost on time"]);
  });

  await check("a draw on time reads as a draw and counts under its own label", async () => {
    const e = readEntry(loneKing);
    assert.equal(e.endingText, "Draw: time ran out against a lone king");
    assert.equal(e.result, "½-½");
    assert.equal(readEntry(scandi).endingText, "Lost on time");
    const f = dayFigures([loneKing, scandi, agreed].map(readEntry));
    assert.deepEqual(f.endings, [["Draw agreed", 1], ["Draw: time ran out against a lone king", 1], ["Lost on time", 1]]);
    const { record, listed } = served("2026-12-01", ZERO, [loneKing]);
    assert.deepEqual((await verifyDay(record, listed, ZERO)).entries, ["verified"]);
  });

  await check("a log before the Relay's first heartbeat (first: null) reads well", () => {
    const { log } = FIXTURES["before-heartbeat"]();
    const head = latestHeading(log, new Date("2026-12-04T12:00:00Z"));
    assert.equal(head.title, "Yesterday");
    assert.match(head.note, /^No day has been sealed yet\. The log starts with the Relay's first heartbeat/);
  });

  await check("the empty log and an empty day read well", () => {
    const { log } = FIXTURES.empty();
    const head = latestHeading(log, new Date("2026-12-04T12:00:00Z"));
    assert.equal(head.title, "Yesterday");
    assert.match(head.note, /^No day has been sealed yet\. The log starts on 4 Dec 2026\./);
    const f = dayFigures([]);
    assert.deepEqual(figureList(f).map(([value, label]) => [value, label]), [
      ["0", "Games yesterday"],
      ["0", "Moves yesterday"],
      ["—", "days per Game"],
      ["—", "by checkmate"],
    ]);
    const oneDay = dayFigures([readEntry(agreed)]);
    assert.equal(oneDay.daysPerGame, 1);
    assert.deepEqual(figureList(oneDay)[2].slice(0, 2), ["1", "day per Game"], "one day, singular");
    assert.equal(figureList(dayFigures([readEntry(fools)]), "on 3 Dec")[0][1], "Game on 3 Dec");
    const three = FIXTURES["three-days"]().log;
    assert.equal(latestHeading(three, new Date("2026-12-04T00:10:00Z")).title, "Yesterday, 3 Dec 2026");
    assert.equal(latestHeading(three, new Date("2026-12-09T00:10:00Z")).title, "Latest sealed day, 3 Dec 2026");
  });

  await check("the board draws the Tool's shades, marks and coordinates", () => {
    const g = replay(FOOLS);
    const last = g.plies.at(-1);
    const svg = boardSvg({ board: last.pos.board, lastMove: last, check: 4 });
    assert.equal((svg.match(/fill="#b2b2b2"/g) ?? []).length, 2, "two last-move squares");
    assert.equal((svg.match(/<rect [^>]*width="3.6" height="12.6"\/>/g) ?? []).length, 8, "four corners on each");
    assert.match(svg, /<circle [^>]*r="18" [^>]*stroke="#1e1e1e" stroke-width="4.95"/, "the check ring");
    assert.ok(!/>e<\/text>/.test(svg), "no file letter on the checked king's square (K1)");
    assert.ok(/>a<\/text>/.test(svg) && />8<\/text>/.test(svg), "coordinates elsewhere");
    assert.equal((svg.match(/<use /g) ?? []).length, 32);
  });

  await check("a step glides the piece moved: the rook too when castling, the pawn's square for a promotion, backwards in reverse", () => {
    const sq = (name) => "abcdefgh".indexOf(name[0]) + 8 * (Number(name[1]) - 1);
    const g = (piece, from, to) => ({ piece, from: sq(from), to: sq(to) });
    const plies = (uci) => replay(uci).plies;
    const opening = plies(["e2e4"]);
    assert.deepEqual(glides(opening, 0, 1), [g("P", "e2", "e4")], "a Move");
    assert.deepEqual(glides(opening, 1, 0), [g("P", "e4", "e2")], "backwards, the same piece the other way");
    const castle = plies(["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "e1g1"]);
    assert.deepEqual(glides(castle, 6, 7), [g("K", "e1", "g1"), g("R", "h1", "f1")], "castling moves the rook too");
    assert.deepEqual(glides(castle, 7, 6), [g("K", "g1", "e1"), g("R", "f1", "h1")]);
    const long = plies(["d2d4", "d7d5", "b1c3", "b8c6", "c1f4", "c8f5", "d1d2", "d8d7", "e1c1", "e8c8"]);
    assert.deepEqual(glides(long, 8, 9), [g("K", "e1", "c1"), g("R", "a1", "d1")], "castling long");
    assert.deepEqual(glides(long, 9, 10), [g("k", "e8", "c8"), g("r", "a8", "d8")]);
    const promotion = plies(["a2a4", "b7b5", "a4b5", "a7a6", "b5a6", "c8b7", "a6b7", "g8f6", "b7a8q"]);
    assert.deepEqual(glides(promotion, 8, 9), [g("Q", "b7", "a8")], "the queen comes from the pawn's square; the rook taken just goes");
    assert.deepEqual(glides(promotion, 9, 8), [g("P", "a8", "b7")], "backwards it is a pawn again");
    const passant = plies(["e2e4", "a7a6", "e4e5", "d7d5", "e5d6"]);
    assert.deepEqual(glides(passant, 4, 5), [g("P", "e5", "d6")], "en passant: the pawn taken just goes");
    assert.deepEqual(glides(passant, 5, 4), [g("P", "d6", "e5")]);
    assert.deepEqual(glides(castle, 0, 7), [], "nothing glides on a jump");
    assert.deepEqual(glides(castle, 3, 3), []);
  });

  const words = parseWordList(await readFile(join(PUBLIC, WORDLIST_FILE), "utf8"));

  await check("the word list is the EFF short list 1, byte for byte", async () => {
    const bytes = await readFile(join(PUBLIC, WORDLIST_FILE));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), WORDLIST_SHA256);
    assert.equal(WORDLIST_SHA256, "8f5ca830b8bffb6fe39c9736c024a00a6a6411adb3f83a9be8bfeeb6e067ae69");
    assert.equal(words.length, 1296);
    assert.deepEqual([words[0], words[364], words[1295]], ["acid", "ebay", "zoom"]);
  });

  // The phone checks its own copy against protocol/ (LogCodeTest), so neither side reads the other's.
  await check("the page's word list is protocol's, byte for byte", async () => {
    const source = await readFile(join(PROTOCOL, codeVectors.wordList));
    const page = await readFile(join(PUBLIC, WORDLIST_FILE));
    assert.equal(codeVectors.wordList, WORDLIST_FILE);
    assert.equal(codeVectors.wordListSha256, WORDLIST_SHA256);
    assert.ok(page.equals(source), "public and protocol/ differ");
  });

  await check("Log codes pass protocol's vectors", () => {
    assert.equal(codeVectors.cases.length, 2);
    for (const c of codeVectors.cases) {
      assert.equal(sha(c.gameId), c.game);
      assert.equal(parseInt(c.game.slice(0, 10), 16), c.n40);
      assert.equal(codeNumber(c.game), c.n);
      assert.deepEqual(digits(codeNumber(c.game)), c.indices);
      assert.equal(logCode(c.game, words), c.code);
    }
    assert.equal(logCode(sha("Vq3kR8wLx2NfT6yHc0PzaJ"), words), "ebay paper spout");
    assert.equal(codeVectors.edges.length, 4);
    for (const e of codeVectors.edges) {
      assert.equal(codeNumber(e.game), e.n, e.name);
      assert.deepEqual(digits(codeNumber(e.game)), e.indices, e.name);
      assert.equal(logCode(e.game, words), e.code, e.name);
    }
    assert.equal(logCode(hexOf(SPACE), words), "acid acid acid", "1296^3 wraps to the first");
    assert.equal(codeNumber("f".repeat(64)), (2 ** 40 - 1) % SPACE);
  });

  await check("a typed Log code is normalised, and suggestions come from the list", () => {
    assert.equal(readCode("  EBAY, paper—spout! ", words).n, 612355867);
    assert.equal(readCode("ebay.paper/spout", words).n, 612355867);
    assert.equal(readCode("ebay paper", words).n, null);
    assert.equal(readCode("ebay paper spout acid", words).n, null);
    assert.deepEqual(readCode("ebay papr spout", words).unknown, ["papr"]);
    const yoyo = words.indexOf("yo-yo");
    assert.ok(yoyo > 0);
    assert.equal(readCode("yo-yo acid acid", words).n, yoyo * 1296 ** 2);
    assert.equal(readCode("yo yo acid acid", words).n, yoyo * 1296 ** 2, "yo-yo survives the separator rule");
    assert.equal(logCode(hexOf(yoyo * 1296 ** 2), words), "yo-yo acid acid");
    assert.ok(suggest("eb", words).includes("ebay"));
    assert.ok(suggest("pa", words).length && suggest("pa", words).every((w) => w.startsWith("pa")));
    assert.deepEqual(suggest("", words), []);
    const { records } = FIXTURES.busy();
    const all = Object.values(records).flatMap((r) => r.entries.map((e) => ({ entry: readEntry(e), day: r.day })));
    const target = all[all.length - 1];
    const n = readCode(logCode(target.entry.gameHash, words), words).n;
    const found = findByCodeStart(all, words, readCodeStart(logCode(target.entry.gameHash, words), words).test);
    assert.ok(found.some((it) => it.entry.h === target.entry.h), "the entry is found by its code");
    assert.ok(found.every((it) => codeNumber(it.entry.gameHash) === n), "and only entries with that code");
  });

  await check("a half-typed Log code lists the Games whose code starts that way", () => {
    const code = ["ebay", "paper", "spout"];
    const passes = (text) => readCodeStart(text, words).test?.(code) ?? null;
    for (const t of ["eb", "ebay", "EBAY ", "ebay pa", "ebay, paper", "ebay paper sp", "ebay paper spout", "ebay paper spout "]) assert.equal(passes(t), true, t);
    for (const t of ["ebb", "ebay pap ", "acid", "ebay paper spouts"]) assert.notEqual(passes(t), true, t);
    assert.equal(readCodeStart("ebay papr", words).test, null, "a start no word has");
    assert.deepEqual(readCodeStart("ebay papr", words).unknown, ["papr"]);
    assert.deepEqual(readCodeStart("ebay papr ", words).unknown, ["papr"]);
    assert.equal(readCodeStart("ebay paper spout acid", words).test, null, "more than three words");
    assert.equal(readCodeStart("yo ", words).test(["yo-yo", "acid", "acid"]), true, "yo waits for -yo");
    assert.equal(readCodeStart("yo yo ac", words).test(["yo-yo", "acid", "acid"]), true);
    for (const t of ["yo-y", "yo y", "acid yo-"]) assert.ok(readCodeStart(t, words).test, `${t}: yo-yo half typed is not red`);
    assert.equal(readCodeStart("yo-y", words).test(["yo-yo", "acid", "acid"]), true);
    for (const t of ["-", "...", "?", " "]) assert.equal(readCodeStart(t, words).test, null, `${JSON.stringify(t)} is no start`);
    const { records } = FIXTURES.busy();
    const all = Object.values(records).flatMap((r) => r.entries.map((e) => ({ entry: readEntry(e), day: r.day })));
    const target = all[all.length - 1];
    const [first, second] = logCode(target.entry.gameHash, words).split(" ");
    const byFirst = findByCodeStart(all, words, readCodeStart(first, words).test);
    const byTwo = findByCodeStart(all, words, readCodeStart(`${first} ${second}`, words).test);
    assert.ok(byFirst.some((it) => it.entry.h === target.entry.h) && byTwo.some((it) => it.entry.h === target.entry.h), "found from the first word on");
    assert.ok(byFirst.every((it) => logCode(it.entry.gameHash, words).startsWith(first)), "and only Games starting so");
    assert.ok(byTwo.length <= byFirst.length);
  });

  await check("find by first Moves, in the page's own reading of SAN", () => {
    assert.deepEqual(parseSan("1. e4 e5 2. Nf3+ Nc6!?"), ["e4", "e5", "Nf3", "Nc6"]);
    assert.deepEqual(parseSan("1...e5"), ["e5"]);
    // One search box: Moves have a digit or castling; names and Log code words have neither.
    for (const t of ["e4", "1. f3 e5", "Nf3", "O-O", "o-o-o"]) assert.equal(searchKind(t), "moves", t);
    assert.deepEqual([0, 999, 1000, 25350, 1234567].map(num), ["0", "999", "1,000", "25,350", "1,234,567"]);
    for (const t of ["scale ritzy wasp", "SCALE, RITZY", "yo-yo", "e", "French", "Sicilian Najdorf"]) assert.equal(searchKind(t), "words", t);
    assert.equal(searchKind("  "), null);
    const { records } = FIXTURES["three-days"]();
    const all = Object.values(records).flatMap((r) => r.entries.map((e) => ({ entry: readEntry(e), day: r.day })));
    assert.deepEqual(findByMoves(all, ["f3", "e5", "g4", "Qh4"]).map((it) => it.entry.h), [fools.h], "no check mark needed");
    assert.deepEqual(findByMoves(all, ["e4", "d5"]).map((it) => it.entry.h), [scandi.h]);
    assert.equal(findByMoves(all, []).length, 4, "no Moves: every entry with Moves shown");
    for (const t of ["e", "E ", "exd", "N", "nf", "Bx", "kx"]) assert.ok(moveStart(t), t);
    for (const t of ["t", "tin", "ebay", "nfx3", "e e", "z"]) assert.equal(moveStart(t), null, t);
    assert.deepEqual(findByMoveStart(all, "f").map((it) => it.entry.h), [fools.h], "f finds 1. f3");
    const illegal = { entry: readEntry({ ...FIXTURES["three-days"]().records[Object.keys(FIXTURES["three-days"]().records)[0]].entries.find((x) => !x.redacted), moves: ["e2e5", "e7e5"] }) };
    assert.deepEqual(findByMoveStart([illegal, ...all], "e").includes(illegal), false, "a Game whose first Move is not legal is skipped, not thrown on");
    assert.ok(findByMoveStart(all, "n").every((it) => /^[bg]1/.test(it.entry.moves[0])), "n finds knight Moves only");
    assert.deepEqual(findByMoveStart(all, moveStart("E")).map((it) => it.entry.h).sort(), all.filter((it) => !it.entry.redacted && it.entry.moves[0]?.startsWith("e2")).map((it) => it.entry.h).sort(), "any case");
    assert.equal(findByMoves(all, ["a3"]).length, 0);
  });

  await check("a live Game is counted, never timed", () => {
    const e = readEntry(live);
    assert.equal(e.kind, "live");
    assert.equal(e.timeControl, "Live, 5 min + 3 s per move");
    const f = dayFigures([castles, fools, live].map(readEntry));
    assert.equal(f.games, 3);
    assert.deepEqual(f.kinds, { correspondence: 2, live: 1 });
    assert.equal(f.daysPerGame, 4, "the mean of 6 and 2: the live Game is left out");
    assert.deepEqual(figureList(f).at(-1).slice(0, 2), ["1", "live Game"]);
    assert.equal(dayFigures([readEntry(live)]).daysPerGame, null);
  });

  const browser = await chrome();
  if (!browser) {
    if (process.env.CI) throw new Error("the browser checks need Chrome: set CHROME");
    console.log("skip - the browser checks: no Chrome found (set CHROME)");
    return results;
  }
  // [host] loads the page under another name (mapped to 127.0.0.1); the paths it asked for are kept.
  let seen = [];
  const page = async (fixture, query = "", { host = "127.0.0.1" } = {}) => {
    const server = await serve(fixture, 0, true);
    try {
      const rules = host === "127.0.0.1" ? [] : [`--host-resolver-rules=MAP ${host} 127.0.0.1`];
      return await browser(`http://${host}:${server.address().port}/${query}`, rules);
    } finally {
      seen = server.seen;
      server.close();
    }
  };
  const text = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/g, " ");
  const attrs = (html) => [...html.matchAll(/(?:data-tip|aria-label|title|placeholder)="([^"]*)"/g)].map((m) => m[1]).join(" ");
  const count = (html, re) => (html.match(re) ?? []).length;

  await check("(browser) the panel opens and holds the explanation", async () => {
    const closed = await page("busy");
    assert.match(closed, /<aside [^>]*id="about"[^>]*inert/);
    assert.ok(!/<body class="open"/.test(closed));
    const html = await page("busy", "?about=1");
    assert.match(html, /<body class="open"/);
    assert.ok(!/<aside [^>]*id="about"[^>]*inert/.test(html), "the open panel is not inert");
    assert.match(html, /id="what" aria-expanded="true"/);
    for (const label of ["The phones and the Relay", "Never sends your opponent's name", "Checks every Move by the chess rules", "Keeps the clock", "Seals and publishes the log each day", "The Relay's record", "The log entry", "sample values"]) assert.ok(html.includes(label), label);
    const about = html.match(/<aside [^>]*id="about"[^>]*>([\s\S]*?)<\/aside>/)?.[1] ?? "";
    assert.equal((about.match(/class="chip/g) ?? []).length, 7, "two chips a phone, three for the Relay");
    for (const stale of ["No chess rules", "not checked", "as Seat W sent it", "Rules state", "Contact", "referee"]) assert.ok(!about.includes(stale), stale);
    assert.match(about, /<b id="protocol">3\.2<\/b>/, "the protocol version, as /health says it");
    assert.match(html, /<dd id="sCode">ebay paper spout<\/dd>/, "the sample's Log code, from the word list");
  });

  await check("(browser) no banned words in the page's copy", async () => {
    const banned = /\b(permanent\w*|forever|remov\w*|delet\w*|request\w*|the day after|contact\w*|redact\w*|stays|who holds)\b/i;
    const states = [["busy", "?about=1"], ["three-days", "?about=1#2026-12-03"], ["unpublished", ""], ["empty", ""], ["quiet", ""], ["before-heartbeat", ""], ["busy", "?code=ebay%20paper%20spout"], ["busy", "?q=e4"]];
    for (const [fixture, query] of states) {
      const html = await page(fixture, query);
      const copy = text(html) + " " + attrs(html);
      assert.ok(!banned.test(copy), `${fixture}${query}: "${copy.match(banned)?.[0]}"`);
      // Required, not banned: ChessFax says it is independent of Light, in the panel of every state.
      const about = html.match(/<aside [^>]*id="about"[^>]*>([\s\S]*?)<\/aside>/)?.[1] ?? "";
      assert.ok(text(about).includes(INDEPENDENT), `${fixture}${query}: the panel says ChessFax is independent of Light`);
    }
    assert.match(await page("three-days", "#2026-12-03"), /Moves not shown/, "a redacted entry still shows as such");
  });

  await check("(browser) a log with no Games yet says so; one day draws the calendar, labelled, but no chart", async () => {
    const html = await page("quiet");
    assert.match(html, /<p class="note" id="note" aria-live="polite">No Games in the log yet\. Each online Game is added after it ends\.<\/p>/);
    assert.ok(html.includes("No Games to replay yet."), "the caption under the board");
    assert.ok(!html.includes("Pick a Game to replay it."));
    assert.match(html, /<div class="viewer none" id="viewer">/, "the board is dimmed");
    assert.match(html, /<p class="lbl callbl" id="calLabel">Days sealed<\/p>\s*<div class="calwrap" id="cal" style="[^"]*">/, "the calendar, labelled, for one sealed day");
    assert.ok(!html.includes('class="spark"'), "no Games-per-day chart");
    assert.match(html, /<b>—<\/b><span>days per Game<\/span>/);
    assert.ok(!/<b>none<\/b>/.test(html));
    const busy = await page("busy");
    assert.match(busy, /<p class="note" id="note" aria-live="polite" hidden="">/, "with Games, no note");
    assert.match(busy, /class="spark"/);
    assert.match(busy, /<div class="calwrap" id="cal" style="[^"]*">/, "the calendar, shown");
    assert.match(busy, /<div class="viewer" id="viewer">/);
    assert.match(busy, /<div class="games more" id="games">/, "a long list fades at its foot");
  });

  await check("(browser) ?sample= shows a sample with a banner and never asks the Relay", async () => {
    // Served by the "unpublished" fixture: the Relay has no log, so anything shown comes from the sample.
    const html = await page("unpublished", "?sample&check=1");
    assert.match(html, /<div class="samplebar" id="samplebar" role="status">Sample data, not real Games\. <a id="sampleLeave" href="\/\?check=1">Leave the sample<\/a><\/div>/);
    assert.match(html, /<body class="sample/);
    assert.match(html, /70\/70 days match/, "Check runs on the sample's own Fingerprints");
    assert.match(html, /<b>109<\/b><span>Games, all time<\/span>/);
    assert.ok(seen.includes("/sample/full.json"), "the sample file was read");
    assert.deepEqual(seen.filter((p) => p === "/health" || p.startsWith("/v")), [], "no Relay request");
    const lone = await page("unpublished", "?sample=lone-king");
    assert.match(lone, /Draw: time ran out against a lone king/);
    const off = await page("busy", "?sample=busy");
    assert.match(off, /id="samplebar" role="status" hidden/, "an unknown sample is ignored");
    assert.ok(seen.includes("/v3/log"), "and the real log is read");
  });

  await check("(browser) ?sample=huge builds two years in the browser, and they verify", async () => {
    const t = Date.now();
    const html = await page("unpublished", "?sample=huge&check=1");
    const took = Date.now() - t;
    assert.match(html, /<b>730<\/b><span>days<\/span>/, "the strip says days; Days sealed labels the calendar");
    assert.match(html, /<b>25,350<\/b><span>Games, all time<\/span>/, "with a thousands separator");
    assert.match(html, /<b>80<\/b><span>Games (yesterday|on 4 Dec)<\/span>/, "the last day's 80 Games");
    assert.match(html, /730\/730 days match/, "Check over every built day");
    assert.deepEqual(seen.filter((p) => p === "/health" || p.startsWith("/v") || p.startsWith("/sample/")), [], "nothing fetched for it");
    assert.ok(took < 20000, `built and checked in ${took} ms`);
  });

  await check("(browser) the sample switch shows on staging and this machine, never on production", async () => {
    const local = await page("busy", "?sample=short");
    assert.ok(local.includes('<p class="samples" id="samples">Sample: <a href="/">Off</a> / <a href="/?sample">Full</a> / <b aria-current="page">Short</b> / <a href="/?sample=empty">Empty</a> / <a href="/?sample=lone-king">Lone king</a> / <a href="/?sample=famous">Famous</a> / <a href="/?sample=follows">Follows</a> / <a href="/?sample=huge">Huge</a></p>'), "the switch, in the owner's words");
    const staging = await page("busy", "", { host: "staging.chessfax.com" });
    assert.match(staging, /id="samples"/, "on a staging host");
    assert.match(staging, /<footer class="pagefoot"><p class="samples"/, "the footer shows, holding the switch");
    for (const host of ["chessfax.test", "chess-relay.example.test"]) {
      const prod = await page("busy", "?sample", { host });
      assert.ok(!/id="samples"|Sample: /.test(prod), `no switch on ${host}`);
      assert.match(prod, /<footer class="pagefoot" hidden="">/, `an empty footer stays hidden on ${host}`);
      assert.match(prod, /<div class="samplebar" id="samplebar" role="status">/, `the parameter still works on ${host}`);
    }
  });

  await check("(browser) Check turns every day green on the busy fixture", async () => {
    const html = await page("busy", "?check=1");
    assert.equal(count(html, /<div data-day="[^"]+"[^>]*class="(?:sel )?ok"/g), 70, "every Fingerprint");
    assert.equal(count(html, /<button type="button" data-day="[^"]+"[^>]*class="ok"/g), 70, "every day of the calendar");
    assert.equal(count(html, /class="bad"/g), 0);
    assert.match(html, /70\/70 days match/);
  });

  await check("(browser) Check turns a tampered day red, through the page's own wiring", async () => {
    const html = await page("tampered", "?check=1");
    assert.match(html, /<div data-day="2026-12-01"[^>]*class="bad"/, "its Fingerprint chip");
    assert.match(html, /<button type="button" data-day="2026-12-01"[^>]*class="bad"/, "its calendar day");
    assert.equal(count(html, /<div data-day="[^"]+"[^>]*class="(?:sel )?ok"/g), 2, "the other two days still match");
    assert.match(html, /2\/3 days match/);
    const day = await page("tampered", "#2026-12-01");
    assert.match(day, /Entry does not match/, "the changed entry is marked in the day's list");
  });

  await check("(browser) a word list with another SHA-256 gives no Log codes", async () => {
    const html = await page("bad-wordlist", "?about=1#2026-12-01");
    assert.match(html, /<p class="fcap bad-c" id="wlnote" role="status">The word list could not be read\.<\/p>/);
    assert.ok(!/<input id="q"[^>]*disabled/.test(html), "the search box still finds Moves");
    const listed = /Log code <span class="code">/;
    assert.ok(!listed.test(html), "no Game shows a code");
    assert.match(html, /<dd id="sCode"><\/dd>/, "nor the panel's sample");
    const good = await page("three-days", "#2026-12-01");
    assert.match(good, /id="wlnote" role="status" hidden/);
    assert.match(good, listed, "with the list, the Game shown does");
  });

  await check("(browser) find by first Moves and by Log code", async () => {
    const q = await page("busy", "?q=1.%20f3%20e5");
    assert.match(q, /<b id="dayName">\d+ Games?<\/b><span id="dayCount" aria-live="polite"><\/span>/, "the heading counts; the Moves are in the box");
    assert.ok(count(q, /Barnes Opening/g) > 1);
    const target = readEntry(FIXTURES.busy().records["2026-12-03"].entries[0]);
    const code = logCode(target.gameHash, words);
    const c = await page("busy", `?code=${encodeURIComponent(code.toUpperCase().replace(/ /g, ", "))}`);
    assert.match(c, /<b id="dayName">\d+ Games?<\/b>/, "the heading counts, not the code again");
    assert.ok(c.includes(`Log code <span class="code">${code}</span>`), "the matching Game, replayed with its code");
    const older = await page("busy", `?code=${encodeURIComponent(code)}`);
    assert.ok(older.includes(`Log code <span class="code">${code}</span>`), "?code= still works");
    const first = code.split(" ")[0];
    const half = await page("busy", `?q=${encodeURIComponent(first)}`);
    const n = Object.values(FIXTURES.busy().records).flatMap((r) => r.entries.map(readEntry)).filter((e) => !e.redacted && logCode(e.gameHash, words).startsWith(first + " ")).length;
    assert.match(half, new RegExp(`<b id="dayName">${n} Games?</b>`), `one word lists the ${n} Games whose code starts with it`);
    assert.match(half, /autocorrect="off" autocapitalize="none"/, "phones leave the words as typed");
    // One letter lists Games at once: "t" by Log code; "e" both by first Move (e4, e3) and by Log code.
    const entries = Object.values(FIXTURES.busy().records).flatMap((r) => r.entries.map(readEntry)).filter((e) => !e.redacted);
    const startsT = entries.filter((e) => logCode(e.gameHash, words).startsWith("t")).length;
    assert.match(await page("busy", "?q=t"), new RegExp(`<b id="dayName">${startsT} Games?</b>`), `"t" lists the ${startsT} Games whose code starts with t`);
    // A file letter with Games in both groups in the busy fixture.
    const fileOf = (x) => x.moves[0].slice(0, 1);
    const letter = [..."abcdefgh"].find((l) => entries.some((x) => x.moves[0]?.[0] === l && x.moves[0][1] === "2") && entries.some((x) => logCode(x.gameHash, words).startsWith(l)));
    assert.ok(letter, "the busy fixture has a letter with Games in both groups");
    const byMove = entries.filter((x) => x.moves[0]?.[1] === "2" && fileOf(x) === letter);
    const byCode = entries.filter((x) => logCode(x.gameHash, words).startsWith(letter));
    const both = new Set([...byMove, ...byCode].map((x) => x.h)).size;
    const e = await page("busy", `?q=${letter}`);
    assert.match(e, new RegExp(`<b id="dayName">${both} Games?</b>`), "each Game counted once, even in both groups");
    assert.ok(e.includes(`<p class="glbl" aria-hidden="true">First Move \u00b7 ${byMove.length}`) && e.indexOf(">First Move \u00b7") < e.indexOf(">Log code \u00b7"), "the first Move group, then the Log code group");
    assert.ok(e.includes(`<p class="glbl" aria-hidden="true">Log code \u00b7 ${byCode.length}`));
    assert.match(e, /<div class="grp" role="group" aria-label="First Move, \d+ Games?/, "groups are named for screen readers");
    const red = await page("busy", "?q=zzz");
    assert.match(red, /<input id="q"[^>]*class="bad"/, "a start no word has turns the box red");
    assert.ok(red.includes("not in the word list: zzz"));
    assert.doesNotMatch(await page("busy", "?q=-"), /<b id="dayName">\d+ Games?<\/b>/, "only a separator searches nothing");
    const frag = await page("busy", "#q=1.%20f3%20e5");
    assert.ok(count(frag, /Barnes Opening/g) > 1, "#q= searches as ?q= did");
    const asked = seen.filter((u) => u === "/health" || u.startsWith("/v"));
    assert.ok(asked.length > 1 && asked.every((u) => ["/health", "/v3/log", "/v3/log/day"].includes(u)), `the Relay is asked only GET /v3/log and POST /v3/log/day, with no query: ${asked.join(", ")}`);
  });

  await check("(browser) find Games by an opening or famous Game's name, beside the Log codes", async () => {
    const french = await page("busy", "#q=French");
    assert.match(french, /<span class="op">French Defense: Classical Variation, Burn Variation, Main Line<\/span>/, "French finds the French Defense");
    assert.match(french, /<b id="dayName">1 Game<\/b>/);
    const najdorf = await page("busy", "#q=Sicilian%20Najdorf");
    assert.match(najdorf, /<b id="dayName">1 Game<\/b>/);
    assert.ok(najdorf.includes("Sicilian Defense: Najdorf Variation, English Attack"));
    const opera = await page("famous-all", "#q=Opera");
    assert.match(opera, /<span class="op">The Opera Game: Morphy–Duke of Brunswick and Count Isouard, Paris 1858<\/span>/);
    // A start of three letters that is both in a name and a Log code's start lists both groups.
    const busy = Object.values(FIXTURES.busy().records).flatMap((r) => r.entries).filter((e) => !e.redacted).map((e) => ({ entry: readEntry(e) }));
    const start = ["gam", "que", "ita", "kin", "fre", "sic", "sca", "def", "ope", "bar", "pa", "mat", "fool"].find((t) => t.length >= 3 && findByName(busy, t).length && busy.some((it) => logCode(it.entry.gameHash, words).startsWith(t)));
    assert.ok(start, "the busy fixture has a start in both a name and a Log code");
    const both = await page("busy", `?q=${start}`);
    assert.ok(both.indexOf(">Opening or famous Game \u00b7") > 0 && both.indexOf(">Opening or famous Game \u00b7") < both.indexOf(">Log code \u00b7"), `"${start}": the name group, then the Log code group`);
    const html = await page("busy");
    assert.match(html, /placeholder="Moves, opening, famous Game or Log code"/);
    assert.match(html, /aria-label="Find Games by their first Moves \(e4 e5\), their opening \(French, Sicilian Najdorf\), a famous Game \(Opera\) or their Log code \(three words\)"/);
  });

  await check("(browser) the replay's caption shows the Game's Log code", async () => {
    const code = logCode(scandi.game, words);
    assert.match(code, /^[a-z-]+ [a-z-]+ [a-z-]+$/);
    const html = await page("three-days", `#2026-12-03/${scandi.h.slice(0, 12)}`);
    const status = html.slice(html.indexOf('id="status"'), html.indexOf('id="moves"'));
    assert.ok(status.includes("Lost on time"), "the Scandinavian is the Game shown");
    assert.ok(status.includes(`<span>Log code <span class="code">${code}</span></span>`), `its code ${code}, labelled`);
    assert.ok(status.includes("<span>7 days per move</span>") || /<span>\d+ days? per move<\/span>/.test(status), "and its time control");
    const vector = sha("Vq3kR8wLx2NfT6yHc0PzaJ");
    assert.equal(logCode(vector, words), "ebay paper spout", "the code comes from the vector-checked function");
    const bad = await page("bad-wordlist", `#2026-12-03/${scandi.h.slice(0, 12)}`);
    assert.ok(!bad.includes('class="code"'), "no code without a checked word list");
  });

  await check("(browser) no hover text on rows, days, figures or the chart; rows show their Move count", async () => {
    const html = await page("busy");
    const main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
    const tipped = [...main.matchAll(/<(\w+)[^>]*data-tip=/g)].map((m) => m[0].slice(0, 60));
    assert.deepEqual(tipped.filter((t) => !t.startsWith('<p class="lbl"')), [], "only the Fingerprints label keeps one");
    assert.ok(!/class="sfig" tabindex/.test(main), "figures are not Tab stops");
    assert.match(main, /class="spark"/, "the Games-per-day chart stays");
    assert.match(main, /<small class="meta">\d+ Moves? · \d+ days?<\/small>/, "Move count and days on a row");
    assert.match(main, /<button type="button" class="link ok-c" data-fp="2026-12-03">verified<\/button>/, "verified goes to the day's Fingerprint");
    assert.match(main, /<div data-day="2026-12-03" role="button" tabindex="0" aria-label="3 Dec 2026, 6 Games, Fingerprint [0-9a-f]{64}" class="sel"/, "the day shown, outlined");
    assert.match(main, /<p class="fpline" id="fpline">3 Dec 2026: Fingerprint <code>[0-9a-f]{64}<\/code>, day before <code>[0-9a-f]{64}<\/code><\/p>/, "its Fingerprints in full");
    assert.ok(!/Runs in your browser/.test(main), "no privacy note on the search box");
    assert.equal(count(main, /<input id="q"/g), 1, "one search box");
    assert.equal(count(main, /<input id="code"/g), 0);
  });

  await check("(browser) a famous Game shows its label in the list and its opening in the replay", async () => {
    const html = await page("famous", "#2026-12-06");
    assert.match(html, /<span class="op">The Immortal Game: Anderssen–Kieseritzky, London 1851<\/span>/, "the row names the famous Game");
    assert.match(html, /class="famous"><span class="res">[^<]*<\/span><span class="op">The Immortal Game/, "a whole replay's row is shaded as one");
    assert.match(html, /<span><b>1-0<\/b><\/span><span><span class="famous-c">The Immortal Game: Anderssen–Kieseritzky, London 1851<\/span><\/span><span>Checkmate, by bishop on e7<\/span>/, "the replay's last caption names it");
    assert.ok(seen.includes("/openings.json") && seen.includes("/famous.json"), "the names were read");
    const quiet = await page("empty");
    assert.ok(!seen.includes("/openings.json"), "a log with no day to show never reads the names");
  });

  await check("(browser) a Game that follows a famous Game says so in the list and marks where it leaves", async () => {
    const { id, moves, ending, result } = FOLLOWS.find((x) => x.id === "opera");
    const opera = entry({ id: `follows ${id}`, moves, dayOf: moves.map(() => 1), endDay: 1, ending, result });
    const html = await page("follows", `#2026-12-06/${opera.h.slice(0, 12)}`);
    assert.match(html, /<span class="op">Follows the Opera Game to 12…Rd8<\/span>/, "the row says what it follows");
    assert.match(html, /<span class="op">Follows Lasker–Bauer to its last Move<\/span>/);
    assert.match(html, /<button type="button" data-i="\d+" aria-pressed="(true|false)" class="follows"><span class="res">[^<]*<\/span><span class="op">Follows the Opera Game/, "a follow's row is shaded as one");
    assert.doesNotMatch(html, /class="follows"><span class="res">[^<]*<\/span><span class="op">Philidor/, "theory alone is not shaded");
    assert.match(html, /<span class="op">Philidor Defense[^<]*<\/span>/, "theory alone keeps its opening name");
    assert.match(html, /<button type="button" data-k="\d+" class="leaves" title="Leaves [^"]+ here"/, "the replay marks the Move that leaves it");
  });

  await check("(browser) one way through time: wheel, trackpad and finger on the board, clicks and keys; the Move list scrolls as a list", async () => {
    const server = await serve("famous", 0, true);
    const d = await drive(`http://127.0.0.1:${server.address().port}/#2026-12-06`);
    try {
      await d.until(`document.querySelector("#moves button[data-k]")`);
      const at = () => d.evaluate(`Number(document.getElementById("board").getAttribute("aria-valuenow"))`);
      const settle = () => new Promise((r) => setTimeout(r, 400));
      const end = await at();
      assert.equal(end, 45, "the Immortal Game opens at its last Move");
      assert.equal(await d.evaluate(`document.getElementById("board").getAttribute("aria-valuetext")`), "Move 23, White: Be7#");
      assert.equal(await d.evaluate(`document.querySelectorAll("#slider, #prev, #next, .scrub").length`), 0, "no slider and no on-screen arrows");
      const captured = () => d.evaluate(`document.querySelector("#captured svg").getAttribute("aria-label")`);
      assert.equal(await captured(), "Captured by White: three pawns. Captured by Black: two pawns, a bishop, two rooks, a queen. Black is ahead by 21.");
      await d.wheel("#board", -100);
      assert.equal(await at(), 44, "a wheel's notch over the board is one Move back");
      const scrollY = await d.evaluate("scrollY");
      await d.wheel("#board", 100);
      assert.equal(await at(), 45, "and one forward");
      assert.equal(await d.evaluate("scrollY"), scrollY, "the page did not scroll");
      for (let i = 0; i < 10; i++) await d.wheel("#board", -12);
      assert.equal(await at(), 42, "a trackpad's 120 px is three steps of 40, not ten");
      assert.equal(await d.evaluate(`document.querySelector('#moves [aria-current="true"]').dataset.k`), "42", "the list highlights the Move shown");
      assert.notEqual(await captured(), "Captured by White: three pawns. Captured by Black: two pawns, a bishop, two rooks, a queen. Black is ahead by 21.", "the captured row follows the Move shown");
      await settle();
      const listTop = () => d.evaluate(`document.getElementById("moves").scrollTop`);
      const top0 = await listTop();
      assert.ok(top0 > 0, "the Immortal Game's list is taller than its view, so it can scroll");
      for (let i = 0; i < 4; i++) await d.wheel("#moves", -100);
      await settle();
      assert.equal(await at(), 42, "the wheel over the Move list does not step");
      assert.ok((await listTop()) < top0, "it scrolls the list");
      assert.equal(await d.evaluate(`document.getElementById("moves").classList.contains("scrubs")`), false, "the list keeps the browser's own touch scrolling");
      await d.swipe("#board", 0, 120);
      assert.equal(await at(), 37, "a finger dragged down the board goes back, 24 px a step");
      await d.swipe("#moves", 48, 0);
      await d.swipe("#moves", 0, -96);
      assert.equal(await at(), 37, "a finger on the Move list does not step");
      // The swipe's fling ends before the wheel takes over.
      await new Promise((r) => setTimeout(r, 1500));
      for (let i = 0; i < 20; i++) await d.wheel("#moves", -100);
      await settle();
      assert.equal(await listTop(), 0, "the list scrolled to its top");
      await d.wheel("#board", 100);
      await settle();
      const view = () => d.evaluate(`(() => { const m = document.getElementById("moves"), b = m.querySelector('[aria-current="true"]'); return { top: b.offsetTop - m.scrollTop, bottom: m.scrollTop + m.clientHeight - b.offsetTop - b.offsetHeight }; })()`);
      const v = await view();
      assert.ok(v.top >= 0 && v.bottom >= -1 && v.bottom < 2, `a step brings the Move shown just into view at the list's foot, no further (${JSON.stringify(v)})`);
      const shown = await listTop();
      await d.wheel("#board", -100);
      await settle();
      assert.equal(await at(), 37);
      assert.equal(await listTop(), shown, "a step to a Move already in view leaves the list where it is");
      await d.evaluate(`document.getElementById("board").focus(), 0`);
      await d.key("Home");
      assert.equal(await at(), 0, "Home on the focused board goes to the start");
      await d.key("ArrowRight");
      await d.key("ArrowDown");
      assert.equal(await at(), 2, "arrows step");
      await settle();
      await d.click('#moves button.num[data-to="5"]');
      assert.equal(await at(), 5, "a Move number jumps to its row's White Move");
      await d.click('#moves button[data-k="8"]');
      assert.equal(await at(), 8, "a Move jumps to itself");
      await d.evaluate(`document.getElementById("board").focus(), 0`);
      await d.key("End");
      assert.equal(await at(), 45, "End on the board goes to the last Move");
      await new Promise((r) => setTimeout(r, 1200));
      const end2 = await view();
      assert.ok(end2.top >= 0 && end2.bottom >= -1, `End brings the last Move into the list's view (${JSON.stringify(end2)})`);
    } finally {
      await d.close();
      server.close();
    }
  });

  await check("(browser) the replay draws its pieces from the sprite in the page (Safari blanked pieces.svg while revalidating it)", async () => {
    const server = await serve("famous", 0, true);
    const d = await drive(`http://127.0.0.1:${server.address().port}/#2026-12-06`);
    try {
      await d.until(`document.querySelector("#moves button[data-k]") && document.querySelector("#board use")?.getAttribute("href").startsWith("#")`);
      assert.ok(await d.evaluate(`[...document.querySelectorAll("#board use, #captured use")].every((u) => /^#geometric-/.test(u.getAttribute("href")) && document.getElementById(u.getAttribute("href").slice(1)))`), "every piece names a symbol in the page");
      for (let i = 0; i < 20; i++) await d.wheel("#board", -100);
      assert.ok(await d.evaluate(`[...document.querySelectorAll("#board use")].every((u) => u.getAttribute("href").startsWith("#"))`), "and still after stepping");
    } finally {
      await d.close();
      server.close();
    }
  });

  await check("(browser) a single step glides its piece; a step hard on another's heels and reduced motion do not", async () => {
    const server = await serve("famous", 0, true);
    const d = await drive(`http://127.0.0.1:${server.address().port}/#2026-12-06`);
    try {
      await d.until(`document.querySelector("#moves button[data-k]") && document.querySelector("#board use")?.getAttribute("href").startsWith("#")`);
      // Each key in its own task, [gap] ms after the one before; returns the squares gliding after the last.
      const step = (keys, gap = 30) => d.evaluate(`(async () => { const b = document.getElementById("board"); for (const [i, key] of ${JSON.stringify(keys)}.entries()) { if (i) await new Promise((r) => setTimeout(r, ${gap})); b.dispatchEvent(new KeyboardEvent("keydown", { key })); } return document.getAnimations().map((a) => a.effect.target.dataset.sq); })()`);
      const pause = () => new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(await step(["ArrowLeft"]), ["43"], "back from 23.Be7#: the bishop glides from e7 to d6");
      await pause();
      assert.deepEqual(await step(["ArrowLeft", "ArrowLeft"]), [], "a step 30 ms after the last lands at once");
      await pause();
      await d.media([{ name: "prefers-reduced-motion", value: "reduce" }]);
      assert.deepEqual(await step(["ArrowRight"]), [], "no glide under reduced motion");
    } finally {
      await d.close();
      server.close();
    }
  });

  await check("(browser) a long name is read in full in the Game list, on a desktop and a phone", async () => {
    const server = await serve("famous-all", 0, true);
    const d = await drive(`http://127.0.0.1:${server.address().port}/#2026-12-08`);
    try {
      for (const [width, height] of [[1440, 1000], [390, 900]]) {
        await d.viewport(width, height);
        await d.until(`document.querySelector("#games .op")`);
        const rows = await d.evaluate(`[...document.querySelectorAll("#games button")].map((b) => {
          const op = b.querySelector(".op"), r = op.getBoundingClientRect(), box = b.getBoundingClientRect(), meta = b.querySelector(".meta").getBoundingClientRect();
          return { text: op.textContent, whole: op.scrollHeight <= op.clientHeight + 1 && op.scrollWidth <= op.clientWidth + 1, inside: r.right <= box.right, clear: meta.top >= r.bottom - 1 || meta.left >= r.right };
        })`);
        const opera = rows.find((r) => r.text === "The Opera Game: Morphy–Duke of Brunswick and Count Isouard, Paris 1858");
        assert.ok(opera, `${width}: the Opera Game's row`);
        for (const r of rows) assert.ok(r.whole && r.inside && r.clear, `${width}: "${r.text}" is shown whole, clear of the Move count`);
      }
    } finally {
      await d.close();
      server.close();
    }
  });

  await check("(browser) a live Game replays without day labels", async () => {
    const html = await page("mixed", `#2026-12-03/${live.h.slice(0, 12)}`);
    const moves = html.slice(html.indexOf('id="moves"'), html.indexOf('id="chainrow"'));
    assert.ok(moves.includes("exd5"), "the live Game is the one shown");
    assert.ok(!/<small>day \d+<\/small>/.test(moves), "no day labels");
    assert.match(html, /Live, 5 min \+ 3 s per move/);
    assert.match(html, /<b>1<\/b><span>live Game<\/span>/, "counted");
    assert.match(html, /<b>2<\/b><span>days per Game<\/span>/, "not timed: Fool's mate alone, 2 days");
  });

  return results;
}

/** The 64-hex `game` whose first 40 bits are [n]. */
const hexOf = (n) => n.toString(16).padStart(10, "0") + "0".repeat(54);

/** A function that loads a URL in headless Chrome and returns the DOM it drew, or null without Chrome. */
const chromeBin = () =>
  [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));

async function chrome() {
  const bin = chromeBin();
  if (!bin) return null;
  return (url, extra = []) =>
    new Promise((resolve, reject) => {
      const profile = mkdtempSync(join(tmpdir(), "relay-page-"));
      const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--virtual-time-budget=10000", ...extra, "--dump-dom", url];
      if (process.platform === "linux") args.unshift("--no-sandbox");
      execFile(bin, args, { maxBuffer: 32 << 20, timeout: 90000 }, (err, stdout) => {
        rmSync(profile, { recursive: true, force: true });
        if (err) reject(err);
        else resolve(stdout);
      });
    });
}

/**
 * Opens [url] in headless Chrome and drives it over the DevTools protocol, with real wheel, touch,
 * mouse and key input: what --dump-dom cannot do. Returns null without Chrome.
 */
async function drive(url, { width = 1440, height = 1000 } = {}) {
  const bin = chromeBin();
  if (!bin) return null;
  const profile = mkdtempSync(join(tmpdir(), "relay-drive-"));
  const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", `--window-size=${width},${height}`, "about:blank"];
  if (process.platform === "linux") args.unshift("--no-sandbox");
  const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise((resolve, reject) => {
    let seen = "";
    proc.stderr.on("data", (d) => {
      seen += d;
      const m = seen.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) resolve(m[1]);
    });
    proc.on("exit", () => reject(new Error("Chrome exited before it listened")));
  });
  const target = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const sock = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (sock.onopen = resolve));
  let id = 0;
  const waiting = new Map();
  sock.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      sock.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const center = (selector) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  return {
    evaluate,
    async until(expression, ms = 20000) {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) if (await evaluate(expression)) return;
      throw new Error(`timed out waiting for ${expression}`);
    },
    async wheel(selector, deltaY, deltaX = 0) {
      const { x, y } = await center(selector);
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
    },
    async swipe(selector, dx, dy, steps = 10) {
      const { x, y } = await center(selector);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= steps; i++) await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }] });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    async click(selector) {
      const { x, y } = await center(selector);
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    },
    async key(key) {
      const code = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35 }[key];
      for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
    },
    /** Emulates CSS media [features], as [{name: "prefers-reduced-motion", value: "reduce"}]. */
    async media(features) {
      await send("Emulation.setEmulatedMedia", { features });
    },
    /** Lays the page out at [width] by [height] CSS pixels, as a phone does below 600. */
    async viewport(width, height) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    },
    async close() {
      const gone = new Promise((resolve) => proc.once("exit", resolve));
      // Browser.close lets Chrome stop its helper processes, which otherwise keep writing to the
      // profile after the main process exits (ENOTEMPTY on Linux runners).
      await Promise.race([send("Browser.close").catch(() => {}), gone]);
      const late = setTimeout(() => proc.kill(), 5000);
      await gone;
      clearTimeout(late);
      sock.close();
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

// A Position from FEN for perft: only the fields replay() keeps.
function kiwipete() {
  const [rows, side, castling, ep] = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -".split(" ");
  const board = Array(64).fill("");
  rows.split("/").forEach((row, i) => {
    let f = 0;
    for (const c of row) {
      if (/\d/.test(c)) f += Number(c);
      else board[(7 - i) * 8 + f++] = c;
    }
  });
  return { board, white: side === "w", castling, ep: ep === "-" ? -1 : 0, halfmove: 0 };
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".json": "application/json" };

const readBody = (req) => new Promise((resolve, reject) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => resolve(body));
  req.on("error", reject);
});

async function serve(name, port, quiet = false) {
  const { log, records, wordList = (bytes) => bytes } = FIXTURES[name]();
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const seen = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    seen.push(req.url);
    if (path === "/health") return json(res, 200, { status: "ok", protocol: "3.2", majors: [1, 2, 3], commit: "fda93c1e0c2d4b6a8e0f1a2b3c4d5e6f7a8b9c0d" });
    if (req.method === "GET" && path === "/v3/log") return log ? json(res, 200, log) : json(res, 404, { error: "not_found" });
    if (req.method === "POST" && path === "/v3/log/day") {
      let day = null;
      try {
        day = JSON.parse(await readBody(req)).day;
      } catch {}
      return records[day] ? json(res, 200, records[day]) : json(res, 404, { error: "not_found" });
    }
    const file = path === "/" ? "index.html" : path.slice(1);
    if (file.includes("..") || !TYPES[extname(file)]) return json(res, 404, { error: "not_found" });
    try {
      const read = await readFile(join(PUBLIC, file));
      const body = file === WORDLIST_FILE ? wordList(read) : read;
      res.writeHead(200, { "content-type": TYPES[extname(file)] });
      res.end(body);
    } catch {
      json(res, 404, { error: "not_found" });
    }
  });
  server.seen = seen;
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  if (!quiet) console.log(`serving ${name} on http://127.0.0.1:${server.address().port}/`);
  return server;
}

const args = process.argv.slice(2);
if (args[0] === "--huge-timing") {
  // By hand: how long the 730-day sample takes to build here, in Node (the browser is similar).
  const t = Date.now();
  const { log } = await hugeSample();
  console.log(`huge: ${log.days.length} days, ${log.days.reduce((s, d) => s + d.count, 0)} Games, ${Date.now() - t} ms, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
} else if (args[0] === "--samples") {
  const stale = await samples(args[1] === "--check");
  if (stale.length) {
    console.error(`relay-page: stale samples (run node scripts/relay-page-test.mjs --samples): ${stale.join(", ")}`);
    process.exit(1);
  }
  console.log(args[1] === "--check" ? "relay-page: samples match the fixtures" : `relay-page: wrote ${FILE_SAMPLES.length} samples`);
} else if (args[0] === "--serve") {
  if (!FIXTURES[args[1]]) throw new Error(`fixture is one of ${Object.keys(FIXTURES).join(", ")}`);
  await serve(args[1], Number(args[2] ?? 8787));
} else {
  const passed = await test();
  console.log(`relay-page: ${passed.length} checks passed`);
}
