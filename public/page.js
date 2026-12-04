// The public page: reads /health and the Public Log from the Relay it is served by, verifies each
// day it shows, and replays its Games on the Tool's board. Same origin only.

import { inCheck, kind, startPosition } from "./chess.js";
import { boardSvg, PIECE_SET } from "./board.js";
import { ZERO, verifyDay, expectedDay, readEntry, dayFigures } from "./log.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NAMES = { P: ["pawn", "pawns"], N: ["knight", "knights"], B: ["bishop", "bishops"], R: ["rook", "rooks"], Q: ["queen", "queens"] };
const REPO = "https://github.com/yarosz/light-chess";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** "2026-12-04" as "4 Dec 2026". */
export const dayLabel = (day) => {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

const utcDay = (date) => date.toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(new Date(Date.parse(day + "T00:00:00Z") + n * 86400000));

/** Where the log starts: its first day, or, before the Relay's first heartbeat (PV31), not yet. */
const logStart = (log) => (log.first ? `The log starts on ${dayLabel(log.first)}.` : "The log starts with the Relay's first heartbeat, within 5 minutes of its first deploy.");

/** The heading and note for the latest sealed day, or for a log with none sealed yet. */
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

/** The figures row: label and value, for a day that may hold no Games. */
export function figureList(f) {
  return [
    [String(f.games), f.games === 1 ? "Game entered the log" : "Games entered the log"],
    [String(f.moves), f.moves === 1 ? "Move played in them" : "Moves played in them"],
    [f.medianDays === null ? "none" : plural(f.medianDays, "day"), "median Game length"],
    [f.mateShare === null ? "none" : `${f.mateShare}%`, "ended in checkmate"],
  ];
}

async function getJson(path) {
  const r = await fetch(path, { headers: { accept: "application/json" } });
  if (!r.ok) throw Object.assign(new Error(`${path} answered ${r.status}`), { status: r.status });
  return r.json();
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

/** What the page says when `/v2/log` cannot be read. A fetch that never answers throws a TypeError. */
export function logFailure(err) {
  if (err.status === 404) return "The log is not published yet.";
  if (err instanceof TypeError) return "The log could not be reached.";
  return `The log could not be read: ${err.message}.`;
}

const canVerify = () => Boolean(globalThis.crypto?.subtle);

/** The captured pieces of one side, fanned as the Tool's captured-pieces row: same kind overlaps, kinds apart. */
function capturedSvg(pieces, black) {
  const size = 30, same = (size * 5) / 15, apart = (size * 14.5) / 15;
  let x = 0, prev = null;
  const uses = [];
  for (const p of pieces) {
    if (prev !== null) x += kind(p) === kind(prev) ? same : apart;
    const id = `${PIECE_SET}-${black ? "captured-b" : "w"}${kind(p)}`;
    uses.push(`<use href="pieces.svg#${id}" x="${x}" y="0" width="${size}" height="${size}"/>`);
    prev = p;
  }
  const width = pieces.length ? x + size : 1;
  return `<svg viewBox="0 0 ${width} ${size}" width="${width}" height="${size}" aria-hidden="true">${uses.join("")}</svg>`;
}

function captureWords(pieces) {
  const counts = {};
  for (const p of pieces) counts[kind(p)] = (counts[kind(p)] ?? 0) + 1;
  return Object.entries(counts).map(([k, n]) => `${n} ${NAMES[k][n === 1 ? 0 : 1]}`).join(", ");
}

const $ = (id) => document.getElementById(id);
const state = { log: null, days: new Map(), day: null, game: -1, ply: 0 };

async function loadDay(day) {
  if (state.days.has(day)) return state.days.get(day);
  const listing = state.log.days;
  const i = listing.findIndex((d) => d.day === day);
  const record = await getJson(`/v2/log/${day}`);
  const check = canVerify() ? await verifyDay(record, listing[i], i === 0 ? ZERO : listing[i - 1].fingerprint, expectedDay(state.log, i)) : null;
  const loaded = { record, check, entries: record.entries.map(readEntry) };
  state.days.set(day, loaded);
  return loaded;
}

function showLatest(loaded) {
  const f = dayFigures(loaded.entries);
  $("figs").innerHTML = figureList(f).map(([b, s]) => `<div><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join("");
  $("yBody").hidden = false;
  if (!f.games) {
    $("yNote").textContent = "No Games ended on this day. The day is sealed with no entries, and the chain goes on through it.";
    $("yNote").hidden = false;
  } else if (f.covered < f.games) {
    $("yNote").textContent = `Moves removed from ${plural(f.games - f.covered, "entry", "entries")}. The other figures cover the remaining ${plural(f.covered, "Game")}.`;
    $("yNote").hidden = false;
  } else {
    $("yNote").hidden = true;
  }
  const lost = f.captured.white.length + f.captured.black.length;
  $("capTitle").textContent = lost ? `${plural(lost, "piece")} captured` : "Pieces captured";
  $("captured").innerHTML = [["White lost", f.captured.white, false], ["Black lost", f.captured.black, true]]
    .map(([label, pieces, black]) => `<div class="side"><span>${label}</span>${pieces.length ? capturedSvg(pieces, black) : "<span>none</span>"}</div>`)
    .join("");
  $("capNote").textContent = lost
    ? `White lost ${captureWords(f.captured.white) || "nothing"}. Black lost ${captureWords(f.captured.black) || "nothing"}.`
    : "No piece was captured on this day.";
  const top = Math.max(1, ...f.endings.map((r) => r[1]));
  const ends = $("ends");
  ends.innerHTML = f.endings.length
    ? f.endings.map(([k, v]) => `<span>${esc(k)}</span><div class="bar"></div><span>${v}</span>`).join("")
    : `<span class="note">No Games.</span>`;
  ends.querySelectorAll(".bar").forEach((bar, i) => (bar.style.width = `${(100 * f.endings[i][1]) / top}%`));
  const firstMoves = new Map(loaded.entries.filter((e) => !e.redacted).map((e) => [e.opening, e.game.plies.slice(1, 5).map((p) => p.san).join(" ")]));
  $("opens").querySelector("tbody").innerHTML = f.openings.length
    ? f.openings.map(([name, n]) => `<tr><td>${esc(name)}</td><td>${esc(firstMoves.get(name))}</td><td class="num">${n}</td></tr>`).join("")
    : `<tr><td colspan="3" class="note">No Games.</td></tr>`;
}

function showCalendar() {
  const { log } = state;
  const cal = $("cal");
  if (!log.days.length) {
    $("calNote").textContent = `${logStart(log)} No day has been sealed yet.`;
    return;
  }
  const counts = new Map(log.days.map((d) => [d.day, d.count]));
  const max = Math.max(1, ...log.days.map((d) => d.count));
  const shade = (n) => (n ? `color-mix(in srgb, var(--ink) ${Math.round(28 + (72 * n) / max)}%, var(--bg))` : "");
  const lastDay = log.days[log.days.length - 1].day;
  const firstShown = log.days.length > 182 ? addDays(lastDay, -181) : log.days[0].day;
  const lead = (new Date(firstShown + "T00:00:00Z").getUTCDay() + 6) % 7;
  const cells = Array.from({ length: lead }, () => `<span></span>`);
  for (let d = firstShown; d <= lastDay; d = addDays(d, 1)) {
    const n = counts.get(d) ?? 0;
    cells.push(`<button type="button" data-day="${d}" tabindex="-1" aria-pressed="false" title="${dayLabel(d)}: ${plural(n, "Game")}" aria-label="${dayLabel(d)}: ${plural(n, "Game")}"></button>`);
  }
  cal.innerHTML = cells.join("");
  cal.hidden = false;
  cal.querySelectorAll("button").forEach((b) => {
    const s = shade(counts.get(b.dataset.day) ?? 0);
    if (s) b.style.background = s;
  });
  const total = log.days.reduce((s, d) => s + d.count, 0);
  $("calNote").textContent = `The log starts on ${dayLabel(log.first)}. ${plural(log.days.length, "day")} sealed, ${plural(total, "Game")} in all. Weeks run Monday to Sunday, top to bottom. Arrow keys move between days, and Enter opens one.`;
  $("key").hidden = false;
  const ramp = $("ramp");
  ramp.textContent = "Fewer";
  for (const n of [1, Math.ceil(max / 2), max]) {
    const i = document.createElement("i");
    i.style.background = shade(n);
    ramp.append(i);
  }
  ramp.append("more");
}

async function showDay(day, gameHash = null) {
  state.day = day;
  $("cal").querySelectorAll("button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.day === day));
    b.tabIndex = b.dataset.day === day ? 0 : -1;
  });
  const shown = $("cal").querySelectorAll("button");
  if (shown.length && ![...shown].some((b) => b.tabIndex === 0)) shown[shown.length - 1].tabIndex = 0;
  $("dayTitle").textContent = dayLabel(day);
  $("chain").innerHTML = "<span>Fingerprint</span><span>checking</span>";
  $("games").innerHTML = "";
  let loaded;
  try {
    loaded = await loadDay(day);
  } catch (err) {
    $("chain").innerHTML = `<span>Day</span><span class="bad">could not be read: ${esc(err.message)}</span>`;
    return;
  }
  if (state.day !== day) return;
  const { record, check, entries } = loaded;
  $("dayTitle").textContent = `${dayLabel(day)}, ${plural(entries.length, "Game")}`;
  $("chain").innerHTML = chainRows(record, check);
  $("games").innerHTML = entries.length
    ? entries.map((e, j) => entryButton(e, j, check ? check.entries[j] : e.redacted ? "moves removed" : "not checked")).join("")
    : `<p class="note">No Games entered the log this day.</p>`;
  const pick = gameHash ? entries.findIndex((e) => e.h.startsWith(gameHash)) : -1;
  const first = entries.findIndex((e) => !e.redacted);
  if (pick >= 0 && !entries[pick].redacted) showGame(pick);
  else if (first >= 0) showGame(first);
  else clearReplay();
}

/** The day's Fingerprint and the day before's, with what this browser found; [check] is null when it cannot hash. */
function chainRows(record, check) {
  const verdict = (ok, yes, no) => `<span class="${ok ? "ok" : "bad"}">${ok ? yes : no}</span>`;
  const row = (label, value) => `<span>${label}</span>${value}`;
  if (!check) {
    const note = `<span class="bad">not checked: verification needs HTTPS</span>`;
    return row("Fingerprint", `<code>${esc(record.fingerprint)}</code>`) + row("", note) + row("Day before", `<code>${esc(record.prev)}</code>`);
  }
  const fingerprint = !check.fingerprint
    ? `does not match: this browser computes ${esc(check.computed)}`
    : "does not match the Fingerprint the log lists for this day";
  let rows =
    row("Fingerprint", `<code>${esc(record.fingerprint)}</code>`) +
    row("", verdict(check.fingerprint && check.listed, "verified in this browser", fingerprint)) +
    row("Day before", `<code>${esc(record.prev)}</code>`) +
    row("", verdict(check.prev, record.prev === ZERO ? "none: this is the first day of the log" : "matches the day before", "does not match the day before"));
  if (!check.sequence) rows += row("Days", verdict(false, "", `a sealed day is missing: this should be ${esc(check.expected)}`));
  if (!check.order) rows += row("Entries", verdict(false, "", "not in strictly ascending order of hash"));
  if (!check.count) rows += row("Count", verdict(false, "", `the log lists ${state.log.days.find((d) => d.day === state.day).count}, the day holds ${record.entries.length}`));
  return rows;
}

function entryButton(e, j, status) {
  const hash = `Entry ${esc(e.h.slice(0, 12))}`;
  const mark = status === "does not match" ? `<span class="bad">does not match</span>` : status;
  if (e.redacted) {
    return `<button type="button" disabled data-j="${j}"><span>Moves removed</span><small></small><small class="wide">${hash}, ${mark}. Its hash is still in the Fingerprint.</small></button>`;
  }
  const moves = plural(e.moves.length, "Move");
  return (
    `<button type="button" data-j="${j}" aria-pressed="false"><span>${esc(e.opening)}</span><small>${esc(e.result)}</small>` +
    `<small>${esc(e.endingText)}, ${moves}</small><small>${plural(e.endDay, "day")} long</small>` +
    `<small class="wide">${esc(e.timeControl)}. ${hash}, ${mark}.</small></button>`
  );
}

function clearReplay() {
  state.game = -1;
  $("gameTitle").textContent = "Replay";
  $("board").innerHTML = boardSvg({ board: startPosition().board, label: "The start Position" });
  $("moves").innerHTML = "";
  $("status").textContent = "Pick a Game from the day to replay it.";
  for (const id of ["prev", "next", "slider"]) $(id).disabled = true;
}

function current() {
  return state.days.get(state.day).entries[state.game];
}

function showGame(j) {
  state.game = j;
  const e = current();
  $("games").querySelectorAll("button").forEach((b) => b.getAttribute("aria-pressed") !== null && b.setAttribute("aria-pressed", String(Number(b.dataset.j) === j)));
  $("gameTitle").textContent = `${e.opening}, ${e.result}`;
  const n = e.game.plies.length - 1;
  $("slider").max = String(n);
  for (const id of ["prev", "next", "slider"]) $(id).disabled = false;
  let rows = "";
  for (let k = 1; k <= n; k += 2) {
    const cell = (i) => (i <= n ? `<button type="button" data-k="${i}">${esc(e.game.plies[i].san)}<small>day ${e.days[i - 1]}</small></button>` : "<span></span>");
    rows += `<div class="mrow"><span>${(k + 1) / 2}.</span>${cell(k)}${cell(k + 1)}</div>`;
  }
  $("moves").innerHTML = rows;
  $("moves").scrollTop = 0;
  history.replaceState(null, "", `#${state.day}/${e.h.slice(0, 12)}`);
  setPly(n);
}

function setPly(k) {
  const e = current();
  const n = e.game.plies.length - 1;
  k = Math.max(0, Math.min(n, k));
  state.ply = k;
  const ply = e.game.plies[k];
  const check = inCheck(ply.pos) ? ply.pos.board.indexOf(ply.pos.white ? "K" : "k") : -1;
  $("board").innerHTML = boardSvg({ board: ply.pos.board, lastMove: k ? ply : null, check, label: `Position after ${plural(k, "Move")}` });
  $("slider").value = String(k);
  $("slider").setAttribute("aria-valuetext", k === 0 ? "Start" : `Move ${Math.ceil(k / 2)}, ${k % 2 ? "White" : "Black"}: ${ply.san}`);
  const tail = e.game.error ? ` The replay stops at Move ${e.game.error.ply}: ${e.game.error.move} is not legal here.` : "";
  $("status").textContent =
    k === 0
      ? `Start. ${plural(n, "Move")} over ${plural(e.endDay, "day")}.${tail}`
      : k === n
        ? `${e.endingText}${e.mated ? " on " + e.mated : ""}. ${e.result}, day ${e.endDay}.${tail}`
        : `Move ${Math.ceil(k / 2)}, ${k % 2 ? "White" : "Black"}: ${ply.san}, day ${e.days[k - 1]}.`;
  const box = $("moves");
  let on = null;
  box.querySelectorAll("button").forEach((b) => {
    const active = Number(b.dataset.k) === k;
    b.setAttribute("aria-current", String(active));
    if (active) on = b;
  });
  if (on) {
    const top = on.offsetTop - box.offsetTop, bottom = top + on.offsetHeight;
    if (top < box.scrollTop || bottom > box.scrollTop + box.clientHeight) box.scrollTop = top - box.clientHeight / 2;
  }
}

function wire() {
  $("cal").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b) showDay(b.dataset.day);
  });
  // One tab stop for the calendar: arrows move a day (up, down) or a week (left, right), Home and End to the ends.
  $("cal").addEventListener("keydown", (ev) => {
    const days = [...$("cal").querySelectorAll("button")];
    const i = days.indexOf(ev.target);
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[ev.key];
    const to = ev.key === "Home" ? 0 : ev.key === "End" ? days.length - 1 : step === undefined ? -1 : i + step;
    if (i < 0 || to < 0 || to >= days.length) return;
    ev.preventDefault();
    days[i].tabIndex = -1;
    days[to].tabIndex = 0;
    days[to].focus();
  });
  $("games").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b && !b.disabled) showGame(Number(b.dataset.j));
  });
  $("moves").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b) setPly(Number(b.dataset.k));
  });
  $("slider").addEventListener("input", (ev) => setPly(Number(ev.target.value)));
  $("prev").addEventListener("click", () => setPly(state.ply - 1));
  $("next").addEventListener("click", () => setPly(state.ply + 1));
  $("board").addEventListener("keydown", (ev) => {
    if (state.game < 0) return;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[ev.key];
    const jump = { Home: 0, End: Infinity }[ev.key];
    if (step === undefined && jump === undefined) return;
    ev.preventDefault();
    setPly(step === undefined ? (jump === Infinity ? 1e6 : 0) : state.ply + step);
  });
}

async function main() {
  wire();
  clearReplay();
  getJson("/health")
    .then((h) => {
      const sha = typeof h.commit === "string" && /^[0-9a-f]{7,40}$/.test(h.commit) ? h.commit : null;
      $("commit").innerHTML = sha ? `<a href="${REPO}/commit/${sha}">${sha.slice(0, 7)}</a>` : esc(h.commit ?? "unknown");
    })
    .catch(() => ($("commit").textContent = "unavailable"));
  try {
    state.log = await getJson("/v2/log");
  } catch (err) {
    $("yTitle").textContent = "The latest day";
    $("yNote").textContent = logFailure(err);
    $("calNote").textContent = logFailure(err);
    $("dayTitle").textContent = "No day to show";
    return;
  }
  const head = latestHeading(state.log);
  $("yTitle").textContent = head.title;
  showCalendar();
  if (!state.log.days.length) {
    $("yNote").textContent = head.note;
    $("dayTitle").textContent = "No sealed day yet";
    $("games").innerHTML = `<p class="note">When the first day is sealed, its Games are listed here.</p>`;
    return;
  }
  const latest = state.log.days[state.log.days.length - 1].day;
  const link = readHash(location.hash);
  const day = state.log.days.some((d) => d.day === link.day) ? link.day : latest;
  try {
    showLatest(await loadDay(latest));
  } catch (err) {
    $("yNote").textContent = `The latest day could not be read: ${err.message}.`;
  }
  showDay(day, link.game);
}

if (typeof document !== "undefined") main();
