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

/* ---------- Names: openings by Position, famous Games by their whole score (decision log PV61). ---------- */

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

/* ---------- Follows: a Game that leaves a famous score after its theory (decision log PV63). ---------- */

/** How many plies past the famous Game's own exit from the opening list a Game must still match it. */
export const FOLLOW_PAST = 4;

/** And how many plies of the famous score a Game must share in all: 10 Moves, so a commonplace start never follows. */
export const FOLLOW_FLOOR = 20;

/** The ply a Game must match a famous score through to follow it. */
const followsFrom = (s) => Math.max(s.leaves + FOLLOW_PAST, FOLLOW_FLOOR);

/** Each famous Game's Position keys, ply by ply (the start first), and the first ply the list does not name. */
let scoresRead = null;
function famousScores() {
  if (scoresRead?.names === names) return scoresRead.list;
  const list = [];
  for (const f of names?.scores.values() ?? []) {
    const plies = replay(f.moves).plies;
    const keys = plies.map((p) => positionKey(p.pos));
    let leaves = keys.findIndex((k, i) => i > 0 && !names.byKey.has(k));
    if (leaves < 0) leaves = keys.length;
    list.push({ f, keys, leaves });
  }
  scoresRead = { names, list };
  return list;
}

/** The ply a famous Game leaves the opening list at, by its id (for tests and the ruling's figures). */
export const famousLeaves = (id) => famousScores().find((s) => s.f.id === id)?.leaves ?? null;

/** The ply a Game must match a famous Game through to follow it, by its id. */
export const famousFollowsFrom = (id) => { const s = famousScores().find((x) => x.f.id === id); return s ? followsFrom(s) : null; };

/**
 * The famous Game a Game follows, or null: {f, at}, [at] the deepest ply up to which every Position
 * is the famous score's Position at the same ply, from some ply no later than the one where the
 * famous Game leaves the opening list: a Game that reached its theory by another Move order (a
 * transposition) still follows. [at] must be at least FOLLOW_PAST plies past that exit and at least
 * FOLLOW_FLOOR plies (10 Moves). Played opening theory alone never follows anything. The deepest
 * match wins, then the older Game. Needs the opening list: without it nothing follows. A whole replay (famousOf) is not a follow.
 */
export function followsOf(e, plies) {
  if (!names?.read || famousOf(e)) return null;
  let best = null, keys = null;
  for (const s of famousScores()) {
    keys ??= plies.map((p) => positionKey(p.pos));
    // The longest run of shared Positions that starts inside the famous Game's theory.
    let at = 0;
    const end = Math.min(keys.length, s.keys.length);
    for (let i = 1, start = 0; i < end; i++) {
      if (keys[i] !== s.keys[i]) { start = 0; continue; }
      if (!start) { if (i > s.leaves) break; start = i; }
      at = i;
    }
    if (at < followsFrom(s)) continue;
    if (!best || at > best.at || (at === best.at && s.f.year < best.f.year)) best = { f: s.f, at, whole: at === s.keys.length - 1 };
  }
  return best;
}

/** "the Opera Game", "Lasker–Bauer" or "Fischer–Spassky game 6": a famous Game named inside a sentence. */
export const famousName = (f) => (f.name ? f.name.replace(/^The /, "the ") : `${f.players}${f.game ? ` ${f.game}` : ""}`);

/** A Move by its ply and SAN: "12.Qb3" for White, "12…Bd7" for Black. */
export const numberedSan = (ply, san) => `${Math.ceil(ply / 2)}${ply % 2 ? "." : "\u2026"}${san}`;

/** "Follows the Opera Game to 12…Bd7"; "… to its last Move" when the whole score was played. */
export const followsLabel = ({ f, at, whole }, plies) =>
  `Follows ${famousName(f)} to ${whole ? "its last Move" : numberedSan(at, plies[at].san)}`;

/** "Leaves the Opera Game here": the caption on the first ply that is not the famous score's. */
export const leavesLabel = ({ f }) => `Leaves ${famousName(f)} here`;

/** A name as a search reads it: no case, no accents, and any dash a hyphen ("Lasker-Bauer" finds Lasker–Bauer). */
export const foldName = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u2010-\u2015]/g, "-").toLowerCase();

/**
 * The famous Games a search names ("Immortal", "opera", "Fischer"): those whose name or players
 * contain [text], read without case or accents, for three letters or more. An empty Set otherwise.
 */
export function famousNamed(text) {
  const fold = foldName;
  const q = fold(text.trim());
  if (q.replace(/[^a-z]/g, "").length < 3) return new Set();
  return new Set([...(names?.scores.values() ?? [])].filter((f) => [f.name ?? "", f.players, f.white, f.black].some((t) => fold(t).includes(q))).map((f) => f.id));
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
  let game = null, opening = null, famous, famousId = null, follows;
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
    /** The famous Game's label, when the entry replays one whole (PV61), else null. */
    get famous() {
      if (famous === undefined) {
        const f = famousOf(e);
        famous = f ? famousLabel(f) : null;
        famousId = f?.id ?? null;
      }
      return famous;
    },
    /** The famous Game this entry replays whole, by id, else null. */
    get famousId() {
      if (famous === undefined) void this.famous;
      return famousId;
    },
    /** The famous Game this entry follows (PV63): {id, label, leaves, at}, else null. */
    get follows() {
      if (follows === undefined) {
        const g = played();
        const hit = g.error ? null : followsOf(e, g.plies);
        follows = hit && { id: hit.f.id, label: followsLabel(hit, g.plies), leaves: leavesLabel(hit), at: hit.at };
      }
      return follows;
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

/* ---------- Captured Pieces (the Tool's P3, J1): what each Side has taken, and who leads. ---------- */

const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const none = () => ({ p: 0, n: 0, b: 0, r: 0, q: 0 });

/**
 * The pieces each Side has captured in [plies] (chess.js replay, the start Position first) up to ply
 * [ply]: `white` counts the black pieces White took, `black` the white ones Black took, by kind. A
 * pawn taken en passant counts, and a promoted pawn taken later counts as the piece it became.
 * `lead` is the Material Lead from the pieces on the board at [ply] (pawn 1, knight and bishop 3,
 * rook 5, queen 9), so a promotion counts: above 0 White leads, below 0 Black.
 */
export function capturedPieces(plies, ply) {
  const out = { white: none(), black: none(), lead: 0 };
  for (let k = 1; k <= ply; k++) {
    const c = plies[k].captured;
    if (c) out[c === c.toUpperCase() ? "black" : "white"][c.toLowerCase()]++;
  }
  for (const piece of plies[ply].pos.board) if (piece) out.lead += (piece === piece.toUpperCase() ? 1 : -1) * VALUES[piece.toLowerCase()];
  return out;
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
