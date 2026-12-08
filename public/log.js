// The Public Log as the page reads it: canonical JSON, Entry Hashes, Merkle roots and Fingerprints
// recomputed in the browser (protocol/protocol.md v2, the Public Log), each Log Entry replayed by the
// page's own rules, and the figures for one Log Day.

import { replay, kind, squareName, positionKey } from "./chess.js";
import { merkleRoot } from "./merkle.js";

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

/**
 * The canonical JSON of a day record, the text its Fingerprint covers: the day, the Fingerprint of
 * the day before, the number of entries and the Merkle root of their Entry Hashes (ADR 0007).
 */
export function canonicalDay(day, prev, count, root) {
  return JSON.stringify({ day, prev, count, root });
}

async function entryMatches(e) {
  try {
    return e.moves.length === e.days.length && (await sha256hex(canonicalEntry(e))) === e.h;
  } catch {
    return false;
  }
}

/**
 * Checks one served day as scripts/verify-log.mjs does. [listed] is the day's row in `/v3/log`
 * ({day, prev, count, root, fingerprint}), [before] the Fingerprint of the day before (ZERO for the first day),
 * [expected] the date this day must have so that no sealed day is missing (expectedDay).
 * Each entry is "verified", "does not match" or "moves not shown" (a redacted entry keeps only its
 * Entry Hash, which the Fingerprint still covers). An entry whose hash is not above the one before it, a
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
      !inOrder[i] ? "does not match" : e.redacted ? "moves not shown" : (await entryMatches(e)) ? "verified" : "does not match",
    ),
  );
  // The root and the Fingerprint are rebuilt from the entries served, so a day record whose count or
  // root does not match its entries does not match. A malformed hash leaves no root.
  const root = await merkleRoot(hashes).catch(() => null);
  const computed = await sha256hex(canonicalDay(record.day, record.prev, hashes.length, root));
  const check = {
    entries,
    computed,
    root: root !== null && root === record.root && record.count === hashes.length,
    fingerprint: computed === record.fingerprint,
    listed:
      record.day === listed.day &&
      record.fingerprint === listed.fingerprint &&
      record.prev === listed.prev &&
      record.root === listed.root &&
      record.count === listed.count,
    count: record.entries.length === listed.count,
    order: inOrder.every(Boolean),
    prev: record.prev === before,
    sequence: record.day === expected,
    expected,
  };
  check.ok =
    check.root &&
    check.fingerprint &&
    check.listed &&
    check.count &&
    check.order &&
    check.prev &&
    check.sequence &&
    !entries.includes("does not match");
  return check;
}

const RESULTS = { "1-0": "1-0", "0-1": "0-1", "1/2-1/2": "½-½" };
const PIECE_NAMES = { K: "king", Q: "queen", R: "rook", B: "bishop", N: "knight", P: "pawn" };

/* ---------- Names: openings by Position, famous Games by their whole score (decision log PV60). ---------- */

/** The files the names come from, next to this page. scripts/openings.mjs builds the first. */
export const OPENINGS_FILE = "openings.json";
export const FAMOUS_FILE = "famous.json";
export const NO_OPENING = "Other first moves";
export const OPENING_UNREAD = "Opening not named";

let names = null;

/**
 * Installs the names: [openings] as public/openings.json holds it ({names, positions: [[key, i]]}),
 * [famous] as public/famous.json does. Either may be null when its file could not be read.
 */
export function setNames({ openings = null, famous = null }) {
  const byKey = new Map();
  let fewest = 32;
  for (const [key, i] of openings?.positions ?? []) {
    byKey.set(key, openings.names[i]);
    fewest = Math.min(fewest, key.split(" ")[0].replace(/[^a-zA-Z]/g, "").length);
  }
  const scores = new Map((famous ?? []).map((f) => [f.moves.join(" "), f]));
  names = { byKey, fewest, read: Boolean(openings), scores };
}

/** Reads both files once; a file that cannot be read leaves its names out. */
let loading = null;
export function loadNames(getJson) {
  loading ??= Promise.all([OPENINGS_FILE, FAMOUS_FILE].map((f) => getJson(f).catch(() => null))).then(([openings, famous]) => setNames({ openings, famous }));
  return loading;
}

/**
 * The opening of a replayed Game ([plies] from chess.js replay, the start Position first): the name
 * of the last Position of the Game that the list names, whatever the Move order that reached it. A
 * capture can never be undone, so the scan stops once fewer pieces are left than in any listed Position.
 */
export function openingOf(plies) {
  if (!names?.read) return OPENING_UNREAD;
  let hit = null;
  for (const { pos } of plies.slice(1)) {
    if (pos.board.filter(Boolean).length < names.fewest) break;
    hit = names.byKey.get(positionKey(pos)) ?? hit;
  }
  return hit ?? NO_OPENING;
}

/**
 * The famous Game an entry replays, or null: only when its Moves are the whole score, Move for Move,
 * and it ended the same way, by checkmate or by the same side's resignation, with the same Result.
 * Shaped for a later "follows" reading: the score is found by its Moves.
 */
export function famousOf(e) {
  const f = names?.scores.get(e.moves.join(" "));
  if (!f || e.result !== f.result) return null;
  const ended = f.end === "checkmate" ? e.ending === "final-move" : e.ending === f.end;
  return ended ? f : null;
}

/** "The Immortal Game: Anderssen–Kieseritzky, London 1851"; "Lasker–Bauer, Amsterdam 1889" for a Game with no name. */
export const famousLabel = (f) => `${f.name ? `${f.name}: ` : ""}${f.players}, ${f.place} ${f.year}${f.game ? `, ${f.game}` : ""}`;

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

const minutes = (s) => (s % 60 ? `${s} s` : `${s / 60} min`);

/** A Time Control in words. Only correspondence Games carry day numbers worth showing (see dayFigures). */
export function timeControlText(tc) {
  if (tc.kind === "correspondence") return `${tc.days} day${tc.days === 1 ? "" : "s"} per move`;
  if (tc.kind === "live") return `Live, ${minutes(tc.base)} + ${tc.increment} s per move`;
  return String(tc.kind);
}

/**
 * A served entry made ready to show: its Game replayed, its ending and opening named. The replay runs
 * the first time `game` (or a field read from it) is asked for, then is kept: Check and a search by
 * Log code never replay, so they stay fast over tens of thousands of entries.
 */
export function readEntry(e) {
  if (e.redacted) return { h: e.h, redacted: true };
  const tc = e.timeControl;
  let game = null, opening = null, famous;
  const played = () => (game ??= replay(e.moves));
  return {
    h: e.h,
    redacted: false,
    gameHash: e.game,
    moves: e.moves,
    days: e.days,
    endDay: e.endDay,
    ending: e.ending,
    result: RESULTS[e.result] ?? e.result,
    kind: tc.kind,
    timeControl: timeControlText(tc),
    get game() {
      return played();
    },
    get endingText() {
      const g = played();
      return g.error ? `Move ${g.error.ply} (${g.error.move}) is not legal here` : endingLabel(e.ending, e.result, g);
    },
    get opening() {
      return (opening ??= openingOf(played().plies));
    },
    /** The famous Game's label, when the entry replays one whole (PV60), else null. */
    get famous() {
      if (famous === undefined) {
        const f = famousOf(e);
        famous = f ? famousLabel(f) : null;
      }
      return famous;
    },
    get mated() {
      const g = played();
      return g.end === "checkmate" && !g.error ? squareName(g.plies[g.plies.length - 1].to) : null;
    },
  };
}

function tally(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const CAPTURE_ORDER = "PNBRQ";

/**
 * Figures from read entries (one Log Day, or more). A redacted entry counts as a Game; its Moves,
 * length and ending are not shown, so the other figures leave it out and say how many they cover.
 * Games are counted per Time Control kind. Days per Game is the mean of `endDay` over correspondence
 * Games only: the log has no timing inside a day, so no other kind has a length to show.
 */
export function dayFigures(entries) {
  const shown = entries.filter((e) => !e.redacted);
  const captured = { white: [], black: [] };
  for (const e of shown) for (const p of e.game.plies) if (p.captured) captured[p.captured === p.captured.toUpperCase() ? "white" : "black"].push(p.captured);
  for (const side of Object.values(captured)) side.sort((a, b) => CAPTURE_ORDER.indexOf(kind(a)) - CAPTURE_ORDER.indexOf(kind(b)));
  const mates = shown.filter((e) => e.game.end === "checkmate" && e.ending === "final-move").length;
  const kinds = {};
  for (const e of shown) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  const corr = shown.filter((e) => e.kind === "correspondence");
  return {
    games: entries.length,
    covered: shown.length,
    moves: shown.reduce((sum, e) => sum + e.moves.length, 0),
    kinds,
    daysPerGame: corr.length ? Math.round((10 * corr.reduce((sum, e) => sum + e.endDay, 0)) / corr.length) / 10 : null,
    mateShare: shown.length ? Math.round((100 * mates) / shown.length) : null,
    captured,
    endings: tally(shown.map((e) => e.endingText)),
    openings: tally(shown.map((e) => e.opening)),
  };
}
