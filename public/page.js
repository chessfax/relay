// The public page: reads /health and the Public Log from the Relay it is served by, verifies each
// day it reads, and shows the log through the parts in parts.js. Same origin only.
//
// The layout (index.html) is variant F of the mock-ups: the strip, the calendar with a day's Games,
// the replay, the search box and the Fingerprints row, with all explanation in the panel. Each part
// is wired here only if its element is in the page.

import { replay } from "./chess.js";
import { ZERO, verifyDay, expectedDay, readEntry, dayFigures, sha256hex, loadNames, famousNamed, foldName } from "./log.js";
import { WORDLIST_FILE, WORDLIST_SHA256, parseWordList, logCode, codeNumber, digits, readCode, readCodeStart, suggest } from "./logcode.js";
import { hugeSample } from "./sample.js";
import { esc, num, plural, dayLabel, utcDay, addDays, tips, panel, strip, calendar, gameList, pickFirst, viewer, chainRow } from "./parts.js";

export { dayLabel };
const REPO = "https://github.com/chessfax/relay";
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Where the log starts: its first day, or, before the Relay's first heartbeat (PV31), not yet. */
const logStart = (log) => (log.first ? `The log starts on ${dayLabel(log.first)}.` : "The log starts with the Relay's first heartbeat, within 5 minutes of its first deploy.");

/** How the strip names the latest sealed day, and the note for a log with none sealed yet. */
export function latestHeading(log, now = new Date()) {
  if (!log.days.length) {
    return {
      title: "Yesterday",
      note: `No day has been sealed yet. ${logStart(log)} The Relay seals each UTC day at 00:05 UTC the next day, and it appears here then.`,
    };
  }
  const latest = log.days[log.days.length - 1].day;
  const title = latest === addDays(utcDay(now), -1) ? `Yesterday, ${dayLabel(latest)}` : `Latest sealed day, ${dayLabel(latest)}`;
  return { title, note: null };
}

/** A figure with nothing to count yet. */
export const NONE = "—";

/** Said above the strip while the log holds no Game, and under the board. */
export const NO_GAMES = "No Games in the log yet. Each online Game is added after it ends.";
export const NO_REPLAY = "No Games to replay yet.";

/** The Games-per-day chart waits for this many bars: one bar says nothing. */
export const MIN_BARS = 2;

/**
 * Sample data (owner, 2026-12-05): `?sample` (the full sample), `?sample=short`, `=empty` or
 * `=lone-king` read the log from public/sample/<name>.json, made from the page tests' fixtures
 * (scripts/relay-page-test.mjs --samples); `?sample=huge` is built here (sample.js). Nothing is
 * asked of the Relay while a sample is shown. The parameter is unlisted, not secret. A visible
 * switch shows only on staging and on this machine.
 */
export const FILE_SAMPLES = ["full", "short", "empty", "lone-king", "famous", "follows"];
export const SAMPLES = [...FILE_SAMPLES, "huge"];
const SAMPLE_LABELS = { full: "Full", short: "Short", empty: "Empty", "lone-king": "Lone king", famous: "Famous", follows: "Follows", huge: "Huge" };
export const showsSampleSwitch = (hostname) => hostname === "staging.chessfax.com" || hostname === "localhost" || hostname === "127.0.0.1";

/** The sample a query string names: "full" for a bare `?sample`, null for none or an unknown name. */
export function sampleOf(search) {
  const params = new URLSearchParams(search);
  if (!params.has("sample")) return null;
  const name = params.get("sample") || "full";
  return SAMPLES.includes(name) ? name : null;
}

/** This page's address showing sample [name] (bare `?sample` for the full one), or none for null. */
export function sampleHref(href, name) {
  const url = new URL(href);
  url.searchParams.delete("sample");
  const rest = url.searchParams.toString();
  const own = name === "full" ? "sample" : name ? `sample=${encodeURIComponent(name)}` : "";
  const query = [own, rest].filter(Boolean).join("&");
  return url.pathname + (query ? `?${query}` : "");
}

/**
 * The strip's figures for one day ([when]: "yesterday" or "on 3 Dec"), as [value, label]. Days per
 * Game covers correspondence Games only; any other kind of Game is counted, never timed. The panel
 * says how each is counted: the strip has no hover text.
 */
export function figureList(f, when = "yesterday") {
  const rows = [
    [num(f.games), `${f.games === 1 ? "Game" : "Games"} ${when}`],
    [num(f.moves), `${f.moves === 1 ? "Move" : "Moves"} ${when}`],
    [f.daysPerGame === null ? NONE : String(f.daysPerGame), `${f.daysPerGame === 1 ? "day" : "days"} per Game`],
    [f.mateShare === null ? NONE : `${f.mateShare}%`, "by checkmate"],
  ];
  for (const [kind, n] of Object.entries(f.kinds ?? {}).sort()) {
    if (kind !== "correspondence") rows.push([num(n), `${kind} ${n === 1 ? "Game" : "Games"}`]);
  }
  return rows;
}

/** The day and Game a link like #2026-12-05/f7b3d7728729 names, or nulls for any other hash. */
export function readHash(hash) {
  let text;
  try {
    text = decodeURIComponent(hash.slice(1));
  } catch {
    return { day: null, game: null };
  }
  const [day, game] = text.split("/");
  return { day: isDay(day) ? day : null, game: /^[0-9a-f]{4,64}$/.test(game ?? "") ? game : null };
}

/** A search's own address: `#q=` and the text, so the browser never sends it. */
export const searchHash = (text) => `#q=${encodeURIComponent(text)}`;

/**
 * The search an address asks for, from `#q=` or an older link's `?q=` or `?code=`; for an older link,
 * [replace] is the same address with that query moved into the fragment.
 */
export function searchOf(href) {
  const url = new URL(href);
  if (url.hash.startsWith("#q=")) {
    try {
      return { q: decodeURIComponent(url.hash.slice(3)) || null, replace: null };
    } catch {
      return { q: null, replace: null };
    }
  }
  const params = new URLSearchParams(url.search);
  if (!params.has("q") && !params.has("code")) return { q: null, replace: null };
  const q = params.get("q") || params.get("code") || null;
  // The other parameters (?sample, ?check=1, ?about=1) are kept as written.
  const rest = url.search.slice(1).split("&").filter((p) => p && !/^(q|code)(=|$)/.test(p)).join("&");
  return { q, replace: `${url.pathname}${rest ? `?${rest}` : ""}${q ? searchHash(q) : url.hash}` };
}

/** Said with every error that may be an outage (PV41): a Game in progress waits on the phones, not on this page. */
export const GAMES_SAFE = "Games in progress are safe; they continue when ChessFax is back.";

/** What the page says when `/v3/log` cannot be read. A fetch that never answers throws a TypeError. */
export function logFailure(err) {
  if (err.status === 404) return "The log is not published yet.";
  if (err instanceof TypeError) return `The log could not be reached. ${GAMES_SAFE}`;
  return `The log could not be read: ${err.message}. ${GAMES_SAFE}`;
}

/** What a day's list says when its log cannot be read. */
export const dayFailure = (err) => `could not be read: ${err.message}. ${GAMES_SAFE}`;

/** "1. e4 e5 2. Nf3" as ["e4", "e5", "Nf3"]: move numbers, check marks and annotations dropped. */
export const parseSan = (text) =>
  text.replace(/\d+\.(\.\.)?/g, " ").split(/\s+/).map((s) => s.replace(/[+#!?]+$/, "")).filter(Boolean);

/**
 * The SAN of a Game's first [k] Moves, without check marks. Read from a replay of those k Moves only,
 * kept by their UCI: Games share openings, so a search over 100,000 Games replays a few thousand
 * short openings instead of every whole Game (decision log PV46).
 */
const openings = new Map();
const OPENING_PLIES = 8;
const sansOf = (e, k) => {
  const read = () => replay(e.moves.slice(0, k)).plies.slice(1).map((p) => p.san.replace(/[+#]$/, ""));
  // Only short openings are kept: past 8 plies (4 Moves) almost every Game's start is its own, and a
  // cache of them would grow with the log and never be hit again.
  if (k > OPENING_PLIES) return read();
  const key = e.moves.slice(0, k).join(" ");
  let sans = openings.get(key);
  if (!sans) {
    if (openings.size > 100000) openings.clear();
    openings.set(key, (sans = read()));
  }
  return sans;
};

/**
 * One word with no digit ("e", "n", "tin") may be the start of a first Move as well as of a Log code;
 * returns it lowercased when it could be a Move's start (a pawn's file, a piece, a capture), else null.
 */
export const moveStart = (text) => (/^\s*([a-h]x?[a-h]?|[kqrbn]x?[a-h]?)\s*$/i.test(text) ? text.trim().toLowerCase() : null);

/** The items whose first Move, read without case, starts with [start] ("n" finds Nf3 and Nc3). */
export const findByMoveStart = (items, start) =>
  items.filter(({ entry: e }) => !e.redacted && e.moves.length > 0 && sansOf(e, 1)[0]?.toLowerCase().startsWith(start));

/** The items (of {entry, ...}) whose Game starts with the Moves [prefix]. */
export const findByMoves = (items, prefix) =>
  items.filter(({ entry: e }) => !e.redacted && prefix.length <= e.moves.length && ((sans) => sans.length === prefix.length && sans.every((s, i) => s === prefix[i]))(sansOf(e, prefix.length)));

/**
 * What the search box holds: Moves when it has a digit or castling ("e4", "1. f3", "O-O"), else
 * words, read both as a name and as a Log code (the list's words have no digits). An empty box is
 * neither.
 */
export const searchKind = (text) => (!text.trim() ? null : /[0-9]|\bo-o\b/i.test(text) ? "moves" : "words");

/** Whether [text] is long enough to search names by: three letters, as famousNamed asks. */
export const searchesNames = (text) => foldName(text).replace(/[^a-z]/g, "").length >= 3;

/**
 * The items named by [text]: every word of it is in the Game's opening name or famous label
 * ("sicilian najdorf", "Opera"), or it names a famous Game the Game replays or follows by its
 * players (famousNamed: "Fischer"). Read without case or accents.
 */
export function findByName(items, text) {
  const words = foldName(text).split(/[\s,:;]+/).filter(Boolean);
  const ids = famousNamed(text);
  return items.filter(({ entry: e }) => {
    if (e.redacted || !e.moves.length) return false;
    if (ids.has(e.famousId) || ids.has(e.follows?.id)) return true;
    const name = foldName(`${e.famous ?? ""} ${e.follows?.label ?? ""} ${e.opening}`);
    return words.every((w) => name.includes(w));
  });
}

/** The items whose Log code (as words from [words]) passes [test], from readCodeStart; none redacted. */
export const findByCodeStart = (items, words, test) =>
  items.filter(({ entry: e }) => !e.redacted && test(digits(codeNumber(e.gameHash)).map((i) => words[i])));

/** The sample being shown ({log, records}), or null for the Relay's own log. */
let sampleData = null;

const LOG = "/v3/log", LOG_DAY = "/v3/log/day";

const missing = (path) => Object.assign(new Error(`${path} answered 404`), { status: 404 });

/** GET [path], or POST [body] to it as JSON. Ids go in the body, never in the path (v3). */
async function relayJson(path, body = null) {
  if (sampleData) {
    // A sample answers the log's reads from its own file and never asks the Relay anything.
    if (path === LOG && sampleData.log) return sampleData.log;
    if (path === LOG_DAY && sampleData.records[body.day]) return structuredClone(sampleData.records[body.day]);
    throw missing(path);
  }
  const init = body
    ? { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) }
    : { headers: { accept: "application/json" } };
  const r = await fetch(path, init);
  if (!r.ok) throw Object.assign(new Error(`${path} answered ${r.status}`), { status: r.status });
  return r.json();
}

const canVerify = () => Boolean(globalThis.crypto?.subtle);
const $ = (id) => document.getElementById(id);
const state = { log: null, days: new Map(), words: null, day: null, all: null, allRead: false };
const ui = {};

async function loadDay(day) {
  if (state.days.has(day)) return state.days.get(day);
  const listing = state.log.days;
  const i = listing.findIndex((d) => d.day === day);
  // The opening and famous-Game names are read with the first day shown, never before (PV61).
  const names = loadNames(async (file) => {
    const r = await fetch(file);
    if (!r.ok) throw new Error(`${file} answered ${r.status}`);
    return r.json();
  });
  const record = await relayJson(LOG_DAY, { v: "3.0", day });
  await names;
  const check = canVerify() ? await verifyDay(record, listing[i], i === 0 ? ZERO : listing[i - 1].fingerprint, expectedDay(state.log, i)) : null;
  const loaded = { day, record, check, entries: record.entries.map(readEntry) };
  state.days.set(day, loaded);
  return loaded;
}

/**
 * Every sealed day, a few at a time. Runs once; each caller's [progress] hears how many are read, so
 * Check and a search started while the other is reading both count along.
 */
const listeners = new Set();
function loadAll(progress = null) {
  if (state.allRead) return state.all;
  if (progress) listeners.add(progress);
  if (!state.all) {
    const days = state.log.days.map((d) => d.day);
    let done = 0, next = 0;
    const worker = async () => {
      while (next < days.length) {
        await loadDay(days[next++]);
        done++;
        for (const hear of listeners) hear(done, days.length);
      }
    };
    state.all = Promise.all(Array.from({ length: Math.min(6, days.length) }, worker)).then(
      () => {
        state.allRead = true;
        listeners.clear();
      },
      (err) => {
        state.all = null;
        listeners.clear();
        throw err;
      },
    );
  }
  return state.all;
}

/** The word list, or null if it cannot be read or its SHA-256 is not the list's (where it can be computed). */
async function loadWords() {
  try {
    const r = await fetch(WORDLIST_FILE);
    if (!r.ok) return null;
    const bytes = await r.arrayBuffer();
    if (canVerify()) {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (hex !== WORDLIST_SHA256) return null;
    }
    return parseWordList(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

const codeOf = (e) => (state.words && !e.redacted ? logCode(e.gameHash, state.words) : null);
const itemsOf = (loaded) =>
  loaded.entries.map((entry, j) => ({ entry, day: loaded.day, status: loaded.check ? loaded.check.entries[j] : entry.redacted ? "moves not shown" : null, code: codeOf(entry) }));
const allItems = () => state.log.days.flatMap((d) => itemsOf(state.days.get(d.day)));

function showList(title, count, items, opts = {}) {
  $("dayName").textContent = title;
  $("dayCount").innerHTML = count;
  gameList($("games"), items, ({ entry, day, code, at }) => {
    ui.viewer.show(entry, at ?? opts.at ?? null, code);
    // While a search is in the box the address keeps it (#q=); a Game picked from a day names itself.
    if (!searchKind($("q").value)) history.replaceState(null, "", `#${day}/${entry.h.slice(0, 12)}`);
  }, opts);
}

/**
 * The verdict on a day's Fingerprint, in words. "verified" and "does not match" go to the day's chip
 * in the Fingerprints row, which shows the Fingerprint.
 */
function dayVerdict(loaded) {
  const { record, check } = loaded;
  const games = plural(record.entries.length, "Game");
  if (!check) return `${games} &middot; not checked: verification needs HTTPS`;
  const to = (cls, text) => `<button type="button" class="link ${cls}" data-fp="${esc(loaded.day)}">${text}</button>`;
  if (check.ok) return `${games} &middot; ${to("ok-c", "verified")}`;
  const why = !check.sequence ? `a sealed day is missing: this should be ${esc(check.expected)}` : !check.root ? "the Merkle root does not match its entries" : !check.fingerprint || !check.listed ? "the Fingerprint does not match" : !check.prev ? "it does not match the day before" : !check.order ? "entries are out of order" : !check.count ? "the count does not match" : "an entry does not match";
  return `${games} &middot; ${to("bad-c", "does not match")}: ${why}`;
}

async function showDay(day, gameHash = null) {
  state.day = day;
  ui.cal?.select(day);
  ui.chain?.select(day);
  $("q").value = "";
  $("q").classList.remove("bad");
  $("sugg").innerHTML = "";
  showList(dayLabel(day, { weekday: true }), "reading", [], { empty: "" });
  let loaded;
  try {
    loaded = await loadDay(day);
  } catch (err) {
    $("dayCount").innerHTML = `<span class="bad-c">${esc(dayFailure(err))}</span>`;
    return;
  }
  if (state.day !== day) return;
  const items = itemsOf(loaded);
  showList(dayLabel(day, { weekday: true }), dayVerdict(loaded), items, { empty: "No Games entered the log this day." });
  const pick = gameHash ? items.findIndex((it) => it.entry.h.startsWith(gameHash) && !it.entry.redacted) : -1;
  if (pick >= 0) $("games").querySelector(`[data-i="${pick}"]`).click();
  else if (!pickFirst($("games"))) ui.viewer.clear();
}

/**
 * Runs [find] over every entry once all days are read; [stale] says when the input has moved on. The
 * heading is the number found ("1 Game"), not the typed text, which is in the box already. Returns
 * the number of Games found, or nothing when the search stopped.
 */
async function across(find, stale, opts = {}) {
  ui.cal?.select(null);
  ui.chain?.select(null);
  state.day = null;
  showList("Searching", "reading the log", [], { empty: "" });
  try {
    await loadAll((done, total) => !stale() && ($("dayCount").textContent = `reading the log, ${done} of ${total} days`));
  } catch (err) {
    if (!stale()) $("dayCount").innerHTML = `<span class="bad-c">${esc(`${err.message}. ${GAMES_SAFE}`)}</span>`;
    return;
  }
  if (stale()) return;
  // In slices, the browser drawing between them: a search by Moves replays every Game it has not
  // replayed yet, which over a long log takes seconds.
  const items = allItems();
  const found = [];
  // The browser gets a turn about every 50 ms, not after every slice: each turn costs at least 4 ms.
  let turn = performance.now();
  for (let i = 0; i < items.length; i += 1000) {
    for (const it of find(items.slice(i, i + 1000))) found.push(it);
    if (i + 1000 < items.length && performance.now() - turn > 50) {
      $("dayCount").textContent = `searching, ${num(i + 1000)} of ${num(items.length)} entries`;
      await new Promise((resolve) => setTimeout(resolve));
      if (stale()) return;
      turn = performance.now();
    }
  }
  found.reverse();
  // Two kinds of match ("e": first Move e4, or a Log code starting with e) are listed one after the
  // other, each under its label.
  // Each group keeps its share of the 100 rows, so a common first Move (e4) cannot hide the codes.
  const per = opts.groups ? Math.floor(100 / opts.groups.length) : 100;
  const groups = (opts.groups ?? [null]).map((g) => {
    const all = g ? found.filter((it) => it.group === g) : found;
    const more = all.length > per ? `, the latest ${per} shown` : "";
    const label = g && { text: `${g} \u00b7 ${num(all.length)}${more}`, name: `${g}, ${plural(all.length, "Game")}${more}` };
    return all.slice(0, per).map((it) => (g ? { ...it, group: label } : it));
  });
  const shown = groups.flat();
  // A Game in both groups (first Move e4, Log code "eagle ...") is counted once in the heading.
  const games = opts.groups ? new Set(found.map((it) => it.entry.h)).size : found.length;
  const title = plural(games, "Game");
  const count = !opts.groups && found.length > shown.length ? `the latest ${shown.length} shown` : "";
  showList(title, count, shown, { showDay: true, empty: opts.empty ?? "No Games.", at: opts.at });
  if (!pickFirst($("games"))) ui.viewer.clear();
  return games;
}

/** The one search box: Moves ("e4 e5"), or words: a name ("French", "Opera") and a Log code at once. */
function wireSearch() {
  const q = $("q"), sugg = $("sugg");
  const back = () => state.log.days.length && showDay(state.day ?? state.log.days[state.log.days.length - 1].day);
  const suggestFor = (text) => {
    const last = /[a-z-]$/i.test(text) ? text.split(/[^a-z-]+/i).pop() : "";
    const words = state.words ? suggest(last, state.words, 6) : [];
    sugg.innerHTML = words.map((w) => `<button type="button" data-w="${esc(w)}">${esc(w)}</button>`).join("");
  };
  const byMoves = (text) => {
    const sans = parseSan(text);
    across((items) => findByMoves(items, sans), () => q.value !== text, { empty: "No Game starts with these Moves.", at: sans.length });
  };
  const byWords = async (text) => {
    suggestFor(text);
    // Games are listed from the first letter on, narrowing as more is typed: three whole words name
    // one Log code. From three letters the words are also a name: an opening or a famous Game.
    const read = state.words ? readCodeStart(text, state.words) : null;
    const start = moveStart(text);
    const named = searchesNames(text);
    const words = state.words, test = read?.test;
    const notCode = !state.words ? "the word list could not be read" : read.words.length > 3 ? "three words only" : `not in the word list: ${esc(read.unknown.join(", "))}`;
    if (!test && !start && !named) {
      q.classList.toggle("bad", Boolean(state.words));
      ui.cal?.select(null);
      ui.chain?.select(null);
      ui.viewer.clear();
      showList("Log code", state.words ? notCode : `<span class="bad-c">${notCode}</span>`, [], { empty: "" });
      return;
    }
    const MOVE = "First Move", NAME = "Opening or famous Game", CODE = "Log code";
    const groups = [start && MOVE, named && NAME, test && CODE].filter(Boolean);
    const label = (group) => (it) => (groups.length > 1 ? { ...it, group } : it);
    const found = await across((items) => [
      ...(start ? findByMoveStart(items, start).map((it) => ({ ...label(MOVE)(it), at: 1 })) : []),
      ...(named ? findByName(items, text).map(label(NAME)) : []),
      ...(test ? findByCodeStart(items, words, test).map(label(CODE)) : []),
    ], () => q.value !== text, {
      empty: start ? "No Game starts this way." : test ? "No Game has this name or a Log code that starts this way." : `No opening or famous Game has this name, and as a Log code: ${notCode}.`,
      groups: groups.length > 1 ? groups : undefined,
    });
    if (found === 0 && !test && !start && q.value === text) q.classList.add("bad");
  };
  q.addEventListener("input", () => {
    const text = q.value;
    const kind = searchKind(text);
    q.classList.remove("bad");
    sugg.innerHTML = "";
    // Only separators ("-", "?") is nothing typed yet.
    if (!kind || !/[\p{L}\p{N}]/u.test(text)) {
      history.replaceState(null, "", location.pathname + location.search);
      return back();
    }
    history.replaceState(null, "", searchHash(text));
    if (kind === "moves") byMoves(text);
    else byWords(text);
  });
  sugg.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-w]");
    if (!b) return;
    q.value = q.value.replace(/[a-z-]*$/i, "") + b.dataset.w + (readCode(q.value, state.words).words.length < 3 ? " " : "");
    q.focus();
    q.dispatchEvent(new Event("input"));
  });
}

function wireCheck() {
  const run = async () => {
    const button = $("check"), res = $("cres");
    button.disabled = true;
    ui.chain.clear();
    try {
      await loadAll((done, total) => (res.textContent = `reading, ${done} of ${total} days`));
    } catch (err) {
      res.innerHTML = `<span class="bad-c">${esc(err.message)}</span>`;
      button.disabled = false;
      return;
    }
    if (!canVerify()) {
      res.textContent = "not checked: verification needs HTTPS";
      button.disabled = false;
      return;
    }
    let good = 0;
    const total = state.log.days.length;
    for (const d of state.log.days) {
      const ok = state.days.get(d.day).check.ok;
      if (ok) good++;
      ui.chain.mark(d.day, ok);
      ui.cal?.mark(d.day, ok);
    }
    res.innerHTML = `<span class="${good === total ? "ok-c" : "bad-c"}">${good}/${total} days match</span>`;
    $("mini").scrollLeft = $("mini").scrollWidth;
    button.disabled = false;
  };
  $("check").addEventListener("click", run);
  return run;
}

/** The panel's sample Game: the Relay's record next to the log entry, computed here (sample values). */
const SAMPLE_ID = "Vq3kR8wLx2NfT6yHc0PzaJ";
const SAMPLE = [
  ["e2e4", "2026-11-28 19:42:07.311", "W"], ["e7e5", "2026-11-28 21:03:55.902", "B"],
  ["f1c4", "2026-11-29 08:15:40.118", "W"], ["b8c6", "2026-11-29 12:31:02.775", "B"],
  ["d1h5", "2026-11-30 07:58:19.640", "W"], ["g8f6", "2026-11-30 22:10:44.051", "B"],
  ["h5f7", "2026-12-01 06:44:30.287", "W"],
];
async function sample() {
  const day0 = Date.parse(SAMPLE[0][1].slice(0, 10));
  const days = SAMPLE.map((r) => (Date.parse(r[1].slice(0, 10)) - day0) / 86400000 + 1);
  const sans = replay(SAMPLE.map((r) => r[0])).plies.slice(1).map((p) => p.san);
  $("sGameId").textContent = SAMPLE_ID;
  $("sRelay").innerHTML = SAMPLE.map((r, i) => `<tr data-k="${i}"><td class="dim">${i + 1}</td><td>${r[1]}</td><td>${r[2]}</td><td>${r[0]}</td></tr>`).join("");
  $("sLog").innerHTML = SAMPLE.map((r, i) => `<tr data-k="${i}"><td class="dim">${i + 1}</td><td>${sans[i]}</td><td>${days[i]}</td><td class="dim">${r[0]}</td></tr>`).join("");
  const hl = (k) => document.querySelectorAll(".sample-t tr[data-k]").forEach((t) => t.classList.toggle("hl", t.dataset.k === k));
  for (const tb of [$("sRelay"), $("sLog")]) {
    tb.addEventListener("pointerover", (e) => hl(e.target.closest("tr")?.dataset.k));
    tb.addEventListener("pointerleave", () => hl("6"));
  }
  hl("6");
  if (!canVerify()) return;
  const game = await sha256hex(SAMPLE_ID);
  $("sGame").textContent = game.slice(0, 16) + "…";
  $("sGame").dataset.tip = `SHA-256 of the Game ID: <code>${game}</code>`;
  $("sGame").tabIndex = 0;
  if (state.words) $("sCode").textContent = logCode(game, state.words);
  const entry = `{"game":"${game}","timeControl":{"kind":"correspondence","days":3},"moves":[${SAMPLE.map((r) => `"${r[0]}"`).join(",")}],"days":[${days.join(",")}],"endDay":${days.at(-1)},"ending":"final-move","result":"1-0"}`;
  const h = await sha256hex(entry);
  $("sJson").innerHTML = `${esc(entry)}<br><br>entry hash <b>${h.slice(0, 16)}…</b>`;
}

/** Staging's switch between the samples and the real log, in the footer. Never drawn on production. */
function sampleSwitch(current) {
  const p = document.createElement("p");
  p.className = "samples";
  p.id = "samples";
  const link = (name, label) =>
    name === current ? `<b aria-current="page">${esc(label)}</b>` : `<a href="${esc(sampleHref(location.href, name))}">${esc(label)}</a>`;
  p.innerHTML = "Sample: " + [link(null, "Off"), ...SAMPLES.map((n) => link(n, SAMPLE_LABELS[n]))].join(" / ");
  const foot = document.querySelector(".pagefoot");
  // The footer holds only this switch (the credits are in the panel), so it shows only with it.
  foot.append(p);
  foot.hidden = false;
}

async function main() {
  tips($("tip"));
  const about = panel({ button: $("what"), panel: $("about"), scrim: $("scrim"), close: $("close") });
  ui.viewer = viewer({ board: $("board"), status: $("status"), moves: $("moves"), captured: $("captured") });
  const params = new URLSearchParams(location.search);
  const asked = searchOf(location.href);
  if (asked.replace) history.replaceState(null, "", asked.replace);
  if (params.get("about") === "1") about.set(true);
  const sampleName = sampleOf(location.search);
  if (showsSampleSwitch(location.hostname)) sampleSwitch(sampleName);
  if (sampleName) {
    try {
      if (sampleName === "huge") {
        const note = $("note");
        note.textContent = "Building the sample…";
        // `&times=4` (about 100,000 Games) or `&times=40` (about 1,000,000): the page at scale.
        const times = Math.min(40, Math.max(1, Math.floor(Number(new URLSearchParams(location.search).get("times"))) || 1));
        sampleData = await hugeSample({ times, progress: (done, total) => (note.textContent = `Building the sample… ${done} of ${total} days`) });
        note.textContent = "Reading the log.";
      } else {
        const r = await fetch(`sample/${sampleName}.json`);
        if (!r.ok) throw new Error(`the sample answered ${r.status}`);
        sampleData = await r.json();
      }
    } catch (err) {
      $("note").textContent = `The sample could not be read: ${err.message}.`;
      return;
    }
    $("samplebar").hidden = false;
    $("sampleLeave").href = sampleHref(location.href, null);
    document.body.classList.add("sample");
    $("commit").textContent = $("protocol").textContent = "not read (sample data)";
  }
  if (!sampleData) relayJson("/health")
    .then((h) => {
      const sha = typeof h.commit === "string" && /^[0-9a-f]{7,40}$/.test(h.commit) ? h.commit : null;
      $("commit").innerHTML = sha ? `<a href="${REPO}/commit/${sha}">${sha.slice(0, 7)}</a>` : esc(h.commit ?? "unknown");
      $("protocol").textContent = typeof h.protocol === "string" && /^\d+\.\d+$/.test(h.protocol) ? h.protocol : "unknown";
    })
    .catch(() => ($("commit").textContent = $("protocol").textContent = "unavailable"));
  state.words = await loadWords();
  if (!state.words) $("wlnote").hidden = false;
  sample();
  try {
    state.log = await relayJson(LOG);
  } catch (err) {
    $("note").textContent = logFailure(err);
    return;
  }
  const { log } = state;
  if (!log.days.length) {
    $("note").textContent = latestHeading(log).note;
    ui.viewer.idle(NO_REPLAY, true);
    return;
  }
  const total = log.days.reduce((s, d) => s + d.count, 0);
  if (total === 0) {
    $("note").textContent = NO_GAMES;
    ui.viewer.idle(NO_REPLAY, true);
  } else {
    $("note").hidden = true;
  }
  wireSearch();
  $("finders").hidden = false;
  ui.cal = calendar($("cal"), log.days, { onPick: (d) => showDay(d) });
  $("calLabel").hidden = false;
  $("chainrow").hidden = false;
  ui.chain = chainRow($("mini"), log.days, { onPick: (d) => showDay(d), line: $("fpline") });
  // "verified" and "does not match" in a day's heading go to the day's Fingerprint.
  $("dayCount").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-fp]");
    if (b) ui.chain.show(b.dataset.fp);
  });
  const runCheck = wireCheck();
  const latest = log.days[log.days.length - 1].day;
  // "days", not "days sealed": the owner's label "Days sealed" names the calendar (2026-12-05).
  const allTime = [
    [num(total), "Games, all time"],
    [num(log.days.length), log.days.length === 1 ? "day" : "days"],
  ];
  const bars = log.days.length >= MIN_BARS ? log.days : [];
  strip($("strip"), [allTime], bars);
  const link = readHash(location.hash);
  showDay(log.days.some((d) => d.day === link.day) ? link.day : latest, link.game);
  try {
    const f = dayFigures((await loadDay(latest)).entries);
    const head = latestHeading(log);
    const when = head.title.startsWith("Yesterday") ? "yesterday" : `on ${dayLabel(latest, { short: true })}`;
    strip($("strip"), [figureList(f, when), allTime], bars);
  } catch {
    // The strip keeps the all-time figures; the day's list says why the day could not be read.
  }
  // #q=, and an older link's ?q= or ?code=, fill the one search box.
  if (asked.q) {
    $("q").value = asked.q;
    $("q").dispatchEvent(new Event("input"));
  }
  if (params.get("check") === "1") runCheck();
}

if (typeof document !== "undefined") main();
