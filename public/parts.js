// The page's parts, each drawn into an element it is given: hover and tap text, the slide-in panel,
// the strip of figures, the calendar, a list of Games, the replay and the Fingerprints row. None reads
// the log itself; page.js passes each its data, so a layout can use any subset of them.

import { inCheck, startPosition } from "./chess.js";
import { boardSvg, capturedSvg, CELL } from "./board.js";
import { capturedPieces } from "./log.js";

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** [n] with a thousands separator: 25350 as "25,350". */
export const num = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export const plural = (n, one, many = one + "s") => `${num(n)} ${n === 1 ? one : many}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2026-12-04" as "4 Dec 2026", or with [weekday] as "Fri 4 Dec", or [short] as "4 Dec". */
export function dayLabel(day, { weekday = false, short = false } = {}) {
  const [y, m, d] = day.split("-").map(Number);
  if (weekday) return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
  return short ? `${d} ${MONTHS[m - 1]}` : `${d} ${MONTHS[m - 1]} ${y}`;
}
export const utcDay = (date) => date.toISOString().slice(0, 10);
export const addDays = (day, n) => utcDay(new Date(Date.parse(day + "T00:00:00Z") + n * 86400000));

/** Fades a sideways-scrolling row at an edge with more beyond it (classes fl and fr, page.css). */
export function edgeFade(el) {
  const set = () => {
    el.classList.toggle("fl", el.scrollLeft > 1);
    el.classList.toggle("fr", el.scrollWidth - el.scrollLeft - el.clientWidth > 1);
  };
  el.addEventListener("scroll", set, { passive: true });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(set).observe(el);
  set();
  return set;
}

/*
 * ---------- Hover and focus text: any element with data-tip (our own markup only). ----------
 * Mouse and keyboard only: on a touch screen a tooltip stays after the tap and covers what is around it,
 * so nothing the page needs is said only in one. Rows, days and figures carry none.
 */
export function tips(tip) {
  const show = (t, x, y) => {
    tip.innerHTML = t.dataset.tip;
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.max(6, Math.min(innerWidth - r.width - 6, x - r.width / 2)) + "px";
    tip.style.top = (y - r.height - 10 < 4 ? y + 18 : y - r.height - 10) + "px";
  };
  const at = (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (t) show(t, e.clientX, e.clientY);
    else tip.hidden = true;
  };
  document.addEventListener("pointerover", (e) => e.pointerType === "mouse" && at(e));
  document.addEventListener("pointermove", (e) => e.pointerType === "mouse" && at(e));
  document.addEventListener("pointerout", (e) => {
    if (!e.relatedTarget?.closest?.("[data-tip]")) tip.hidden = true;
  });
  document.addEventListener("focusin", (e) => {
    // Keyboard focus only: a tap focuses too, and its tooltip would stay.
    if (!e.target.matches?.(":focus-visible")) return;
    const t = e.target.closest?.("[data-tip]");
    if (!t) return;
    const r = t.getBoundingClientRect();
    show(t, r.left + r.width / 2, r.top);
  });
  document.addEventListener("focusout", () => (tip.hidden = true));
  addEventListener("scroll", () => (tip.hidden = true), { passive: true, capture: true });
}

/* ---------- The slide-in panel: a modal dialog, focus kept inside while it is open. ---------- */
const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])";
export function panel({ button, panel: el, scrim, close }) {
  const isOpen = () => document.body.classList.contains("open");
  const set = (open) => {
    document.body.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
    el.inert = !open;
    if (open) close.focus();
  };
  const shut = () => {
    set(false);
    button.focus();
  };
  button.addEventListener("click", () => set(true));
  scrim.addEventListener("click", shut);
  close.addEventListener("click", shut);
  addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") return shut();
    if (e.key !== "Tab") return;
    const all = [...el.querySelectorAll(FOCUSABLE)];
    const first = all[0], last = all[all.length - 1];
    if (!el.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  return { set, isOpen };
}

/* ---------- The strip: figures in groups, then Games per day. ---------- */
/** [groups] is a list of lists of [value, label]; [days] the log's listing, drawn as Games per day. */
export function strip(el, groups, days) {
  const fig = ([value, label]) => `<div class="sfig"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
  const max = Math.max(1, ...days.map((d) => d.count));
  // At least 60 slots, the latest day on the right, so a young log does not draw a few wide bars.
  const slots = Math.max(60, days.length), off = slots - days.length;
  const bars = days
    .map((d, i) => {
      const h = (32 * d.count) / max + 0.5;
      return `<rect x="${(off + i) * 4}" y="${34 - h}" width="3" height="${h}" fill="${i === days.length - 1 ? "#f0f0f0" : "#4a4a4a"}"/>`;
    })
    .join("");
  const spark = days.length
    ? `<svg class="spark" viewBox="0 0 ${slots * 4} 34" preserveAspectRatio="none" role="img" aria-label="${esc(`Games per day, ${dayLabel(days[0].day)} to ${dayLabel(days[days.length - 1].day)}`)}">${bars}</svg>`
    : "";
  el.innerHTML = groups.map((g) => g.map(fig).join("")).join(`<i class="sep"></i>`) + spark;
  el.hidden = false;
}

/* ---------- The calendar: one square per sealed day, Monday to Sunday top to bottom. ---------- */
export function calendar(el, days, { onPick, cell = 20 } = {}) {
  el.style.setProperty("--c", cell + "px");
  const counts = new Map(days.map((d) => [d.day, d.count]));
  const max = Math.max(1, ...days.map((d) => d.count));
  const shade = (n) => (n === 0 ? "#1c1c1c" : `hsl(0 0% ${Math.round(32 + 62 * Math.min(1, n / max))}%)`);
  // Every sealed day has its square; a long log scrolls sideways, the latest week in view first.
  const last = days[days.length - 1].day;
  const first = days[0].day;
  const lead = (new Date(first + "T00:00:00Z").getUTCDay() + 6) % 7;
  const cells = Array.from({ length: lead }, () => `<span class="pad"></span>`);
  const months = [];
  let i = lead;
  for (let d = first; d <= last; d = addDays(d, 1), i++) {
    const n = counts.get(d) ?? 0;
    const col = Math.floor(i / 7);
    if (d.endsWith("-01") || (d === first && Number(d.slice(8)) < 18)) months[col] = MONTHS[Number(d.slice(5, 7)) - 1] + (d.slice(5, 7) === "01" ? ` ${d.slice(0, 4)}` : "");
    cells.push(`<button type="button" data-day="${d}" tabindex="-1" aria-pressed="false" aria-label="${dayLabel(d)}: ${plural(n, "Game")}"></button>`);
  }
  const cols = Math.ceil(i / 7);
  el.innerHTML =
    `<div class="months" aria-hidden="true">${Array.from({ length: cols }, (_, c) => `<span>${months[c] ?? ""}</span>`).join("")}</div>` +
    `<div class="cal" role="group" aria-label="Sealed days. Arrow keys move between days, Enter opens one.">${cells.join("")}</div>`;
  const buttons = () => [...el.querySelectorAll("button")];
  for (const b of buttons()) b.style.background = shade(counts.get(b.dataset.day) ?? 0);
  el.hidden = false;
  const grid = el.querySelector(".cal");
  grid.addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b) onPick(b.dataset.day);
  });
  // One tab stop: arrows move a day (up, down) or a week (left, right), Home and End to the ends.
  grid.addEventListener("keydown", (ev) => {
    const all = buttons();
    const at = all.indexOf(ev.target);
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[ev.key];
    const to = ev.key === "Home" ? 0 : ev.key === "End" ? all.length - 1 : step === undefined ? -1 : at + step;
    if (at < 0 || to < 0 || to >= all.length) return;
    ev.preventDefault();
    all[at].tabIndex = -1;
    all[to].tabIndex = 0;
    all[to].focus();
  });
  el.scrollLeft = el.scrollWidth;
  edgeFade(el);
  return {
    /** Marks [day] as the one shown, or none for null. */
    select(day) {
      const all = buttons();
      for (const b of all) {
        b.setAttribute("aria-pressed", String(b.dataset.day === day));
        b.tabIndex = b.dataset.day === day ? 0 : -1;
      }
      if (!all.some((b) => b.tabIndex === 0) && all.length) all[all.length - 1].tabIndex = 0;
      // Bring the day shown into the calendar's view when it has scrolled out of it.
      const on = all.find((b) => b.dataset.day === day);
      if (on) {
        const box = el.getBoundingClientRect(), at = on.getBoundingClientRect();
        if (at.left < box.left + 6 || at.right > box.right - 6) el.scrollLeft += at.left - box.left - box.width / 2;
      }
    },
    mark(day, ok) {
      el.querySelector(`[data-day="${day}"]`)?.classList.add(ok ? "ok" : "bad");
    },
  };
}

/* ---------- A list of Games. ---------- */
/** Marks a list with rows below its scrolled view ("more"), so its foot fades instead of cutting a row. */
const fadeFoot = (el) => el.classList.toggle("more", el.scrollHeight - el.scrollTop - el.clientHeight > 1);
const watched = new WeakSet();
/**
 * [items] are {entry, day, status, code}: a read entry, its Log Day, what this browser found
 * ("verified", "does not match", "moves not shown" or null) and its Log code (or null). The code and
 * the time control show under the board when a row is picked, not on the row.
 * With [showDay] each row names its day (a search across days).
 */
export function gameList(el, items, onPick, { showDay = false, empty = "No Games." } = {}) {
  if (!watched.has(el)) {
    watched.add(el);
    el.addEventListener("scroll", () => fadeFoot(el), { passive: true });
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => fadeFoot(el)).observe(el);
  }
  if (!items.length) {
    el.innerHTML = empty ? `<p class="empty">${esc(empty)}</p>` : "";
    fadeFoot(el);
    return;
  }
  const bad = (s) => (s === "does not match" ? `<small class="bad-c">Entry does not match</small>` : "");
  // Items may carry a `group` ({text: "Log code · 3", name: "Log code, 3 Games"}): each group's rows
  // sit in a labelled group, so a screen reader names it on entering.
  el.innerHTML = items
    .map(({ entry: e, day, status, group }, i) => {
      const opens = group && (i === 0 || items[i - 1].group !== group);
      const closes = group && (i === items.length - 1 || items[i + 1].group !== group);
      const head = opens ? `<div class="grp" role="group" aria-label="${esc(group.name)}"><p class="glbl" aria-hidden="true">${esc(group.text)}</p>` : "";
      return head + row(e, day, status, i) + (closes ? "</div>" : "");
    })
    .join("");
  function row(e, day, status, i) {
    if (e.redacted) {
      return `<button type="button" disabled data-i="${i}"><span class="res">&middot;</span><span class="gone">Moves not shown</span><small class="meta">${showDay ? dayLabel(day, { short: true }) : ""}</small>${bad(status)}</button>`;
    }
    // The Move count tells apart rows that otherwise read the same (same opening, same ending).
    const when = showDay ? dayLabel(day, { short: true }) : e.kind === "correspondence" ? plural(e.endDay, "day") : "";
    const right = [plural(e.moves.length, "Move"), when].filter(Boolean).join(" \u00b7 ");
    return (
      `<button type="button" data-i="${i}" aria-pressed="false"${e.famous ? ' class="famous"' : e.follows ? ' class="follows"' : ""}>` +
      `<span class="res">${esc(e.result)}</span><span class="op">${esc(e.famous ?? e.follows?.label ?? e.opening)}</span><small class="meta">${esc(right)}</small>` +
      `<small class="wide">${esc(e.endingText)}</small>${bad(status)}</button>`
    );
  }
  el.scrollTop = 0;
  fadeFoot(el);
  el.onclick = (ev) => {
    const b = ev.target.closest("button[data-i]");
    if (!b || b.disabled) return;
    for (const x of el.querySelectorAll("button")) if (!x.disabled) x.setAttribute("aria-pressed", String(x === b));
    onPick(items[Number(b.dataset.i)], Number(b.dataset.i));
  };
}

/** Presses the first Game of a list that can be replayed; returns false if there is none. */
export function pickFirst(el) {
  const b = el.querySelector("button[data-i]:not([disabled])");
  if (b) b.click();
  return Boolean(b);
}

/* ---------- Moving through time: a wheel, a trackpad or a finger, one step at a time. ---------- */
// Pixels of scrolling per step. A wheel's notch (100 px in Chrome, 3 lines in Firefox) is one step:
// each event counts for at most one, so a trackpad's flick cannot fly to the end either.
const WHEEL_STEP = 40, TOUCH_STEP = 24, LINE = 16;

/**
 * Turns a wheel or a finger's drag over [el] into steps through time while [active]() is true:
 * [onStep](1) forward, [onStep](-1) back. Down and right are forward. A finger moves time as it
 * would scroll a page: dragging up or left goes forward. The element scrolls nothing itself while
 * active (the caller sets `touch-action: none` on it then, page.css .scrubs).
 */
export function scrubber(el, onStep, active) {
  let acc = 0, last = null;
  const add = (d, per) => {
    if (Math.sign(d) !== Math.sign(acc)) acc = 0;
    acc += d;
    while (Math.abs(acc) >= per) {
      const dir = Math.sign(acc);
      acc -= dir * per;
      onStep(dir);
    }
  };
  const major = (dx, dy) => (Math.abs(dy) >= Math.abs(dx) ? dy : dx);
  el.addEventListener("wheel", (ev) => {
    if (!active()) return;
    ev.preventDefault();
    const unit = ev.deltaMode === 1 ? LINE : ev.deltaMode === 2 ? el.clientHeight : 1;
    const d = major(ev.deltaX, ev.deltaY) * unit;
    add(Math.max(-WHEEL_STEP, Math.min(WHEEL_STEP, d)), WHEEL_STEP);
  }, { passive: false });
  el.addEventListener("pointerdown", (ev) => {
    if (ev.pointerType === "mouse" || !active()) return;
    last = { x: ev.clientX, y: ev.clientY };
    acc = 0;
  });
  el.addEventListener("pointermove", (ev) => {
    if (!last || ev.pointerType === "mouse") return;
    const dx = last.x - ev.clientX, dy = last.y - ev.clientY;
    last = { x: ev.clientX, y: ev.clientY };
    add(major(dx, dy), TOUCH_STEP);
  });
  for (const type of ["pointerup", "pointercancel"]) el.addEventListener(type, () => (last = null));
}

/* ---------- The replay, on the Tool's board. ---------- */
/**
 * The pieces that travel when the replay steps from ply [from] to ply [to] of [plies], each
 * {piece, from, to} in squares: the piece moved, and the rook too when the king castles. Backwards
 * each travels the other way. A promoted piece travels from the pawn's square; a captured piece,
 * en passant too, just goes or comes back. Nothing travels on a jump of more than one ply.
 */
export function glides(plies, from, to) {
  if (Math.abs(to - from) !== 1) return [];
  const move = plies[Math.max(from, to)], before = plies[Math.min(from, to)].pos.board;
  const forward = to > from;
  const out = [{ piece: forward ? move.pos.board[move.to] : before[move.from], from: move.from, to: move.to }];
  if (before[move.from].toUpperCase() === "K" && Math.abs(move.to - move.from) === 2) {
    const rook = move.to > move.from ? move.from + 3 : move.from - 4;
    out.push({ piece: before[rook], from: rook, to: (move.from + move.to) / 2 });
  }
  return forward ? out : out.map((g) => ({ ...g, from: g.to, to: g.from }));
}

// Just long enough to see the piece travel, short enough to read as part of the step: about the
// 0.1 s perceptual cycle (Card, Moran and Newell 1983; Nielsen 1993).
const GLIDE_MS = 120;
const still = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: true };

/**
 * Day labels show only for correspondence Games: the log has no timing for any other kind. The
 * caption at the start and at the end carries the time control and the Game's Log code, labelled.
 * The Move shown is one number, [ply]: the keys and the scrubber over the board, and a click on a
 * Move or a Move number, all go through go(). The Move list scrolls as any list does. The board is the keyboard's
 * slider (role="slider" in index.html), so a screen reader hears each step.
 */
export function viewer({ board, status, moves, captured }) {
  let cur = null, curCode = null, ply = 0, idle = "Pick a Game to replay it.", sprite = "pieces.svg";
  // Safari revalidates an external sprite for every new <use> (pieces.svg is served max-age=0,
  // must-revalidate) and paints the pieces empty until the answer comes: every piece blinks out
  // while stepping fast. The sprite in the page itself is never fetched again.
  fetch(sprite)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((text) => {
      const holder = document.createElement("div");
      holder.hidden = true;
      holder.innerHTML = text;
      if (!holder.querySelector("symbol")) return;
      document.body.append(holder);
      sprite = "";
      for (const u of [...board.querySelectorAll("use"), ...captured.querySelectorAll("use")]) u.setAttribute("href", u.getAttribute("href").replace(/^[^#]*/, ""));
    })
    .catch(() => {});
  const days = () => cur && cur.kind === "correspondence";
  const span = (s) => `<span>${s}</span>`;
  const draw = () => {
    const plies = cur ? cur.game.plies : [{ pos: startPosition() }];
    const p = plies[ply];
    const check = inCheck(p.pos) ? p.pos.board.indexOf(p.pos.white ? "K" : "k") : -1;
    board.innerHTML = boardSvg({ board: p.pos.board, lastMove: ply ? p : null, check, label: ply ? `Position after ${plural(ply, "Move")}` : "The start Position", sprite });
    captured.innerHTML = capturedSvg(capturedPieces(plies, ply), sprite);
    board.setAttribute("aria-valuemax", String(plies.length - 1));
    board.setAttribute("aria-valuenow", String(ply));
    board.setAttribute("aria-valuetext", !cur ? idle : ply === 0 ? "Start" : `Move ${Math.ceil(ply / 2)}, ${ply % 2 ? "White" : "Black"}: ${p.san}`);
    board.classList.toggle("scrubs", Boolean(cur));
    if (!cur) {
      status.innerHTML = span(esc(idle));
      moves.innerHTML = "";
      return;
    }
    const n = plies.length - 1;
    const code = curCode ? `<span>Log code <span class="code">${esc(curCode)}</span></span>` : "";
    const stop = cur.game.error ? span(`The replay stops at Move ${cur.game.error.ply}: ${esc(cur.game.error.move)} is not legal here`) : "";
    status.innerHTML =
      ply === n
        ? span(`<b>${esc(cur.result)}</b>`) + (cur.famous ? span(`<span class="famous-c">${esc(cur.famous)}</span>`) : cur.follows ? span(`<span class="follows-c">${esc(cur.follows.label)}</span>`) : "") + (cur.follows?.at + 1 === ply ? span(`<span class="leaves-c">${esc(cur.follows.leaves)}</span>`) : "") + span(esc(cur.endingText) + (cur.mated ? ` on ${cur.mated}` : "")) + (days() ? span(`ended on day ${cur.endDay}`) : "") + span(esc(cur.timeControl)) + code + stop
        : ply === 0
          ? (cur.famous ? span(`<b class="famous-c">${esc(cur.famous)}</b>`) : cur.follows ? span(`<b class="follows-c">${esc(cur.follows.label)}</b>`) : "") + span(esc(cur.opening)) + span(plural(n, "Move")) + span(esc(cur.timeControl)) + code + stop
          : span(`Move ${Math.ceil(ply / 2)}, ${ply % 2 ? "White" : "Black"}: <b>${esc(p.san)}</b>`) + (days() ? span(`day ${cur.days[ply - 1]}`) : "") + (cur.follows?.at + 1 === ply ? span(`<span class="leaves-c">${esc(cur.follows.leaves)}</span>`) : "");
    for (const b of moves.querySelectorAll("button[data-k]")) b.setAttribute("aria-current", String(Number(b.dataset.k) === ply));
  };
  /**
   * Brings the Move shown into the list's view when the Move changes, never otherwise, so it does
   * not fight the reader's own scrolling: by as little as it can for a step, to the middle for a
   * new Game, at once, so the next step measures where the list really is (.moves is positioned,
   * so offsetTop is inside it).
   */
  const reveal = (middle) => {
    const on = moves.querySelector('button[aria-current="true"]');
    const top = on ? on.offsetTop : 0, bottom = on ? top + on.offsetHeight : 0;
    if (middle) return moves.scrollTo({ top: on ? top - (moves.clientHeight - on.offsetHeight) / 2 : 0, behavior: "instant" });
    if (top < moves.scrollTop) moves.scrollTo({ top, behavior: "instant" });
    else if (bottom > moves.scrollTop + moves.clientHeight) moves.scrollTo({ top: bottom - moves.clientHeight, behavior: "instant" });
  };
  let stepAt = -Infinity;
  /**
   * The pieces of a one-ply step glide from their old squares to the drawn Position. A step that
   * comes within a glide of the last lands at once, and the redrawn board drops any glide under
   * way, so a fast scroll or a held key never waits for one.
   */
  const glide = (was) => {
    const now = performance.now(), quick = now - stepAt < GLIDE_MS;
    stepAt = now;
    if (quick || still.matches) return;
    for (const g of glides(cur.game.plies, was, ply)) {
      const use = board.querySelector(`use[data-sq="${g.to}"]`);
      if (!use?.animate) continue;
      // Last drawn, so it passes over the pieces on its way.
      use.parentNode.append(use);
      const dx = ((g.from % 8) - (g.to % 8)) * CELL, dy = (Math.floor(g.to / 8) - Math.floor(g.from / 8)) * CELL;
      use.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: GLIDE_MS, easing: "ease-out" });
    }
  };
  const go = (k) => {
    if (!cur) return;
    const was = ply;
    ply = Math.max(0, Math.min(cur.game.plies.length - 1, k));
    if (ply === was) return;
    draw();
    glide(was);
    reveal(false);
  };
  scrubber(board, (dir) => go(ply + dir), () => Boolean(cur));
  board.addEventListener("keydown", (ev) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[ev.key];
    const jump = { Home: 0, End: 1e6 }[ev.key];
    if (!cur || (step === undefined && jump === undefined)) return;
    ev.preventDefault();
    go(step === undefined ? jump : ply + step);
  });
  moves.addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b) go(Number(b.dataset.k ?? b.dataset.to));
  });
  draw();
  return {
    /** Shows [entry] at Move [at] (the end by default), with its Log code [code] when there is one. */
    show(entry, at = null, code = null) {
      cur = entry;
      curCode = code;
      const pl = entry.game.plies;
      let rows = "";
      for (let k = 1; k < pl.length; k += 2) {
        // The first Move that is not the followed famous Game's carries a mark (PV63).
        const leaves = entry.follows ? entry.follows.at + 1 : -1;
        const cell = (i) => (pl[i] ? `<button type="button" data-k="${i}"${i === leaves ? ` class="leaves" title="${esc(entry.follows.leaves)}"` : ""}>${esc(pl[i].san)}${days() ? `<small>day ${entry.days[i - 1]}</small>` : ""}</button>` : "<i></i>");
        rows += `<div class="mrow"><button type="button" class="num" data-to="${k}" aria-label="Move ${(k + 1) / 2}">${(k + 1) / 2}</button>${cell(k)}${cell(k + 1)}</div>`;
      }
      moves.innerHTML = rows;
      ply = at ?? pl.length - 1;
      draw();
      reveal(true);
    },
    /** What the caption says with no Game shown; [none] says the log has no Game to replay. */
    idle(text, none = false) {
      idle = text;
      board.closest(".viewer")?.classList.toggle("none", none);
      if (!cur) draw();
    },
    clear() {
      cur = null;
      curCode = null;
      ply = 0;
      draw();
    },
  };
}

/* ---------- The Fingerprints row: one chip per sealed day, chained. ---------- */
/**
 * One tab stop, on the latest day; arrow keys, Home and End move between days, and a click or Enter
 * opens the day ([onPick]). Each chip shows its Fingerprint's first 6 characters; the day shown is
 * outlined, and [line] spells out its Fingerprint and the day before's in full.
 */
export function chainRow(el, days, { onPick = () => {}, line = null } = {}) {
  el.innerHTML = days
    .map((d, k) => {
      const day = esc(d.day);
      const name = `${dayLabel(d.day)}, ${plural(d.count, "Game")}, Fingerprint ${d.fingerprint}`;
      return `${k ? `<i data-link="${day}"></i>` : ""}<div data-day="${day}" role="button" tabindex="${k === days.length - 1 ? 0 : -1}" aria-label="${esc(name)}">${esc(dayLabel(d.day, { short: true }))} <b>${esc(d.fingerprint.slice(0, 6))}</b></div>`;
    })
    .join("");
  el.addEventListener("click", (ev) => {
    const d = ev.target.closest("div[data-day]");
    if (d) onPick(d.dataset.day);
  });
  el.addEventListener("keydown", (ev) => {
    const all = [...el.querySelectorAll("div[data-day]")];
    const at = all.indexOf(ev.target);
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[ev.key];
    if (at >= 0 && (ev.key === "Enter" || ev.key === " ")) {
      ev.preventDefault();
      return onPick(all[at].dataset.day);
    }
    const to = ev.key === "Home" ? 0 : ev.key === "End" ? all.length - 1 : step === undefined ? -1 : at + step;
    if (at < 0 || to < 0 || to >= all.length) return;
    ev.preventDefault();
    all[at].tabIndex = -1;
    all[to].tabIndex = 0;
    all[to].focus();
  });
  el.scrollLeft = el.scrollWidth;
  edgeFade(el);
  return {
    /** Outlines [day]'s chip as the day shown and writes its Fingerprints in [line]; null for none. */
    select(day) {
      const i = days.findIndex((d) => d.day === day);
      for (const c of el.querySelectorAll("div[data-day]")) c.classList.toggle("sel", c.dataset.day === day);
      if (!line) return;
      line.hidden = i < 0;
      if (i < 0) return;
      const prev = i ? days[i - 1].fingerprint : "0".repeat(64);
      line.innerHTML = `${esc(dayLabel(day))}: Fingerprint <code>${esc(days[i].fingerprint)}</code>, day before <code>${esc(prev)}</code>`;
    },
    /** Scrolls [day]'s chip into view and focuses it; the line under the row shows its Fingerprint. */
    show(day) {
      const chip = el.querySelector(`div[data-day="${day}"]`);
      if (!chip) return;
      for (const c of el.querySelectorAll("div[data-day]")) c.tabIndex = c === chip ? 0 : -1;
      chip.scrollIntoView({ block: "nearest", inline: "center" });
      chip.focus({ preventScroll: true });
      line?.scrollIntoView({ block: "nearest" });
    },
    mark(day, ok) {
      const cls = ok ? "ok" : "bad";
      el.querySelector(`[data-day="${day}"]`)?.classList.add(cls);
      el.querySelector(`[data-link="${day}"]`)?.classList.add(cls);
    },
    clear() {
      for (const x of el.querySelectorAll(".ok, .bad")) x.classList.remove("ok", "bad");
    },
  };
}
