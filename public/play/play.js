// The web client's page (decision log PV60): Share or enter a code, then play the Game on a board.
// Everything about the protocol is in client.js and every rule in ../chess.js and rules.js; this file
// draws and listens. The Game on screen has a live socket while the page is visible (live.js), and the
// page also reads the Relay every 10 seconds while it is visible (every minute while the socket is
// open) and every 2 minutes while hidden, and never in the background.

import { Client, DAYS, gameHash, inviteHash, route } from "./client.js";
import { legalMoves, inCheck, playMove } from "../chess.js";
import { LiveSocket } from "./live.js";
import { uciOf } from "./rules.js";
import { boardSvg, spriteInPage } from "../board.js";
import { WORDLIST_FILE, WORDLIST_SHA256, parseWordList, logCode } from "../logcode.js";

const VISIBLE_MS = 10_000;
const HIDDEN_MS = 120_000;
const LIVE_MS = 60_000;
const $ = (id) => document.getElementById(id);

// The API refuses plain HTTP (426) and Web Crypto needs a secure context, so a plain-HTTP visit
// moves to https, except on a local wrangler dev, which the Relay serves over plain HTTP.
const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
if (location.protocol === "http:" && !LOCAL.includes(location.hostname)) location.replace(`https://${location.host}${location.pathname}${location.hash}`);

const client = new Client({ storage: window.localStorage });
let current = null; // the open Game's id
let selected = -1;
let picked = null; // { uci } chosen on the board, waiting for Send
let promoFor = null; // { from, to } waiting for a promotion piece
let resignArmed = false;
let busy = false;
let sprite = "../pieces.svg";
spriteInPage(sprite, [$("board")], () => { sprite = ""; });
let words = null;
let live = null; // the LiveSocket of the Game on screen

// ---- Words --------------------------------------------------------------------------------------

const REFUSALS = {
  offline: "ChessFax can't be reached. Try again in a moment.",
  cap: "You already have 5 Games. Finish or cancel one first.",
  rate_limited: "Too many tries from here. Wait a minute.",
  invite_not_found: "No Game has this code, or it expired.",
  invite_used: "This code was already used.",
  update: "This page can't play that Game yet.",
  not_allowed: "That isn't possible now.",
  pending: "Wait for your last Move to be sent.",
};
const refusal = (code) => REFUSALS[code] ?? `ChessFax refused it (${code}).`;

const REASONS = {
  checkmate: "Checkmate",
  stalemate: "Stalemate",
  insufficient: "Draw: neither side can checkmate",
  repetition: "Draw by repetition",
  "fifty-move": "Draw by the 50-move rule",
  resignation: "resigned",
  agreement: "Draw agreed",
  time: "Time is up",
};

function resultLine(view) {
  const r = view.log.result;
  const outcome = r.text === "1/2-1/2" ? "Draw" : (r.text === "1-0") === (view.side === "white") ? "You won" : "You lost";
  let why = REASONS[r.reason];
  if (r.reason === "resignation") why = r.side === view.side ? "You resigned" : "They resigned";
  if (r.reason === "time") why = r.side === view.side ? "Your time ran out" : "Their time ran out";
  return outcome === "Draw" && why.startsWith("Draw") ? `${why} · ${r.text}` : `${outcome} · ${why} · ${r.text}`;
}

/** A time left, coarse as the phone's Time Left: "2 days", "5 h 10 min", "3 min". */
export function duration(ms) {
  const h = Math.floor(ms / 3_600_000);
  if (h >= 48) return `${Math.floor(h / 24)} days`;
  if (h >= 1) return `${h} h ${Math.floor((ms % 3_600_000) / 60_000)} min`;
  return `${Math.max(1, Math.floor(ms / 60_000))} min`;
}

function line(view) {
  const g = view.game;
  if (view.halt?.reason === "out-of-sync") return "Out of sync · This Game stopped: this page and your opponent disagree.";
  if (view.halt?.reason === "update") return "This page can't continue this Game yet.";
  if (view.halt?.reason === "gone") return "ChessFax no longer has this Game.";
  if (g.status === "waiting") return g.inviteCode ? "Waiting for your friend to enter the code" : "Waiting for your opponent to accept the rematch";
  if (!view.log) return view.offline ? "ChessFax can't be reached." : "Reading the Game.";
  if (view.log.closed) return resultLine(view);
  if (view.pending.length) return view.offline ? "Saved · sends when online" : "Sending";
  const turn = view.yourMove ? "Your move" : "Their move";
  return live?.live && live.gameId === g.gameId ? `Live · ${turn}` : turn;
}

// ---- Home ---------------------------------------------------------------------------------------

function renderHome() {
  $("home").hidden = false;
  $("gameView").hidden = true;
  $("homeLink").hidden = true;
  const list = $("games");
  list.replaceChildren();
  const games = client.games();
  $("empty").hidden = games.length > 0 || client.data.seats.length > 0;
  for (const seat of client.data.seats) {
    const li = document.createElement("li");
    li.textContent = seat.code ? `Joining with code ${seat.code.toUpperCase()}…` : "Joining the rematch…";
    list.append(li);
  }
  for (const g of games) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = gameHash(g.gameId);
    const view = client.view(g.gameId);
    const side = document.createElement("b");
    side.textContent = g.side === "white" ? "White" : "Black";
    const meta = document.createElement("span");
    meta.className = "soft";
    meta.textContent = ` · ${g.timeControl.days} ${g.timeControl.days === 1 ? "day" : "days"} per move`;
    const status = document.createElement("span");
    status.className = "gstatus";
    status.textContent = line(view);
    a.append(side, meta, status);
    li.append(a);
    list.append(li);
  }
}

$("createForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const form = new FormData(event.target);
  let side = form.get("side");
  if (side === "random") side = globalThis.crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? "white" : "black";
  const days = Number(form.get("days"));
  if (!DAYS.includes(days)) return;
  await act(async () => {
    const made = await client.create(side, days);
    if (made.refused) return note(refusal(made.refused));
    location.hash = gameHash(made.game.gameId);
  });
});

$("redeemForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = $("code").value;
  if (!code.trim() || busy) return;
  await act(async () => {
    const taken = await client.redeem(code);
    if (taken.refused) {
      renderHome();
      return note(refusal(taken.refused));
    }
    $("code").value = "";
    location.hash = gameHash(taken.game.gameId);
  });
});

// ---- One Game -----------------------------------------------------------------------------------

function renderGame() {
  const view = client.view(current);
  if (!view) {
    location.hash = "";
    return;
  }
  $("home").hidden = true;
  $("gameView").hidden = false;
  $("homeLink").hidden = false;
  const g = view.game;
  const log = view.log;
  const flip = g.side === "black";
  const mine = (p) => p && (p === p.toUpperCase()) === (g.side === "white");

  // The board, with a picked Move shown played until it is sent or taken back.
  let pos = log?.pos;
  let last = log?.moves.at(-1) ?? null;
  if (log && picked) {
    const move = legalMoves(log.pos).find((m) => uciOf(m) === picked.uci);
    pos = move ? playMove(log.pos, move).pos : pos;
    last = move;
  }
  const board = pos?.board ?? Array(64).fill("");
  const check = pos && inCheck(pos) ? pos.board.indexOf(pos.white ? "K" : "k") : -1;
  const frame = $("board");
  frame.innerHTML = boardSvg({ board, lastMove: last, selected, check, sprite, label: "Board", flip });
  const grid = document.createElement("div");
  grid.className = "hits";
  const canPick = Boolean(log && view.yourMove && !picked && !view.halt && !promoFor);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const sq = flip ? row * 8 + (7 - col) : (7 - row) * 8 + col;
      const b = document.createElement("button");
      b.type = "button";
      b.disabled = !canPick;
      b.setAttribute("aria-label", "abcdefgh"[sq % 8] + (Math.floor(sq / 8) + 1) + (board[sq] ? ` ${pieceName(board[sq])}` : ""));
      b.addEventListener("click", () => tapSquare(sq, log, mine));
      grid.append(b);
    }
  }
  frame.append(grid);

  $("topLine").textContent = g.side === "white" ? "Black · your opponent" : "White · your opponent";
  $("bottomLine").textContent = g.side === "white" ? "White · you" : "Black · you";
  $("status").textContent = line(view);
  const clock = log && !log.closed && view.timeLeft !== null;
  $("clock").textContent = !clock ? "" : view.timeLeft <= 0 ? "Time is up" : `${log.toMove === g.side ? "You have" : "They have"} ${duration(view.timeLeft)} left to move`;

  $("invite").hidden = !(g.status === "waiting" && g.inviteCode);
  $("inviteCode").textContent = g.inviteCode ?? "";
  $("inviteLink").textContent = g.inviteCode ? `${location.origin}${location.pathname}${inviteHash(g.inviteCode)}` : "";
  $("promo").hidden = !promoFor;

  // The Moves, in pairs.
  const moves = $("moves");
  moves.replaceChildren();
  const list = log?.moves ?? [];
  for (let i = 0; i < list.length; i += 2) {
    const li = document.createElement("li");
    li.textContent = list[i].san + (list[i + 1] ? `  ${list[i + 1].san}` : "");
    moves.append(li);
  }
  if (!list.length && log) moves.append(Object.assign(document.createElement("li"), { textContent: "No Moves yet", className: "soft none" }));

  renderActions(view);
  renderLogCode(view);
}

const NAMES = { K: "king", Q: "queen", R: "rook", B: "bishop", N: "knight", P: "pawn" };
const pieceName = (p) => `${p === p.toUpperCase() ? "white" : "black"} ${NAMES[p.toUpperCase()]}`;

function tapSquare(sq, log, mine) {
  if (mine(log.pos.board[sq])) {
    selected = selected === sq ? -1 : sq;
    return renderGame();
  }
  if (selected < 0) return;
  const options = legalMoves(log.pos).filter((m) => m.from === selected && m.to === sq);
  if (!options.length) {
    selected = -1;
    return renderGame();
  }
  if (options.length > 1) {
    promoFor = { from: selected, to: sq };
    return renderGame();
  }
  picked = { uci: uciOf(options[0]) };
  selected = -1;
  renderGame();
}

for (const b of document.querySelectorAll("[data-promo]")) {
  b.addEventListener("click", () => {
    if (!promoFor) return;
    const log = client.view(current)?.log;
    const move = legalMoves(log.pos).find((m) => m.from === promoFor.from && m.to === promoFor.to && m.promo === b.dataset.promo);
    promoFor = null;
    selected = -1;
    if (move) picked = { uci: uciOf(move) };
    renderGame();
  });
}

function button(text, onClick, { ghost = false, label } = {}) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = ghost ? "act ghost" : "act";
  b.textContent = text;
  if (label) b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  return b;
}

function renderActions(view) {
  const box = $("actions");
  box.replaceChildren();
  const log = view.log;
  if (!log || view.halt || view.game.status === "waiting") return;
  const id = current;
  if (picked) {
    box.append(
      button("Send", () => act(() => client.move(id, picked.uci).then(afterSend)), { label: "Send this Move" }),
      button("Send and offer draw", () => act(() => client.move(id, picked.uci, { offerDraw: true }).then(afterSend))),
      button("Take back", () => {
        picked = null;
        renderGame();
      }, { ghost: true, label: "Take this Move back before it is sent" }),
    );
    return;
  }
  if (!log.closed) {
    if (log.openDraw && log.openDraw !== view.side) {
      const p = document.createElement("p");
      p.className = "ask";
      p.textContent = "Draw?";
      box.append(p, button("Accept draw", () => act(() => client.acceptDraw(id))), button("Decline", () => act(() => client.declineDraw(id)), { ghost: true }));
    } else if (log.openDraw === view.side) {
      box.append(Object.assign(document.createElement("p"), { className: "soft", textContent: "Draw offered" }));
    } else if (!view.yourMove && log.ply > 0 && !view.pending.length) {
      box.append(button("Offer draw", () => act(() => client.offerDraw(id)), { ghost: true }));
    }
    box.append(
      button(resignArmed ? "Tap again to resign" : "Resign", () => {
        if (!resignArmed) {
          resignArmed = true;
          renderGame();
          setTimeout(() => {
            resignArmed = false;
            if (current === id) renderGame();
          }, 4000);
          return;
        }
        resignArmed = false;
        act(() => client.resign(id));
      }, { ghost: true }),
    );
    return;
  }
  // After the end: the rematch.
  const r = log.rematch;
  if (!r) {
    if (!view.pending.length) box.append(button("Rematch", () => act(() => client.offerRematch(id)), { label: "Offer a rematch, Sides swapped" }));
  } else if (r.answer === null && r.offeredBy !== view.side) {
    box.append(
      Object.assign(document.createElement("p"), { className: "ask", textContent: "Rematch?" }),
      button("Accept", () => act(async () => {
        const taken = await client.acceptRematch(id);
        if (taken.game) location.hash = gameHash(taken.game.gameId);
        return taken;
      })),
      button("Decline", () => act(() => client.declineRematch(id)), { ghost: true }),
    );
  } else if (r.answer === null) {
    box.append(Object.assign(document.createElement("p"), { className: "soft", textContent: "Rematch sent" }));
  } else if (r.answer === "accept") {
    const a = document.createElement("a");
    a.href = gameHash(r.gameId);
    a.textContent = "Open the rematch";
    if (client.game(r.gameId)) box.append(a);
    else box.append(Object.assign(document.createElement("p"), { className: "soft", textContent: "Rematch accepted" }));
  } else {
    box.append(Object.assign(document.createElement("p"), { className: "soft", textContent: "Rematch declined" }));
  }
}

function afterSend(view) {
  picked = null;
  return view;
}

async function renderLogCode(view) {
  const box = $("logcode");
  const show = Boolean(view.log?.closed && view.log.ply > 0 && !view.halt);
  if (!show) {
    box.hidden = true;
    return;
  }
  const gameId = current;
  const w = await wordList();
  if (!w || current !== gameId) return;
  $("logcodeText").textContent = logCode(await client.logGame(gameId), w);
  box.hidden = false;
}

/** The EFF short word list 1, only when its bytes are the list's (docs/protocol.md "Log code"). */
async function wordList() {
  if (words) return words;
  try {
    const res = await fetch(`../${WORDLIST_FILE}`);
    const bytes = await res.arrayBuffer();
    const sum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (sum !== WORDLIST_SHA256) return null;
    words = parseWordList(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  return words;
}

$("cancelInvite").addEventListener("click", () =>
  act(async () => {
    const done = await client.cancelInvite(current);
    if (done.cancelled) location.hash = "";
    else if (done.refused === "invite_redeemed") note("Your friend has just joined.");
    return done;
  }),
);

$("forget").addEventListener("click", () => {
  const view = client.view(current);
  const open = view && !view.log?.closed && !view.halt;
  const sure = $("forget").dataset.armed === "1";
  if (!sure) {
    $("forget").dataset.armed = "1";
    $("forget").textContent = open ? "Forget it? You can't come back to this Game. Tap again." : "Tap again to forget this Game";
    return;
  }
  client.forget(current);
  location.hash = "";
});

// ---- Running ------------------------------------------------------------------------------------

function note(text) {
  $("note").textContent = text ?? "";
}

/** Runs one user action, one at a time, then redraws and shows a refusal if there was one. */
async function act(f) {
  if (busy) return;
  busy = true;
  note("");
  const id = current;
  try {
    const out = await client.run(f);
    const notice = id && client.takeNotice(id);
    if (out?.refused) note(refusal(out.refused));
    else if (notice?.why === "refused") note("ChessFax refused your last action: its rules and this page's disagree. Nothing was sent.");
    else if (notice) note("The other side acted first, so your last action was not sent.");
  } finally {
    busy = false;
    render();
  }
}

function render() {
  const at = route(location.hash);
  const id = at.gameId ?? null;
  if (at.invite) {
    // A shared link fills the code in; the player still chooses to join.
    $("code").value = at.invite;
    history.replaceState(null, "", location.pathname);
  }
  if (id !== current) {
    selected = -1;
    picked = null;
    promoFor = null;
    resignArmed = false;
    const forget = $("forget");
    forget.dataset.armed = "";
    forget.textContent = "Forget this Game in this browser";
  }
  current = id && client.game(id) ? id : null;
  if (current) renderGame();
  else renderHome();
  keepLive();
}

/**
 * One live socket, for the started Game on screen while the page is visible. A socket another took
 * (4001) stays down until the player opens the Game again or comes back to the page.
 */
function keepLive() {
  const g = current && client.game(current);
  const wanted = Boolean(g && g.status !== "waiting" && !g.halt && !document.hidden);
  if (live && (!wanted || live.gameId !== current || live.state === "stopped")) {
    live.stop();
    live = null;
  }
  if (wanted && !live) live = new LiveSocket({ client, gameId: current, onChange: () => !busy && render() }).start();
}

let timer = null;
async function tick() {
  clearTimeout(timer);
  if (!busy) {
    try {
      await client.run(async () => {
        await client.syncSeats();
        if (current) await client.refresh(current);
        else await client.sync(client.games().filter((g) => g.status !== "closed" || !client.views.get(g.gameId)).map((g) => g.gameId));
      });
    } finally {
      if (!busy) render();
    }
  }
  timer = setTimeout(tick, document.hidden ? HIDDEN_MS : live?.state === "open" ? LIVE_MS : VISIBLE_MS);
}

window.addEventListener("hashchange", () => {
  note("");
  render();
  tick();
});
document.addEventListener("visibilitychange", () => {
  keepLive();
  if (!document.hidden) tick();
});
// Another tab of this browser changed the saved Games.
window.addEventListener("storage", (event) => {
  if (event.key !== "chessfax-play") return;
  client.reload();
  render();
});

if (!globalThis.crypto?.subtle) {
  note("This browser can't check Moves here (no Web Crypto). Open the page over https.");
} else {
  render();
  tick();
}
