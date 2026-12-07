// The stress sample (`?sample=huge`): two years of sealed days, built in the browser from a fixed seed,
// so nothing large ships as a file. Each entry is hashed, each day sorted, given its Merkle root and
// chained into Fingerprints as the Relay seals them (log.js canonicalEntry and canonicalDay,
// merkle.js), so Check verifies it.

import { ZERO, sha256hex, canonicalEntry, canonicalDay, nextDay } from "./log.js";
import { merkleRoot } from "./merkle.js";

/** Short Games the sample is made of, as [UCI Moves, ending, result]; each is legal to its end. */
const POOL = [
  ["f2f3 e7e5 g2g4 d8h4", "final-move", "0-1"],
  ["e2e4 e7e5 f1c4 b8c6 d1h5 g8f6 h5f7", "final-move", "1-0"],
  ["g1f3 g8f6 b1c3 b8c6 e2e4 e7e5 f1c4 f8c5 e1g1 e8g8 d2d3 d7d6 c1g5 h7h6 g5f6 d8f6 c3d5 f6d8", "resignation", "1-0"],
  ["e2e4 d7d5 e4d5 d8d5 b1c3 d5a5", "time", "0-1"],
  ["e2e4 e7e5 f1c4 b8c6 d1h5 g8f6", "time", "1/2-1/2"],
  ["d2d4 d7d5 c2c4 e7e6", "agreement", "1/2-1/2"],
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4", "resignation", "0-1"],
  ["d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8", "agreement", "1/2-1/2"],
  ["e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 c1g5 f8e7", "resignation", "1-0"],
  ["c2c4 e7e5 b1c3 g8f6 g1f3 b8c6", "time", "1-0"],
].map(([moves, ending, result]) => [moves.split(" "), ending, result]);

const DAY_MS = 86_400_000;
const back = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

/** A small seeded generator (mulberry32): the same seed gives the same sample everywhere. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * How many Games enter the log on day [i] of [days]: growing from a few to about 60 over the span,
 * busier at weekends, noisy, now and then none, never over 80; the last day has 80.
 */
function gamesOn(i, days, weekday, rnd) {
  if (i === days - 1) return 80;
  if (rnd() < 0.03) return 0;
  const base = 4 + (58 * i) / Math.max(1, days - 1);
  const week = weekday === 0 || weekday === 6 ? 1.3 : 1;
  return Math.min(80, Math.round(base * week * (0.55 + 0.9 * rnd())));
}

/** One served entry, its fields as the Relay publishes them, before its Entry Hash. */
async function makeEntry(id, rnd) {
  const [moves, ending, pooled] = POOL[Math.floor(rnd() * POOL.length)];
  // A resignation can be by either side; any other ending keeps the result its Moves reach.
  const result = ending === "resignation" && rnd() < 0.5 ? (pooled === "1-0" ? "0-1" : "1-0") : pooled;
  const live = rnd() < 0.05;
  const per = [1, 3, 7][Math.floor(rnd() * 3)];
  const timeControl = live ? { kind: "live", base: 300, increment: 3 } : { kind: "correspondence", days: per };
  let day = 1;
  const days = moves.map((_, k) => (k === 0 || live ? day : (day += rnd() < 0.45 ? Math.ceil(rnd() * Math.min(per, 2)) : 0)));
  // A Game that ends on its last Move (checkmate, stalemate) ends that day; others may end a day later.
  // rnd() is drawn either way, so the sample's other numbers stay as they were.
  const endDay = live ? 1 : day + (rnd() < 0.5 || ending === "final-move" ? 0 : 1);
  return { game: await sha256hex(`sample-huge-${id}`), timeControl, moves, days, endDay, ending, result };
}

/**
 * The stress sample as {log, records}, the shapes `GET /v3/log` and `POST /v3/log/day` serve: [days] sealed
 * days ending on [last], built from [seed], each with [times] as many Games (a stress test of size). [progress] hears (days built, days) now and then, between
 * which the browser gets a turn to draw.
 */
export async function hugeSample({ days = 730, last = "2026-12-04", seed = 20261205, times = 1, progress = null } = {}) {
  const rnd = rng(seed);
  const first = back(last, days - 1);
  const records = {};
  const listing = [];
  let prev = ZERO;
  let day = first;
  for (let i = 0; i < days; i++, day = nextDay(day)) {
    const n = gamesOn(i, days, new Date(`${day}T00:00:00Z`).getUTCDay(), rnd) * times;
    const made = [];
    for (let j = 0; j < n; j++) made.push(await makeEntry(`${seed}-${day}-${j}`, rnd));
    const entries = await Promise.all(made.map(async (e) => ({ h: await sha256hex(canonicalEntry(e)), ...e })));
    entries.sort((a, b) => (a.h < b.h ? -1 : 1));
    const root = await merkleRoot(entries.map((e) => e.h));
    const fingerprint = await sha256hex(canonicalDay(day, prev, n, root));
    records[day] = { day, prev, count: n, root, fingerprint, entries };
    listing.push({ day, prev, count: n, root, fingerprint });
    prev = fingerprint;
    if (progress && (i % 20 === 19 || i === days - 1)) {
      progress(i + 1, days);
      await new Promise((resolve) => setTimeout(resolve));
    }
  }
  return { log: { first, latest: last, days: listing }, records };
}
