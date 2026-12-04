// The Public Log as the page reads it: canonical JSON, Entry Hashes and Fingerprints recomputed in
// the browser (docs/protocol.md v2, the Public Log), each Log Entry replayed by the page's own rules,
// and the figures for one Log Day.

import { replay, kind, squareName } from "./chess.js";

export const ZERO = "0".repeat(64);

export async function sha256hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A Time Control in canonical key order: kind first, then days, or base then increment. */
function canonicalTimeControl(tc) {
  if (tc.kind === "correspondence") return { kind: tc.kind, days: tc.days };
  if (tc.kind === "live") return { kind: tc.kind, base: tc.base, increment: tc.increment };
  throw new Error(`unknown Time Control kind ${JSON.stringify(tc.kind)}`);
}

/** The canonical JSON of a served Log Entry, the text its Entry Hash covers. */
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

/** The canonical JSON of a day record, the text its Fingerprint covers: the Entry Hashes in served order. */
export function canonicalDay(day, prev, hashes) {
  return JSON.stringify({ day, prev, entries: hashes });
}

async function entryMatches(e) {
  try {
    return e.moves.length === e.days.length && (await sha256hex(canonicalEntry(e))) === e.h;
  } catch {
    return false;
  }
}

/**
 * Checks one served day as scripts/verify-log.mjs does. [listed] is the day's row in `/v2/log`
 * ({day, count, fingerprint}), [before] the Fingerprint of the day before (ZERO for the first day),
 * [expected] the date this day must have so that no sealed day is missing (expectedDay).
 * Each entry is "verified", "does not match" or "moves removed" (a Redaction keeps only the Entry
 * Hash, which the Fingerprint still covers). An entry whose hash is not above the one before it, a
 * repeat included, does not match.
 */
export const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The date the [i]th sealed day must have: the log's first day, then one day after the day before, none skipped. */
export const expectedDay = (log, i) => (i === 0 ? log.first : nextDay(log.days[i - 1].day));

export async function verifyDay(record, listed, before, expected = record.day) {
  const hashes = record.entries.map((e) => e.h);
  const inOrder = hashes.map((h, i) => i === 0 || h > hashes[i - 1]);
  const entries = await Promise.all(
    record.entries.map(async (e, i) =>
      !inOrder[i] ? "does not match" : e.redacted ? "moves removed" : (await entryMatches(e)) ? "verified" : "does not match",
    ),
  );
  const computed = await sha256hex(canonicalDay(record.day, record.prev, hashes));
  const check = {
    entries,
    computed,
    fingerprint: computed === record.fingerprint,
    listed: record.day === listed.day && record.fingerprint === listed.fingerprint,
    count: record.entries.length === listed.count,
    order: inOrder.every(Boolean),
    prev: record.prev === before,
    sequence: record.day === expected,
    expected,
  };
  check.ok =
    check.fingerprint && check.listed && check.count && check.order && check.prev && check.sequence && !entries.includes("does not match");
  return check;
}

const RESULTS = { "1-0": "1-0", "0-1": "0-1", "1/2-1/2": "½-½" };
const PIECE_NAMES = { K: "king", Q: "queen", R: "rook", B: "bishop", N: "knight", P: "pawn" };

/**
 * Opening names, matched on the first Moves in SAN, longest match first. The names are the common
 * English ones; the Relay sends none.
 */
export const OPENINGS = [
  ["e4 e5 Nf3 Nc6 Bb5", "Ruy Lopez"],
  ["e4 e5 Nf3 Nc6 Bc4", "Italian Game"],
  ["e4 e5 Nf3 Nc6 d4", "Scotch Game"],
  ["e4 e5 Nf3 Nf6", "Petrov's Defence"],
  ["e4 e5 Nf3 d6", "Philidor Defence"],
  ["e4 e5 f4", "King's Gambit"],
  ["e4 e5 Nc3", "Vienna Game"],
  ["e4 e5 Bc4", "Bishop's Opening"],
  ["e4 e5 Qh5", "Wayward Queen Attack"],
  ["e4 e5", "Open Game"],
  ["e4 c5", "Sicilian Defence"],
  ["e4 e6", "French Defence"],
  ["e4 c6", "Caro-Kann Defence"],
  ["e4 d5", "Scandinavian Defence"],
  ["e4 Nf6", "Alekhine's Defence"],
  ["e4 d6", "Pirc Defence"],
  ["e4 g6", "Modern Defence"],
  ["e4", "King's Pawn Opening"],
  ["d4 d5 c4 dxc4", "Queen's Gambit Accepted"],
  ["d4 d5 c4 e6", "Queen's Gambit Declined"],
  ["d4 d5 c4 c6", "Slav Defence"],
  ["d4 d5 c4", "Queen's Gambit"],
  ["d4 d5", "Queen's Pawn Game"],
  ["d4 Nf6 c4 e6 Nc3 Bb4", "Nimzo-Indian Defence"],
  ["d4 Nf6 c4 g6", "King's Indian Defence"],
  ["d4 Nf6 c4 c5", "Benoni Defence"],
  ["d4 Nf6", "Indian Defence"],
  ["d4 f5", "Dutch Defence"],
  ["d4", "Queen's Pawn Opening"],
  ["c4", "English Opening"],
  ["Nf3", "Réti Opening"],
  ["f4", "Bird's Opening"],
  ["f3", "Barnes Opening"],
  ["b3", "Nimzo-Larsen Attack"],
  ["g3", "King's Fianchetto Opening"],
].map(([moves, name]) => [moves.split(" "), name]);

export function openingOf(sans) {
  const clean = sans.map((s) => s.replace(/[+#]$/, ""));
  const hit = OPENINGS.filter(([m]) => m.length <= clean.length && m.every((s, i) => s === clean[i])).sort((a, b) => b[0].length - a[0].length)[0];
  return hit ? hit[1] : "Other first moves";
}

/**
 * How a Game ended, in words: from the entry's `ending`, for time from its `result` (a draw when the
 * side that still had time had only its king, V4), and for a final Move from the last Position.
 */
function endingLabel(ending, result, game) {
  if (ending === "resignation") return "Resignation";
  if (ending === "agreement") return "Draw agreed";
  if (ending === "time") return result === "1/2-1/2" ? "Draw: time ran out against a lone king" : "Lost on time";
  const last = game.plies[game.plies.length - 1];
  switch (game.end) {
    case "checkmate": {
      const by = last.san.startsWith("O-") ? "R" : kind(last.pos.board[last.to]);
      return `Checkmate, by ${PIECE_NAMES[by]}`;
    }
    case "stalemate": return "Stalemate";
    case "repetition": return "Draw by repetition";
    case "fifty-move": return "Draw by the 50-move rule";
    case "insufficient": return "Draw, not enough pieces to mate";
    default: return "Final move";
  }
}

/** A served entry made ready to show: its Game replayed, its ending and opening named. */
export function readEntry(e) {
  if (e.redacted) return { h: e.h, redacted: true };
  const game = replay(e.moves);
  const tc = e.timeControl;
  return {
    h: e.h,
    redacted: false,
    moves: e.moves,
    days: e.days,
    endDay: e.endDay,
    ending: e.ending,
    result: RESULTS[e.result] ?? e.result,
    game,
    timeControl: tc.kind === "correspondence" ? `${tc.days} day${tc.days === 1 ? "" : "s"} per move` : `${tc.kind} (this page cannot show it)`,
    endingText: game.error ? `Move ${game.error.ply} (${game.error.move}) is not legal here` : endingLabel(e.ending, e.result, game),
    opening: openingOf(game.plies.slice(1).map((p) => p.san)),
    mated: game.end === "checkmate" && !game.error ? squareName(game.plies[game.plies.length - 1].to) : null,
  };
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function tally(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const CAPTURE_ORDER = "PNBRQ";

/**
 * One Log Day's figures from its read entries. A redacted entry counts as a Game; its Moves, length
 * and ending are gone, so the other figures leave it out and say how many they cover.
 */
export function dayFigures(entries) {
  const shown = entries.filter((e) => !e.redacted);
  const captured = { white: [], black: [] };
  for (const e of shown) for (const p of e.game.plies) if (p.captured) captured[p.captured === p.captured.toUpperCase() ? "white" : "black"].push(p.captured);
  for (const side of Object.values(captured)) side.sort((a, b) => CAPTURE_ORDER.indexOf(kind(a)) - CAPTURE_ORDER.indexOf(kind(b)));
  const mates = shown.filter((e) => e.game.end === "checkmate" && e.ending === "final-move").length;
  return {
    games: entries.length,
    covered: shown.length,
    moves: shown.reduce((sum, e) => sum + e.moves.length, 0),
    medianDays: median(shown.map((e) => e.endDay)),
    mateShare: shown.length ? Math.round((100 * mates) / shown.length) : null,
    captured,
    endings: tally(shown.map((e) => e.endingText)),
    openings: tally(shown.map((e) => e.opening)),
  };
}
