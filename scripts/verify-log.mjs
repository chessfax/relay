#!/usr/bin/env node
// Verifies the Relay's Public Log from what it serves (protocol/protocol.md, "The Public Log"): every
// entry hash, the order of entries, every day's Merkle root rebuilt from its entries, every day's
// fingerprint, and the chain from the first day, as the index lists it and as the days serve it.
// Needs Node 20 or later and nothing else: the Merkle code is the page's own public/merkle.js.
//
//   node scripts/verify-log.mjs <base URL>                     verify, print one line per day
//   node scripts/verify-log.mjs <base URL> --witness-dir <dir> also write <dir>/<day>.txt
//   node scripts/verify-log.mjs --self-test                    check the hashing on a fixed log

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMPTY_ROOT, merkleRoot } from "../public/merkle.js";
import { stagingFetch } from "./staging-access.mjs";

const ZERO = "0".repeat(64);
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function canonicalTimeControl(tc) {
  if (tc.kind === "correspondence") return { kind: tc.kind, days: tc.days };
  if (tc.kind === "live") return { kind: tc.kind, base: tc.base, increment: tc.increment };
  throw new Error(`unknown Time Control kind ${JSON.stringify(tc.kind)}`);
}

export function canonicalEntry(e) {
  return JSON.stringify({
    game: e.game,
    timeControl: canonicalTimeControl(e.timeControl),
    moves: e.moves,
    days: e.days,
    endDay: e.endDay,
    ending: e.ending,
    result: e.result,
  });
}

export const entryHash = (e) => sha256(canonicalEntry(e));

/** The canonical day record (ADR 0007): its sha256 is the day's Fingerprint. */
export const canonicalDay = (day, prev, count, root) => JSON.stringify({ day, prev, count, root });

export const fingerprint = (day, prev, count, root) => sha256(canonicalDay(day, prev, count, root));

const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Problems found in one served day, given the fingerprint of the day before it. */
export async function checkDay(served, expectedPrev) {
  const problems = [];
  if (served.prev !== expectedPrev) problems.push(`prev is ${served.prev}, the day before's fingerprint is ${expectedPrev}`);
  const hashes = served.entries.map((e) => e.h);
  for (const e of served.entries) {
    if (e.redacted) continue;
    const h = entryHash(e);
    if (h !== e.h) problems.push(`entry ${e.h} hashes to ${h}`);
    if (e.moves.length !== e.days.length) problems.push(`entry ${e.h} has ${e.moves.length} moves and ${e.days.length} day numbers`);
  }
  if (hashes.some((h, i) => i > 0 && h <= hashes[i - 1])) problems.push("entries are not in strictly ascending order of hash");
  if (served.count !== hashes.length) problems.push(`count is ${served.count}, the day serves ${hashes.length} entries`);
  const root = await merkleRoot(hashes);
  if (root !== served.root) problems.push(`root is ${served.root}, rebuilt from the entries ${root}`);
  // The Fingerprint is recomputed from what the entries give, so a served count or root that does not
  // match them cannot make it check.
  const fp = fingerprint(served.day, served.prev, hashes.length, root);
  if (fp !== served.fingerprint) problems.push(`fingerprint is ${served.fingerprint}, recomputed ${fp}`);
  return problems;
}

async function getJson(url, body) {
  const response = await stagingFetch(url, body === undefined
    ? { headers: { Accept: "application/json" } }
    : { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function verify(base, witnessDir) {
  const index = await getJson(`${base}/v3/log`);
  let failed = false;
  const fail = (day, problem) => {
    console.log(`FAIL ${day}: ${problem}`);
    failed = true;
  };
  if (index.first !== null && !DATE.test(index.first ?? "")) {
    fail("index", `first is ${JSON.stringify(index.first)}, not a date`);
    return false;
  }
  let prev = ZERO;
  let expectedDay = index.first;
  for (const summary of index.days) {
    if (!DATE.test(summary.day ?? "")) {
      fail("index", `a listed day is ${JSON.stringify(summary.day)}, not a date`);
      return false;
    }
    if (summary.day !== expectedDay) fail(summary.day, `expected the next sealed day to be ${expectedDay}`);
    const served = await getJson(`${base}/v3/log/day`, { v: "3.0", day: summary.day });
    let problems;
    try {
      problems = await checkDay(served, prev);
    } catch (e) {
      problems = [`the day could not be checked: ${e.message}`];
    }
    if (served.day !== summary.day) problems.push(`the day served is ${served.day}`);
    if (served.fingerprint !== summary.fingerprint) problems.push("the index and the day disagree on the fingerprint");
    if (served.entries?.length !== summary.count) problems.push("the index and the day disagree on the count");
    if (served.root !== summary.root) problems.push("the index and the day disagree on the root");
    if (served.prev !== summary.prev) problems.push("the index and the day disagree on prev");
    // The index alone must chain too: a reader that checks one entry by its proof reads only the index.
    if (summary.prev !== prev) problems.push(`the index's prev is ${summary.prev}, the day before's fingerprint is ${prev}`);
    if (fingerprint(summary.day, summary.prev, summary.count, summary.root) !== summary.fingerprint) problems.push("the index's fingerprint does not match its day, prev, count and root");
    if (problems.length) {
      for (const p of problems) fail(summary.day, p);
    } else {
      console.log(`ok ${summary.day} ${served.entries.length} entries ${served.fingerprint}`);
      if (witnessDir) {
        mkdirSync(witnessDir, { recursive: true });
        writeFileSync(join(witnessDir, `${summary.day}.txt`), `${served.fingerprint}\n`);
      }
    }
    prev = served.fingerprint;
    expectedDay = nextDay(summary.day);
  }
  const last = index.days.at(-1)?.day ?? null;
  if ((index.latest ?? null) !== last) fail("index", `latest is ${index.latest}, the last listed day is ${last}`);
  console.log(`${index.days.length} sealed days from ${index.first}, latest ${index.latest ?? "none"}`);
  return !failed;
}

async function selfTest() {
  const entry = {
    game: sha256("example-game-id"),
    timeControl: { days: 3, kind: "correspondence" },
    moves: ["f2f3", "e7e5", "g2g4", "d8h4"],
    days: [1, 1, 2, 3],
    endDay: 3,
    ending: "final-move",
    result: "0-1",
  };
  const canonical = canonicalEntry(entry);
  const expected =
    `{"game":"${entry.game}","timeControl":{"kind":"correspondence","days":3},"moves":["f2f3","e7e5","g2g4","d8h4"],` +
    `"days":[1,1,2,3],"endDay":3,"ending":"final-move","result":"0-1"}`;
  if (canonical !== expected) throw new Error(`canonical entry\n${canonical}\n!=\n${expected}`);
  const h = entryHash(entry);
  const sealed = async (day, prev, entries) => {
    const hashes = entries.map((e) => e.h);
    const root = await merkleRoot(hashes);
    return { day, prev, count: hashes.length, root, fingerprint: fingerprint(day, prev, hashes.length, root), entries };
  };
  const day1 = await sealed("2026-12-04", ZERO, []);
  if (day1.root !== EMPTY_ROOT) throw new Error(`empty root ${day1.root}`);
  const day2 = await sealed("2026-12-05", day1.fingerprint, [{ h, ...entry }, { h: "f".repeat(64), redacted: true }]);
  const problems = [...(await checkDay(day1, ZERO)), ...(await checkDay(day2, day1.fingerprint))];
  if (problems.length) throw new Error(problems.join("\n"));
  const tampered = { ...day2, entries: [{ h, ...entry, result: "1-0" }, day2.entries[1]] };
  if (!(await checkDay(tampered, day1.fingerprint)).some((p) => p.includes("hashes to"))) throw new Error("a changed result went unnoticed");
  const dropped = { ...day2, entries: [day2.entries[0]] };
  if (!(await checkDay(dropped, day1.fingerprint)).some((p) => p.startsWith("root is"))) throw new Error("a dropped entry went unnoticed");
  const recounted = { ...day2, count: 3 };
  if (!(await checkDay(recounted, day1.fingerprint)).some((p) => p.startsWith("count is"))) throw new Error("a wrong count went unnoticed");
  // The spec's test vector, protocol/vectors/log-entry.json (PV42).
  const spec = JSON.parse(readFileSync(new URL("../protocol/vectors/log-entry.json", import.meta.url), "utf8"));
  if (sha256(spec.gameId) !== spec.entry.game) throw new Error(`spec test vector: game ${sha256(spec.gameId)}`);
  if (canonicalEntry(spec.entry) !== spec.canonical) throw new Error(`spec test vector: canonical entry ${canonicalEntry(spec.entry)}`);
  const vh = entryHash(spec.entry);
  if (vh !== spec.h) throw new Error(`spec test vector: h ${vh}`);
  for (const d of spec.days) {
    const root = await merkleRoot(d.entries);
    if (root !== d.root || d.count !== d.entries.length) throw new Error(`spec test vector: root of ${d.day} ${root}`);
    if (canonicalDay(d.day, d.prev, d.count, d.root) !== d.canonical) throw new Error(`spec test vector: day record of ${d.day}`);
    const vfp = fingerprint(d.day, d.prev, d.count, d.root);
    if (vfp !== d.fingerprint) throw new Error(`spec test vector: fingerprint of ${d.day} ${vfp}`);
  }
  const repeated = await sealed(day2.day, day2.prev, [day2.entries[0], day2.entries[0]]);
  if (!(await checkDay(repeated, day1.fingerprint)).some((p) => p.includes("ascending"))) throw new Error("a repeated entry went unnoticed");
  console.log(`self-test ok: empty day ${day1.fingerprint}, entry ${h}, the spec's test vector matches`);
}

const args = process.argv.slice(2);
if (args[0] === "--self-test") {
  await selfTest();
} else if (args[0]) {
  const base = args[0].replace(/\/+$/, "");
  const w = args.indexOf("--witness-dir");
  if (w >= 0 && !args[w + 1]) {
    console.error("--witness-dir needs a directory");
    process.exit(2);
  }
  const ok = await verify(base, w >= 0 ? args[w + 1] : null);
  process.exit(ok ? 0 : 1);
} else {
  console.error("usage: node scripts/verify-log.mjs <base URL> [--witness-dir <dir>] | --self-test");
  process.exit(2);
}
