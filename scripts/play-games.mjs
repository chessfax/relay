#!/usr/bin/env node
// Plays real v2 Games end to end against a Relay, so a staging Public Log holds Games to look at.
//
//   node scripts/play-games.mjs [--web] [base-url] [count]
//   node scripts/play-games.mjs                                  # staging, https://staging.chessfax.com
//   node scripts/play-games.mjs http://127.0.0.1:8787 4          # npm run dev
//   node scripts/play-games.mjs https://staging.chessfax.com 8
//   node scripts/play-games.mjs --web http://127.0.0.1:8787      # the web client plays one Seat
//
// Each Game is a fixed short game: Fool's mate and Scholar's mate (ended by the mating Move, with
// `end` and `result`), a resignation, and a draw by agreement. Games alternate between Share or
// enter a code (create, then redeem the Invite Code) and Find an opponent (two /v2/match Tickets).
//
// `hash` is the real Position digest, from the browser's rules (public/chess.js), which the
// rules conformance vectors (chessfax/protocol) hold to the Tool's rules core. The Relay itself only checks that
// `hash` is 64 hex characters.
//
// With --web, the web client at /play (public/play/client.js, the page's own module, with an
// in-memory store in place of localStorage) plays one Seat of each Game by Invite Code through /v3/,
// and this script plays the other with raw v2 requests, as a phone on Chess 0.7.0 would; the web
// client checks every entry the script sends with its rules. The Games add a rematch offered by the
// web client and accepted by the script, a declined draw offer, a Game the web client resigns, a
// rematch offered by the script and accepted by the web client, an entry of the web client's that
// the referee refuses (422), which it must roll back, and its live socket (Node 22's WebSocket), which
// must open with a ticket and push the script's Move.
//
// It refuses the production Relay, whose Public Log is permanent and holds only real players' Games
// (PV58): chessfax.com, any <name>.chessfax.com but staging's, and chess-relay.yarosz.com.

import { randomBytes } from "node:crypto";
import { Board } from "./board.mjs";
import { accessHeaders, stagingFetch } from "./staging-access.mjs";
import { Client } from "../public/play/client.js";
import { LiveSocket } from "../public/play/live.js";

// Staging, the default target of every test (PV58): the chessfax-staging Worker's custom domain.
const STAGING = "https://staging.chessfax.com";
// ChessFax's addresses: chessfax.com, and chess-relay.yarosz.com, kept for 0.6.x phones (PV40).
const PRODUCTION_HOSTS = ["chessfax.com", "chess-relay.yarosz.com"];

const GAMES = [
  { name: "Fool's mate", moves: ["f2f3", "e7e5", "g2g4", "d8h4"], end: { result: "0-1" } },
  { name: "Scholar's mate", moves: ["e2e4", "e7e5", "d1h5", "b8c6", "f1c4", "g8f6", "h5f7"], end: { result: "1-0" } },
  { name: "Resignation", moves: ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4", "f3d4", "g8f6"], resign: "white" },
  { name: "Draw by agreement", moves: ["d2d4", "d7d5", "c2c4", "e7e6", "b1c3", "g8f6"], draw: true },
];

const args = process.argv.slice(2);
const web = args.includes("--web");
const [baseArg = STAGING, countArg] = args.filter((a) => a !== "--web");
if (!URL.canParse(baseArg)) {
  console.error("usage: node scripts/play-games.mjs [--web] [base-url] [count]   (default base-url: " + STAGING + ")");
  process.exit(2);
}
const base = new URL(baseArg);
const host = base.hostname.replace(/\.$/, "").toLowerCase();
const staging = host === new URL(STAGING).hostname;
if (!staging && PRODUCTION_HOSTS.some((p) => host === p || host.endsWith(`.${p}`))) {
  console.error(`refusing ${base.hostname}: never play test Games on the production Relay`);
  process.exit(2);
}
const count = Number(countArg ?? GAMES.length);
const origin = base.origin;
const TIME_CONTROL = { kind: "correspondence", days: 1 };

const token = () => randomBytes(32).toString("base64url");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, path, { body, secret } = {}) {
  for (;;) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (secret) headers.Authorization = `Bearer ${secret}`;
    const res = await stagingFetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json();
    if (res.status === 429) {
      const wait = Number(res.headers.get("Retry-After") ?? 60);
      console.log(`  ${json.error.code}: waiting ${wait} s`);
      await sleep(wait * 1000);
      continue;
    }
    return { status: res.status, json };
  }
}

function expectStatus(res, statuses, what) {
  if (!statuses.includes(res.status)) throw new Error(`${what}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

// ---- Starting a Game, both ways ----------------------------------------------------------------

async function startByCode() {
  const created = expectStatus(await api("POST", "/v2/games", { body: { v: "2.0", side: "white", timeControl: TIME_CONTROL, invite: "code" } }), [201], "create");
  const black = token();
  const redeemed = expectStatus(
    await api("POST", `/v2/invites/${encodeURIComponent(created.inviteCode)}/redeem`, { body: { v: "2.0", seatSecret: black } }),
    [200],
    "redeem",
  );
  return { gameId: redeemed.gameId, white: created.seatSecret, black, how: `code ${created.inviteCode}` };
}

async function startByMatch() {
  const first = token();
  const second = token();
  const waiting = expectStatus(await api("POST", "/v2/match", { body: { v: "2.0", timeControl: TIME_CONTROL, seatSecret: first } }), [200], "match");
  if (waiting.status !== "waiting") throw new Error("the first Ticket was paired with another phone's; run again later");
  const matched = expectStatus(await api("POST", "/v2/match", { body: { v: "2.0", timeControl: TIME_CONTROL, seatSecret: second } }), [200], "match");
  const other = expectStatus(await api("GET", "/v2/match", { secret: first }), [200], "ticket");
  if (matched.status !== "matched" || other.gameId !== matched.gameId) throw new Error("the two Tickets did not pair with each other");
  const seats = { [matched.side]: second, [other.side]: first };
  return { gameId: matched.gameId, white: seats.white, black: seats.black, how: "Find an opponent" };
}

// ---- Playing one --------------------------------------------------------------------------------

async function play(game, script) {
  const board = new Board();
  let seq = 0;
  let ply = 0;
  const send = async (secret, entry) => {
    seq++;
    const res = await api("POST", `/v2/games/${game.gameId}/events`, { secret, body: { v: "2.0", seq, ply, hash: await board.digest(), ...entry } });
    expectStatus(res, [201], `${entry.kind} ${entry.uci ?? ""}`);
  };
  for (const [i, uci] of script.moves.entries()) {
    board.apply(uci);
    ply++;
    const last = i === script.moves.length - 1;
    const ending = last && script.end ? { end: true, result: script.end.result } : {};
    await send(ply % 2 === 1 ? game.white : game.black, { kind: "move", uci, ...ending });
  }
  if (script.resign) await send(game[script.resign], { kind: "resign" });
  if (script.draw) {
    const mover = ply % 2 === 1 ? "white" : "black";
    await send(game[mover], { kind: "drawOffer" });
    await send(game[mover === "white" ? "black" : "white"], { kind: "drawAccept" });
  }
  for (const side of ["white", "black"]) {
    const read = expectStatus(await api("GET", `/v2/games/${game.gameId}/events?since=0`, { secret: game[side] }), [200], "read");
    if (read.status !== "closed" || !read.ended) throw new Error(`the Game did not close: ${JSON.stringify(read)}`);
    if (side === "white") return read.ended;
  }
}

const health = expectStatus(await api("GET", "/health"), [200], "health");
if (!health.majors?.includes(2) || (web && !health.majors.includes(3))) throw new Error(`${origin} does not serve protocol v2${web ? " and v3" : ""}: ${JSON.stringify(health)}`);
console.log(`${origin}: protocol ${health.protocol}, commit ${health.commit}`);

if (web) {
  await playWeb();
} else {
  for (let i = 0; i < count; i++) {
    const script = GAMES[i % GAMES.length];
    const game = i % 2 === 0 ? await startByCode() : await startByMatch();
    const ended = await play(game, script);
    console.log(`${i + 1}. ${script.name} (${game.how}): ${JSON.stringify(ended)}`);
  }
}
console.log("Each Game enters the Public Log under today's UTC date, served once the day is sealed at 00:05 UTC.");

// ---- The web client plays one Seat ------------------------------------------------------------

/** A localStorage stand-in. */
function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

/** The script's own Seat: reads the Game, replays it, and appends the next entry of [kind]. */
async function scriptAppend(gameId, secret, kind, extra = {}) {
  const read = expectStatus(await api("GET", `/v2/games/${gameId}/events?since=0`, { secret }), [200], "read");
  const board = new Board();
  for (const e of read.entries) if (e.kind === "move") board.apply(e.uci);
  let ply = read.latestPly;
  if (kind === "move") {
    board.apply(extra.uci);
    ply++;
  }
  const body = { v: "2.0", seq: read.latestSeq + 1, ply, kind, hash: extra.hash ?? (await board.digest()), ...extra };
  return api("POST", `/v2/games/${gameId}/events`, { secret, body });
}

function check(condition, what) {
  if (!condition) throw new Error(`web client: ${what}`);
}

async function playWeb() {
  const sent = new Set();
  /** The web client's fetch: through staging's Access, and only to the v3 paths, with no query string. */
  const webFetch = (url, init) => {
    const { pathname, search } = new URL(url);
    check(pathname.startsWith("/v3/") && search === "" && !url.includes("?"), `sent ${init.method} ${url}`);
    sent.add(`${init.method} ${pathname}`);
    return stagingFetch(url, init);
  };
  const client = new Client({ base: origin, fetch: webFetch, storage: memoryStorage() });
  const days = TIME_CONTROL.days;

  /** The web client creates a Game as [side]; the script redeems the code. */
  async function webCreates(side) {
    let made = await client.create(side, days);
    while (made.refused === "rate_limited") {
      console.log("  rate_limited: waiting 60 s");
      await sleep(60000);
      made = await client.create(side, days);
    }
    check(made.game, `create: ${JSON.stringify(made)}`);
    const secret = token();
    expectStatus(await api("POST", `/v2/invites/${encodeURIComponent(made.game.inviteCode)}/redeem`, { body: { v: "2.0", seatSecret: secret } }), [200], "redeem");
    const view = await client.refresh(made.game.gameId);
    check(view.status === "active", `the Game did not start: ${view.status}`);
    return { gameId: made.game.gameId, secret, how: `the web client shared code ${made.game.inviteCode}` };
  }

  /** The script creates a Game as [side]; the web client enters the code. */
  async function scriptCreates(side) {
    const created = expectStatus(await api("POST", "/v2/games", { body: { v: "2.0", side, timeControl: TIME_CONTROL, invite: "code" } }), [201], "create");
    const taken = await client.redeem(created.inviteCode.toLowerCase().replace("-", " "));
    check(taken.game, `redeem: ${JSON.stringify(taken)}`);
    await client.refresh(created.gameId);
    return { gameId: created.gameId, secret: created.seatSecret, how: `the web client entered code ${created.inviteCode}` };
  }

  /** Plays [moves] alternately: the web client's on its side, the script's on the other. */
  async function moves(game, webSide, list, { last = {} } = {}) {
    for (const [i, uci] of list.entries()) {
      const side = i % 2 === 0 ? "white" : "black";
      const final = i === list.length - 1;
      if (side === webSide) {
        await client.refresh(game.gameId);
        const view = await client.move(game.gameId, uci, final && last.webOffersDraw ? { offerDraw: true } : {});
        check(!view.refused && !view.halt && view.pending.length === 0, `${uci}: ${JSON.stringify(view.refused ?? view.halt ?? view.pending)}`);
      } else {
        const extra = final && last.end ? { end: true, result: last.end } : {};
        expectStatus(await scriptAppend(game.gameId, game.secret, "move", { uci, ...extra }), [201], `move ${uci}`);
      }
    }
    return client.refresh(game.gameId);
  }

  const results = [];
  const report = (name, game, view) => {
    console.log(`${results.length + 1}. ${name} (${game.how}): ${view.log?.result ? `${view.log.result.text} by ${view.log.result.reason}` : view.status}${view.halt ? `, halted: ${view.halt.reason}` : ""}`);
    results.push(name);
  };

  // 1. Scholar's mate, the web client White: its own last Move carries end and result. It then offers
  // a rematch, which keeps the Game's pin, and the script accepts it.
  {
    const game = await webCreates("white");
    let view = await moves(game, "white", GAMES[1].moves);
    check(view.ended?.reason === "final-move" && view.ended.result === "1-0" && view.log.result.reason === "checkmate", JSON.stringify(view.ended));
    view = await client.offerRematch(game.gameId);
    check(view.rematch?.offeredBy === "white", `the rematch offer: ${JSON.stringify(view.refused ?? view.rematch)}`);
    const next = client.game(view.rematch.gameId);
    check(next?.pin === client.game(game.gameId).pin && next.side === "black", `the rematch's pin and Side: ${JSON.stringify(next)}`);
    const secret = token();
    expectStatus(await api("POST", `/v2/games/${next.gameId}/join`, { body: { v: "2.0", joinToken: view.rematch.joinToken, seatSecret: secret } }), [200], "rematch join");
    expectStatus(await scriptAppend(game.gameId, game.secret, "rematchAccept"), [201], "rematchAccept");
    view = await client.refresh(game.gameId);
    check(view.rematch.answer === "accept", "the rematch was not accepted");
    check((await client.refresh(next.gameId)).status === "active", "the rematch Game did not start");
    report("Scholar's mate, mated by the web client, then its rematch accepted", game, view);
    expectStatus(await scriptAppend(next.gameId, secret, "resign"), [201], "resign");
  }

  // 2. Fool's mate, the web client Black.
  {
    const game = await scriptCreates("white");
    const view = await moves(game, "black", GAMES[0].moves);
    check(view.ended?.reason === "final-move" && view.ended.result === "0-1", JSON.stringify(view.ended));
    report("Fool's mate, mated by the web client", game, view);
  }

  // 3. The script ends a Game with its Move, checked by the web client: Scholar's mate, the script White.
  {
    const game = await scriptCreates("white");
    const view = await moves(game, "black", GAMES[1].moves, { last: { end: "1-0" } });
    check(view.log.result?.text === "1-0" && !view.halt, JSON.stringify(view.halt ?? view.log.result));
    report("Scholar's mate, mated by the script, checked by the web client", game, view);
  }

  // 4. Draw offers: the web client offers with its Move, the script declines; the script offers, the web client accepts.
  {
    const game = await webCreates("white");
    let view = await moves(game, "white", ["d2d4", "d7d5", "c2c4"], { last: { webOffersDraw: true } });
    check(view.openDraw === "white", `the web client's draw offer is not open: ${view.openDraw}`);
    expectStatus(await scriptAppend(game.gameId, game.secret, "drawDecline"), [201], "drawDecline");
    view = await client.refresh(game.gameId);
    check(view.openDraw === null, "the declined offer is still open");
    expectStatus(await scriptAppend(game.gameId, game.secret, "move", { uci: "e7e6" }), [201], "move e7e6");
    await client.refresh(game.gameId);
    await client.move(game.gameId, "b1c3");
    expectStatus(await scriptAppend(game.gameId, game.secret, "move", { uci: "g8f6" }), [201], "move g8f6");
    expectStatus(await scriptAppend(game.gameId, game.secret, "drawOffer"), [201], "drawOffer");
    view = await client.refresh(game.gameId);
    check(view.openDraw === "black", "the script's offer is not open");
    view = await client.acceptDraw(game.gameId);
    check(view.ended?.reason === "agreement" && view.log.result.text === "1/2-1/2", JSON.stringify(view.ended));
    report("Draw offered and declined, then offered and accepted", game, view);
  }

  // 5. The web client resigns; the script offers a rematch and the web client accepts it.
  {
    const game = await scriptCreates("white");
    await moves(game, "black", GAMES[2].moves.slice(0, 4));
    let view = await client.resign(game.gameId);
    check(view.ended?.reason === "resignation" && view.ended.side === "black" && view.log.result.text === "1-0", JSON.stringify(view.ended));
    const next = expectStatus(await api("POST", "/v2/games", { body: { v: "2.0", side: "black", timeControl: TIME_CONTROL, invite: "token" } }), [201], "rematch create");
    expectStatus(await scriptAppend(game.gameId, game.secret, "rematchOffer", { rematch: { gameId: next.gameId, joinToken: next.joinToken } }), [201], "rematchOffer");
    view = await client.refresh(game.gameId);
    check(view.rematch?.offeredBy === "white", "the rematch offer was not seen");
    const accepted = await client.acceptRematch(game.gameId);
    check(accepted.game?.gameId === next.gameId && accepted.game.side === "white", JSON.stringify(accepted));
    view = await client.refresh(game.gameId);
    check(view.rematch.answer === "accept", "the rematch was not answered");
    const fresh = await client.refresh(next.gameId);
    check(fresh.status === "active" && fresh.yourMove, "the rematch Game did not start with the web client to move");
    report("Resigned by the web client, then a rematch accepted", game, view);
    // The rematch: the script resigns at once (no Move: it never enters the Public Log).
    expectStatus(await scriptAppend(next.gameId, next.seatSecret, "resign"), [201], "resign");
  }

  // 6. An entry of the web client's that the referee refuses (its digest made wrong here, as a rules
  // core that disagreed would make it): rolled back at once, never resent, and the Game goes on.
  {
    const game = await webCreates("white");
    await client.refresh(game.gameId);
    const queued = await client.queue(game.gameId, "move", { uci: "e2e4" });
    check(queued.queued, JSON.stringify(queued));
    client.game(game.gameId).pending[0].body.hash = "0".repeat(64);
    let view = await client.flush(game.gameId);
    const notice = client.takeNotice(game.gameId);
    check(notice?.why === "refused" && view.pending.length === 0 && view.yourMove && !view.halt, JSON.stringify({ notice, pending: view.pending, halt: view.halt }));
    view = await moves(game, "white", ["e2e4", "e7e5"]);
    check(view.log.ply === 2 && !view.halt, `the Game did not go on: ${JSON.stringify(view.halt)}`);
    report("An entry the referee refuses is rolled back, and the Game goes on", game, view);
    expectStatus(await scriptAppend(game.gameId, game.secret, "resign"), [201], "resign");
  }
  // 7. The live socket: a ticket opens it, the script's Move is pushed on it, and the web client reads it.
  {
    const game = await webCreates("white");
    await moves(game, "white", ["e2e4"]);
    const messages = [];
    class TracedSocket extends WebSocket {
      constructor(url, protocols) {
        const headers = accessHeaders(url.replace(/^ws/, "http"));
        super(url, Object.keys(headers).length ? { protocols, headers } : protocols);
        sent.add("GET /v3/live");
        this.addEventListener("message", (event) => messages.push(JSON.parse(event.data)));
      }
    }
    const live = new LiveSocket({ client, gameId: game.gameId, WebSocket: TracedSocket }).start();
    const until = async (what, done) => {
      for (let i = 0; i < 100 && !done(); i++) await sleep(100);
      check(done(), what);
    };
    await until(`the live socket did not open: ${live.state}`, () => live.state === "open");
    expectStatus(await scriptAppend(game.gameId, game.secret, "move", { uci: "e7e5" }), [201], "move e7e5");
    await until("no entry was pushed", () => messages.some((m) => m.type === "entry" && m.entry.uci === "e7e5"));
    await until("the pushed Move was not read", () => client.view(game.gameId).log?.ply === 2);
    const view = client.view(game.gameId);
    live.stop();
    console.log(`  live socket: opened with a ticket; messages ${[...new Set(messages.map((m) => m.type))].join(", ")}; the pushed e7e5 read, ply ${view.log.ply}`);
    report("The live socket opens and pushes the other side's Move", game, view);
    expectStatus(await scriptAppend(game.gameId, game.secret, "resign"), [201], "resign");
  }
  console.log(`web client: ${results.length} Games passed, sending only ${[...sent].sort().join(", ")}`);
}
