#!/usr/bin/env node
// Checks a Relay that serves protocol 3.0, end to end, the way a v3 client and a v2 client use it.
//
//   node scripts/relay-v3-check.mjs [base-url] [--commit <sha>]          the checks below
//   node scripts/relay-v3-check.mjs [base-url] --ticket-idle 5,10,30,55   how long an unused ticket still opens
//
// The checks: /health; a bare `?` on a /v3/ path is refused; a whole Game played through /v3/ only,
// read through /v3/sync, with a live socket opened by a ticket that receives the Opponent's Move; a
// used ticket refused; a v2 Game created and played through /v2/ while the other Seat plays it
// through /v3/; a rematch of a v2 Game created through /v3/ and joined through /v2/; a /v2/ and a
// /v3/ Ticket paired into one Game; a /v3/ Ticket that switches to a /v2/ Ticket's Time Control
// (POST /v3/match/switch) and one refused with no_ticket_waiting; and the Public Log read through /v3/log, /v3/log/day,
// /v3/log/entry (its proof checked against the day's root) and /v3/find.
//
// It refuses the production Relay (PV58), as scripts/play-games.mjs does.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";
import { Board } from "./board.mjs";
import { accessHeaders, stagingFetch } from "./staging-access.mjs";
import { rootFromProof } from "../public/merkle.js";

const STAGING = "https://staging.chessfax.com";
const PRODUCTION_HOSTS = ["chessfax.com", "chess-relay.yarosz.com"];

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const expectedCommit = flag("--commit");
const ticketIdle = flag("--ticket-idle");
const base = new URL(args[0] ?? STAGING);
const host = base.hostname.replace(/\.$/, "").toLowerCase();
if (host !== new URL(STAGING).hostname && PRODUCTION_HOSTS.some((p) => host === p || host.endsWith(`.${p}`))) {
  console.error(`refusing ${base.hostname}: never play test Games on the production Relay`);
  process.exit(2);
}
const origin = base.origin;
const TC = { kind: "correspondence", days: 1 };
const token = () => randomBytes(32).toString("base64url");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
}

async function api(method, path, { body, secret } = {}) {
  for (;;) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (secret) headers.Authorization = `Bearer ${secret}`;
    const res = await stagingFetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (res.status === 429) {
      await sleep(Number(res.headers.get("Retry-After") ?? 60) * 1000);
      continue;
    }
    return { status: res.status, json };
  }
}

function must(res, status, what) {
  if (res.status !== status) throw new Error(`${what}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

/** A request whose path is sent byte for byte, so a bare `?` reaches the Relay. */
function raw(method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const send = base.protocol === "http:" ? httpRequest : httpsRequest;
    const req = send({ host: base.hostname, port: base.port || (base.protocol === "http:" ? 80 : 443), method, path, headers: { ...headers, ...accessHeaders(base.href) } });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, json: null });
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end();
  });
}

const upgradeHeaders = (ticket) => ({
  Connection: "Upgrade",
  Upgrade: "websocket",
  "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
  "Sec-WebSocket-Protocol": `chessfax.v3, ticket.${ticket}`,
});

async function ticketFor(gameId, secret) {
  return must(await api("POST", "/v3/live/ticket", { secret, body: { v: "3.0", gameId } }), 200, "live ticket");
}

/** A live socket opened the way a browser opens it, collecting what the Relay sends. */
function openLive(ticket) {
  return new Promise((resolve, reject) => {
    // Node's WebSocket (undici) takes headers beside the protocols: staging's Access token.
    const ws = new WebSocket(origin.replace(/^http/, "ws") + "/v3/live", { protocols: ["chessfax.v3", `ticket.${ticket}`], headers: accessHeaders(origin) });
    const messages = [];
    ws.addEventListener("message", (e) => messages.push(JSON.parse(e.data)));
    ws.addEventListener("open", () => resolve({ ws, messages }));
    ws.addEventListener("error", () => reject(new Error("the live socket did not open")));
  });
}

/** Plays [moves] on [game] through [via] ("v3" or "v2") per Seat, with real digests. */
async function playMoves(game, moves, via, { seq = 0, ply = 0, board = new Board(), end } = {}) {
  for (const [i, uci] of moves.entries()) {
    board.apply(uci);
    ply++;
    seq++;
    const side = ply % 2 === 1 ? "white" : "black";
    const last = i === moves.length - 1 && end;
    const entry = { v: game.v, seq, ply, kind: "move", uci, hash: board.digest(), ...(last ? { end: true, result: end } : {}) };
    const res =
      via[side] === "v3"
        ? await api("POST", "/v3/events", { secret: game[side], body: { gameId: game.gameId, ...entry } })
        : await api("POST", `/v2/games/${game.gameId}/events`, { secret: game[side], body: entry });
    must(res, 201, `${side} ${uci} through /${via[side]}/`);
  }
  return { seq, ply, board };
}

async function sync3(gameId, secret, since = 0) {
  const answer = must(await api("POST", "/v3/sync", { body: { v: "3.0", games: [{ gameId, seatSecret: secret, since }] } }), 200, "sync");
  return answer.results[0];
}

async function checks() {
  const health = must(await api("GET", "/health"), 200, "health");
  check(health.protocol === "3.0" && JSON.stringify(health.majors) === "[1,2,3]", `/health: protocol ${health.protocol}, majors ${JSON.stringify(health.majors)}`);
  if (expectedCommit) check(health.commit === expectedCommit, `/health commit ${health.commit}`);

  const bare = await raw("GET", "/v3/log?");
  check(bare.status === 400 && bare.json?.error?.code === "bad_request", `GET /v3/log? (a bare ?) is ${bare.status} ${bare.json?.error?.code}`);

  // A whole Game through /v3/ only.
  const created = must(await api("POST", "/v3/games", { body: { v: "3.0", side: "white", timeControl: TC, invite: "token" } }), 201, "create");
  check(created.v === "2.0", `a Game created through /v3/ without gameV is pinned ${created.v}`);
  const game = { gameId: created.gameId, v: created.v, white: created.seatSecret, black: token() };
  const joined = must(await api("POST", "/v3/games/join", { body: { v: "3.0", gameId: game.gameId, joinToken: created.joinToken, seatSecret: game.black } }), 200, "join");
  check(joined.side === "black" && joined.v === "2.0", "the other Seat joins through /v3/games/join");

  const t = await ticketFor(game.gameId, game.white);
  check(typeof t.ticket === "string" && t.ticket.length === 134 && /[AQgw]$/.test(t.ticket), "a live ticket is 134 characters, canonical");
  const live = await openLive(t.ticket);
  check(live.ws.protocol === "chessfax.v3", `the live socket opened with subprotocol ${live.ws.protocol}`);
  const reused = await raw("GET", "/v3/live", upgradeHeaders(t.ticket));
  check(reused.status === 401 && reused.json?.error?.code === "bad_live_ticket", `a used ticket is refused: ${reused.status} ${reused.json?.error?.code}`);

  const scholar = ["e2e4", "e7e5", "d1h5", "b8c6", "f1c4", "g8f6", "h5f7"];
  const v3only = { white: "v3", black: "v3" };
  const played = await playMoves(game, scholar.slice(0, 2), v3only);
  await sleep(500);
  check(live.messages.some((m) => m.type === "entry" && m.entry.uci === "e7e5"), "White's socket received Black's Move");
  live.ws.close();
  await playMoves(game, scholar.slice(2), v3only, { ...played, end: "1-0" });
  const read = await sync3(game.gameId, game.black);
  check(read.ok && read.game.status === "closed" && read.game.ended?.reason === "final-move" && read.game.entries.length === 7, `the /v3/ Game is closed by its final Move (${read.game?.ended?.reason})`);

  // A v2 Game: one Seat on /v2/ (as Chess 0.7.0), the other on /v3/.
  const v2created = must(await api("POST", "/v2/games", { body: { v: "2.0", side: "white", timeControl: TC, invite: "code" } }), 201, "v2 create");
  const mixed = { gameId: v2created.gameId, v: "2.0", white: v2created.seatSecret, black: token() };
  must(await api("POST", "/v3/invites/redeem", { body: { v: "3.0", inviteCode: v2created.inviteCode, seatSecret: mixed.black } }), 200, "v3 redeem of a v2 code");
  const mixedVia = { white: "v2", black: "v3" };
  const p = await playMoves(mixed, ["d2d4", "d7d5", "c2c4"], mixedVia);
  must(await api("POST", "/v3/events", { secret: mixed.black, body: { gameId: mixed.gameId, v: "2.0", seq: p.seq + 1, ply: p.ply, kind: "resign", hash: p.board.digest() } }), 201, "v3 resign");
  const v2read = must(await api("GET", `/v2/games/${mixed.gameId}/events?since=0`, { secret: mixed.white }), 200, "v2 read");
  const v3read = await sync3(mixed.gameId, mixed.black);
  check(v2read.status === "closed" && v2read.ended?.reason === "resignation" && v3read.game.status === "closed" && v2read.entries.length === 4, "a v2 Game played by a /v2/ Seat and a /v3/ Seat closes for both");

  // A rematch of that v2 Game, created through /v3/, joined through /v2/ (the 0.7.0 row).
  const rematch = must(await api("POST", "/v3/games", { body: { v: "3.0", gameV: "2.0", side: "black", timeControl: TC, invite: "token" } }), 201, "rematch create");
  must(await api("POST", "/v3/events", { secret: mixed.black, body: { gameId: mixed.gameId, v: "2.0", seq: p.seq + 2, ply: p.ply, kind: "rematchOffer", hash: p.board.digest(), rematch: { gameId: rematch.gameId, joinToken: rematch.joinToken } } }), 201, "rematch offer");
  const accepted = await api("POST", `/v2/games/${rematch.gameId}/join`, { body: { v: "2.0", joinToken: rematch.joinToken, seatSecret: token() } });
  check(accepted.status === 200 && accepted.json.v === "2.0", `a rematch created through /v3/ with gameV 2.0 is joined through /v2/ (${accepted.status})`);

  // Find an opponent across request majors.
  const a = token();
  const b = token();
  const first = must(await api("POST", "/v2/match", { body: { v: "2.0", timeControl: { kind: "correspondence", days: 7 }, seatSecret: a } }), 200, "v2 ticket");
  const second = must(await api("POST", "/v3/match", { body: { v: "3.0", timeControl: { kind: "correspondence", days: 7 }, seatSecret: b } }), 200, "v3 ticket");
  if (first.status === "waiting") {
    check(second.status === "matched" && second.v === "2.0", `a /v2/ and a /v3/ Ticket pair into a Game pinned ${second.v}`);
  } else {
    console.log("SKIP the /v2/ Ticket paired with a waiting Ticket left on staging; run again");
  }

  // Switching Time Control (2.1, carried into v3.0): a /v3/ Ticket at 1 day sees a /v2/ Ticket waiting
  // at 3 days and switches to it; the /v2/ Ticket reads its own Time Control.
  const days = (n) => ({ kind: "correspondence", days: n });
  const older = token();
  const arriving = token();
  const waiting = must(await api("POST", "/v2/match", { body: { v: "2.0", timeControl: days(3), seatSecret: older } }), 200, "v2 ticket at 3 days");
  const opened = must(await api("POST", "/v3/match", { body: { v: "3.0", timeControl: days(1), seatSecret: arriving } }), 200, "v3 ticket at 1 day");
  if (waiting.status === "waiting" && opened.status === "waiting") {
    const listed = (opened.waitingTimeControls ?? []).some((t) => t.days === 3);
    check(listed, `the /v3/match waiting answer lists 3 days: ${JSON.stringify(opened.waitingTimeControls)}`);
    const switched = await api("POST", "/v3/match/switch", { secret: arriving, body: { v: "3.0", timeControl: days(3) } });
    const pin = health.majors.includes(2) ? "2.0" : "3.0";
    check(switched.status === 200 && switched.json.status === "matched" && switched.json.v === pin && switched.json.timeControl?.days === 3, `POST /v3/match/switch pairs at 3 days on the default pin ${pin}: ${switched.status} ${switched.json?.status} v ${switched.json?.v}`);
    const theirs = must(await api("GET", "/v2/match", { secret: older }), 200, "v2 ticket read");
    check(theirs.status === "matched" && theirs.gameId === switched.json.gameId && theirs.timeControl?.days === 3, "the /v2/ Ticket reads the same Game at its own Time Control");
  } else {
    console.log("SKIP the switch: a Ticket left on staging paired first; run again");
  }
  for (const s of [older, arriving]) await api("POST", "/v3/match/cancel", { secret: s, body: { v: "3.0" } });
  const lone = token();
  const alone = must(await api("POST", "/v3/match", { body: { v: "3.0", timeControl: days(1), seatSecret: lone } }), 200, "v3 ticket alone");
  if (alone.status !== "waiting") {
    console.log("SKIP no_ticket_waiting: a 1-day Ticket left on staging paired with this one");
  } else if ((alone.waitingTimeControls ?? []).some((t) => t.days === 7)) {
    console.log("SKIP no_ticket_waiting: another Ticket waits at 7 days on staging");
  } else {
    const refused = await api("POST", "/v3/match/switch", { secret: lone, body: { v: "3.0", timeControl: days(7) } });
    check(refused.status === 409 && refused.json?.error?.code === "no_ticket_waiting", `a switch with nothing older waiting is ${refused.status} ${refused.json?.error?.code}`);
    const still = must(await api("GET", "/v3/match", { secret: lone }), 200, "v3 ticket read");
    check(still.status === "waiting", "the refused Ticket keeps waiting");
  }
  await api("POST", "/v3/match/cancel", { secret: lone, body: { v: "3.0" } });

  // The Public Log through the v3 reads.
  const index = must(await api("GET", "/v3/log"), 200, "/v3/log");
  check(Array.isArray(index.days), `/v3/log lists ${index.days.length} sealed days`);
  const day = [...index.days].reverse().find((d) => d.count > 0);
  if (!day) {
    console.log("SKIP no sealed day holds an entry yet");
    return;
  }
  const served = must(await api("POST", "/v3/log/day", { body: { v: "3.0", day: day.day } }), 200, "/v3/log/day");
  check(served.fingerprint === day.fingerprint && served.entries.length === day.count, `/v3/log/day ${day.day}: ${served.entries.length} entries, Fingerprint matches /v3/log`);
  const h = served.entries.find((e) => !e.redacted)?.h ?? served.entries[0].h;
  const entry = must(await api("POST", "/v3/log/entry", { body: { v: "3.0", day: day.day, h } }), 200, "/v3/log/entry");
  check((await rootFromProof(h, entry.i, entry.count, entry.proof)) === day.root, `/v3/log/entry: the inclusion proof of entry ${entry.i} checks against the day's root`);
  const again = must(await api("POST", "/v3/log/entry", { body: { v: "3.1", day: day.day, h, unknown: 1 } }), 200, "/v3/log/entry again");
  check(JSON.stringify(again) === JSON.stringify(entry), "the same entry read with another minor and an unknown field answers the same");
  if (entry.entry.game) {
    const n = Number(BigInt(`0x${entry.entry.game.slice(0, 10)}`) % BigInt(1296 ** 3));
    const found = must(await api("POST", "/v3/find", { body: { v: "3.0", code: { lo: n, hi: n + 1 } } }), 200, "/v3/find");
    check(found.rows.some((r) => r.entry.h === h), `/v3/find by Log code number ${n} finds the entry (${found.count} match)`);
  }
}

/** For each idle time, a fresh ticket is left unused that long, then opened. */
async function idleTickets(list) {
  const created = must(await api("POST", "/v3/games", { body: { v: "3.0", side: "white", timeControl: TC, invite: "token" } }), 201, "create");
  const black = token();
  must(await api("POST", "/v3/games/join", { body: { v: "3.0", gameId: created.gameId, joinToken: created.joinToken, seatSecret: black } }), 200, "join");
  for (const seconds of list) {
    const { ticket } = await ticketFor(created.gameId, created.seatSecret);
    const madeAt = Date.now();
    await sleep(seconds * 1000);
    const opened = await raw("GET", "/v3/live", upgradeHeaders(ticket));
    console.log(`idle ${seconds} s (measured ${((Date.now() - madeAt) / 1000).toFixed(1)} s): ${opened.status}${opened.json ? " " + opened.json.error.code : ""}`);
  }
}

if (ticketIdle) await idleTickets(ticketIdle.split(",").map(Number));
else await checks();
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
