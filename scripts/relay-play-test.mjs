#!/usr/bin/env node
// Tests the web client at /play (public/play, decision log PV60), in Node but for one check:
//
//   node scripts/relay-play-test.mjs
//
// - the web client's rules (public/play/rules.js, on ../chess.js) on protocol/'s Games and Log code
//   vectors (chessfax/protocol checks chess.js itself);
// - GameLog's verdicts on logs built here, the refusals that stop a Game as Out of sync, and its
//   agreement with the referee's vectors (referee-v3.1.json);
// - the Client against a fake Relay that speaks v3: every request is one of requests-v3.json's with
//   no query string and the right `v`, and what a real Relay rarely does on cue: no answer, a
//   seq_conflict, time_up, a close by time and the timeResult it needs, a referee's 422, the cap;
// - the live socket's ticket, subprotocols and close rules, with a fake WebSocket;
// - the page's own URLs against requests-v3.json's `page`;
// - that the page stays hidden: noindex in the page and in _headers, no link from the Log page, no
//   robots.txt, nothing loaded from another host;
// - that the Worker never imports the page's code (ADR 0002): its rules come from protocol/;
// - in headless Chrome, when there is one: the board draws its pieces from the sprite in the page.
//
// A whole Game against a real local Relay: scripts/play-games.mjs --web <url>.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromeBin, drive } from "./chrome-drive.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = join(ROOT, "public");
const PROTOCOL = join(ROOT, "protocol");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

const { positionKey, startPosition } = await import(join(PUBLIC, "chess.js"));
const { digest, endAfter, endResult, playUci } = await import(join(PUBLIC, "play", "rules.js"));
const { readFen } = await import(join(PROTOCOL, "rules", "check-games.mjs"));
const { GameLog } = await import(join(PUBLIC, "play", "game-log.js"));
const { LiveSocket } = await import(join(PUBLIC, "play", "live.js"));
const { Client, MAX_GAMES, freshSecret, sha256hex, gameHash, inviteHash, route } = await import(join(PUBLIC, "play", "client.js"));
const { parseWordList, logCode } = await import(join(PUBLIC, "logcode.js"));

const results = [];
async function check(name, f) {
  await f();
  results.push(name);
  console.log(`ok - ${name}`);
}

// ---- Vectors -------------------------------------------------------------------------------------

await check("games.json: each Move's SAN, each Position's digest and the automatic end, through rules.js", async () => {
  const { cases } = await json(join(PROTOCOL, "vectors", "games.json"));
  const AUTOMATIC = { checkmate: "checkmate", stalemate: "stalemate", insufficientMaterial: "insufficient", repetition: "repetition", fiftyMoveRule: "fifty-move" };
  let plies = 0;
  let ended = 0;
  for (const c of cases) {
    let pos = c.start ? readFen(c.start) : startPosition();
    const keys = [positionKey(pos)];
    let end = null;
    for (const [i, uci] of c.moves.entries()) {
      const step = playUci(pos, uci);
      assert.ok(step, `${c.name}: ${uci} is legal`);
      assert.equal(step.san, c.san[i], `${c.name}: the SAN of ${uci}`);
      assert.equal(await digest(step.pos), c.digests[i], `${c.name}: the digest after ${uci}`);
      pos = step.pos;
      keys.push(positionKey(pos));
      end = endAfter(pos, keys);
      plies++;
    }
    // A Game the rules end has that end as its Result; one that goes on may end by resignation, agreement or time.
    if (c.result === null) assert.equal(end, null, `${c.name}: goes on`);
    if (end !== null) {
      assert.equal(AUTOMATIC[c.result?.reason], end, `${c.name}: how it ends`);
      assert.equal(endResult(end, pos), c.result.result, `${c.name}: the Result`);
      ended++;
    }
  }
  assert.ok(plies > 1000 && ended > 10, `${plies} plies, ${ended} ended by the rules`);
});

await check("log-code.json: the Log code of a Game, from its gameId", async () => {
  const { cases } = await json(join(PROTOCOL, "vectors", "log-code.json"));
  const words = parseWordList(await readFile(join(PUBLIC, "eff_short_wordlist_1.txt"), "utf8"));
  let n = 0;
  for (const c of cases.filter((c) => c.gameId)) {
    assert.equal(await sha256hex(c.gameId), c.game);
    assert.equal(logCode(c.game, words), c.code);
    n++;
  }
  assert.ok(n >= 2);
});

// ---- GameLog ---------------------------------------------------------------------------------------

const GAME_ID = "a".repeat(64);
const PIN = "3.0";
let serverTime = 1_790_000_000_000;

/** An entry as the Relay serves it, from an append body drafted by [log] for [side]. */
async function entryOf(log, side, kind, extra) {
  const body = await log.draft(side, kind, extra);
  assert.ok(body, `${side} ${kind} ${extra?.uci ?? ""} is allowed`);
  return { ...body, gameId: GAME_ID, side, serverTime: (serverTime += 1000) };
}

async function play(log, list) {
  for (const [side, kind, extra] of list) {
    const verdict = await log.check(await entryOf(log, side, kind, extra));
    assert.ok(verdict.log, verdict.why);
    log = verdict.log;
  }
  return log;
}

await check("GameLog: a Game played to checkmate, its last Move carrying end and result", async () => {
  const moves = ["f2f3", "e7e5", "g2g4", "d8h4"];
  let log = GameLog.start(GAME_ID, PIN);
  log = await play(log, moves.map((uci, i) => [i % 2 ? "black" : "white", "move", { uci }]));
  assert.equal(log.result.text, "0-1");
  assert.equal(log.result.reason, "checkmate");
  assert.equal(log.entries.at(-1).end, true);
  assert.equal(log.entries.at(-1).result, "0-1");
  assert.deepEqual(log.moves.map((m) => m.san), ["f3", "e5", "g4", "Qh4#"]);
});

await check("GameLog: draw offers, answers, resignation and the rematch kinds follow the protocol", async () => {
  let log = await play(GameLog.start(GAME_ID, PIN), [["white", "move", { uci: "e2e4" }], ["white", "drawOffer"]]);
  assert.equal(log.openDraw, "white");
  assert.equal(await log.draft("white", "drawOffer"), null, "a second offer while one is open");
  assert.equal(await log.draft("white", "drawAccept"), null, "the offering side can't accept");
  log = await play(log, [["black", "drawDecline"], ["black", "move", { uci: "e7e5" }]]);
  assert.equal(log.openDraw, null);
  assert.equal(await log.draft("white", "drawOffer"), null, "only the side that has just moved offers");
  log = await play(log, [["black", "drawOffer"], ["white", "move", { uci: "g1f3" }]]);
  assert.equal(log.openDraw, null, "a Move refuses the open offer");
  log = await play(log, [["black", "resign"]]);
  assert.deepEqual(log.result, { text: "1-0", reason: "resignation", side: "black" });
  assert.equal(await log.draft("white", "move", { uci: "d2d4" }), null, "no Move after the end");
  const ref = { gameId: "b".repeat(64), joinToken: "t".repeat(43) };
  log = await play(log, [["black", "rematchOffer", { rematch: ref }], ["white", "rematchAccept"]]);
  assert.equal(log.rematch.answer, "accept");
  assert.equal(await log.draft("black", "rematchDecline"), null, "one answer");
});

await check("GameLog: a contactOffer from a phone changes nothing; any refusal names the entry", async () => {
  let log = await play(GameLog.start(GAME_ID, PIN), [["white", "move", { uci: "d2d4" }], ["black", "contactOffer"]]);
  assert.equal(log.ply, 1);
  assert.equal(log.latestSeq, 2);
  const good = await entryOf(log, "black", "move", { uci: "d7d5" });
  const refusals = [
    [{ ...good, hash: "0".repeat(64) }, /hash doesn't match/],
    [{ ...good, side: "white" }, /moved on black's turn/],
    [{ ...good, uci: "d7d4" }, /not a legal Move/],
    [{ ...good, ply: 3 }, /ply 3, expected 2/],
    [{ ...good, seq: 4 }, /expected entry 3/],
    [{ ...good, end: true, result: "0-1" }, /marked end, but the Game goes on/],
    [{ ...good, result: "0-1" }, /result 0-1, this page derives none/],
    [{ ...good, kind: "claim", uci: undefined }, /no claim/],
    [{ ...good, v: "1.0" }, /protocol 1.0 in a Game pinned 3.0/],
    [{ ...good, v: "2.0" }, /protocol 2.0 in a Game pinned 3.0/],
    [{ ...good, gameId: "c".repeat(64) }, /another Game/],
  ];
  for (const [entry, why] of refusals) {
    const verdict = await log.check(entry);
    assert.equal(verdict.log, undefined, `${why} was accepted`);
    assert.match(verdict.why, why);
  }
  assert.deepEqual(await log.check({ ...good, kind: "takeback", uci: undefined }), { unknownKind: "takeback" });
});

await check("GameLog: a mating Move not marked end, or with the wrong result, is refused", async () => {
  const log = await play(GameLog.start(GAME_ID, PIN), ["f2f3", "e7e5", "g2g4"].map((uci, i) => [i % 2 ? "black" : "white", "move", { uci }]));
  const mate = await entryOf(log, "black", "move", { uci: "d8h4" });
  assert.match((await log.check({ ...mate, end: undefined, result: undefined })).why, /ends the Game \(0-1\) but isn't marked end/);
  assert.match((await log.check({ ...mate, result: "1/2-1/2" })).why, /result 1\/2-1\/2, this page derives 0-1/);
});

await check("GameLog: a contactOffer with a Contact key, or one the Relay has forgotten, changes nothing (v3.2)", async () => {
  const log = await play(GameLog.start(GAME_ID, PIN), [["white", "move", { uci: "e2e4" }]]);
  const offer = await entryOf(log, "black", "contactOffer");
  const key = "B" + "A".repeat(86);
  for (const fields of [{ contactKey: key }, { contactForgotten: true }, { contact: "c".repeat(43) }]) {
    const verdict = await log.check({ ...offer, ...fields });
    assert.ok(verdict.log, `${JSON.stringify(fields)}: ${verdict.why}`);
    assert.equal(verdict.log.ply, 1);
    assert.equal(verdict.log.toMove, "black");
  }
});

await check("GameLog agrees with the referee on every case of referee-v3.1.json for pins 2.0 and 3.0", async () => {
  const { cases } = await json(join(PROTOCOL, "vectors", "referee-v3.1.json"));
  let n = 0;
  for (const c of cases.filter((c) => c.pin !== "1.0")) {
    const served = (e, i) => ({ ...e, v: c.pin, gameId: GAME_ID, serverTime: i + 1 });
    let built = await GameLog.start(GAME_ID, c.pin).extend(c.entries.map(served));
    assert.ok(!built.why, `${c.name}: the stored entries are refused: ${built.why}`);
    if (c.closedByTime) built = built.log.closeOnTime(built.log.toMove, null);
    const verdict = await built.log.check(served(c.append, c.entries.length));
    if (c.expect.status === 201) assert.ok(verdict.log, `${c.name}: refused here: ${verdict.why}`);
    else assert.ok(verdict.why, `${c.name}: the referee refuses it (${c.expect.error.code}), this page accepted it`);
    n++;
  }
  assert.ok(n >= 35, `${n} cases`);
});

await check("GameLog: lost on time, with the lone-king draw, and the timeResult compared", async () => {
  let log = await play(GameLog.start(GAME_ID, PIN), [["white", "move", { uci: "e2e4" }]]);
  const timed = log.closeOnTime("black", null);
  assert.deepEqual(timed.log.result, { text: "1-0", reason: "time", side: "black" });
  assert.match(log.timeUp("white").why, /white ran out, but black is to move/);
  const body = await timed.log.draft("white", "timeResult");
  assert.equal(body.result, "1-0");
  assert.equal(body.ply, 1);
  const stored = await timed.log.check({ ...body, gameId: GAME_ID, side: "black", serverTime: 1 });
  assert.ok(stored.log, stored.why);
  assert.equal(stored.log.storedTimeResult, "1-0");
  assert.match((await timed.log.check({ ...body, result: "1/2-1/2", gameId: GAME_ID, side: "black", serverTime: 1 })).why, /this page derives 1-0/);
  // extend() places the time loss before the first rematch or timeResult entry.
  const replayed = await GameLog.start(GAME_ID, PIN).extend([log.entries[0], { ...body, gameId: GAME_ID, side: "black", seq: 2, serverTime: 2 }], "black");
  assert.ok(replayed.log && !replayed.why, replayed.why);
  assert.equal(replayed.log.storedTimeResult, "1-0");
});

// ---- The Client against a fake Relay ---------------------------------------------------------------

const REQUESTS = (await json(join(PROTOCOL, "vectors", "requests-v3.json"))).requests;
/** Every request any Client sent to a fake Relay. */
const SENT = [];

/**
 * Just enough of the Relay (protocol.md "Request shapes (v3)") for one or more Games by Invite Code:
 * create, redeem, join, cancel, sync, append with seq and ply checks. Every request is recorded in
 * `requests` and must be one of requests-v3.json's, with no query string and the right `v`. `down` makes
 * every request fail as a network error; `closeByTime(gameId, side)` closes a Game as the Relay's alarm
 * would; `refuse` answers the next append with a referee's 422 of that code.
 */
function fakeRelay() {
  const games = new Map();
  const codes = new Map();
  let n = 0;
  const hashOf = (s) => createHash("sha256").update(s).digest("hex");
  const relay = {
    down: false,
    refuse: null,
    ticketsDown: false,
    tickets: 0,
    games,
    requests: [],
    now: 1_790_000_000_000,
    closeByTime(gameId, side) {
      const g = games.get(gameId);
      g.status = "closed";
      g.ended = { reason: "time", side };
    },
    async fetch(url, { method, headers, body }) {
      assert.ok(!url.includes("?"), `a query string: ${url}`);
      const path = new URL(url).pathname;
      const req = body ? JSON.parse(body) : null;
      relay.requests.push({ method, path, body: req });
      SENT.push(`${method} ${path}`);
      assert.ok(REQUESTS.some((r) => r.method === method && r.path === path), `${method} ${path} is not a v3 request`);
      if (relay.down) throw new TypeError("fetch failed");
      relay.now += 1000;
      const secret = headers.Authorization?.slice(7);
      const answer = (status, value) => ({ status, json: async () => value });
      const error = (status, code, extra = {}) => answer(status, { error: { code, message: code, ...extra } });
      const seatOf = (g, s) => [g.creator, g.joiner].find((seat) => seat && seat.hash === hashOf(s ?? ""));
      if (path !== "/v3/events") assert.equal(req.v, "3.0", `${path} carries v 3.0`);
      if (path === "/v3/games") {
        const gameId = hashOf(`game ${++n}`);
        const seatSecret = freshSecret();
        const pin = req.gameV ?? "2.0";
        const g = { gameId, pin, status: "waiting", creator: { side: req.side, hash: hashOf(seatSecret) }, joiner: null, timeControl: req.timeControl, entries: [], ended: null, startedAt: null, openDrawBy: null };
        games.set(gameId, g);
        const made = { v: pin, gameId, side: req.side, timeControl: req.timeControl, seatSecret, inviteExpiresAt: relay.now + 172_800_000, serverTime: relay.now };
        if (req.invite === "token") {
          g.joinToken = freshSecret();
          return answer(201, { ...made, joinToken: g.joinToken });
        }
        const code = `CODE-${String(n).padStart(4, "0")}`;
        codes.set(code, gameId);
        return answer(201, { ...made, inviteCode: code });
      }
      if (path === "/v3/invites/redeem" || path === "/v3/games/join") {
        const g = games.get(path === "/v3/games/join" ? req.gameId : codes.get(req.inviteCode.toUpperCase().replace(/[\s-]/g, "").replace(/^(.{4})/, "$1-")));
        if (!g || (path === "/v3/games/join" && g.joinToken !== req.joinToken)) return error(404, "invite_not_found");
        if (g.joiner && g.joiner.hash !== hashOf(req.seatSecret)) return error(409, "invite_used");
        if (!g.joiner) {
          g.joiner = { side: g.creator.side === "white" ? "black" : "white", hash: hashOf(req.seatSecret) };
          g.status = "active";
          g.startedAt = relay.now;
        }
        return answer(200, { v: g.pin, gameId: g.gameId, side: g.joiner.side, timeControl: g.timeControl, startedAt: g.startedAt, serverTime: relay.now });
      }
      if (path === "/v3/sync") {
        assert.ok(req.games.length >= 1 && req.games.length <= 5, "a sync reads 1 to 5 Games");
        const results = req.games.map(({ gameId, seatSecret, since }) => {
          const g = games.get(gameId);
          if (!g) return { gameId, ok: false, error: { code: "game_not_found" } };
          const seat = seatOf(g, seatSecret);
          if (!seat) return { gameId, ok: false, error: { code: "bad_seat_secret" } };
          const latestPly = g.entries.at(-1)?.ply ?? 0;
          return {
            gameId, ok: true,
            game: {
              v: g.pin, gameId, status: g.status, side: seat.side, timeControl: g.timeControl, createdAt: 0,
              startedAt: g.startedAt, inviteExpiresAt: null, latestSeq: g.entries.length, latestPly, openDrawBy: g.openDrawBy,
              deadline: g.status === "active" ? relay.now + 86_400_000 : null, ended: g.ended, rematch: null, serverTime: relay.now,
              entries: g.entries.filter((e) => e.seq > since),
            },
          };
        });
        return answer(200, { results });
      }
      const g = games.get(req.gameId);
      if (!g) return error(404, "game_not_found");
      const seat = seatOf(g, secret);
      if (!seat) return error(401, "bad_seat_secret");
      if (path === "/v3/live/ticket") {
        if (relay.ticketsDown) return error(503, "unavailable");
        if (g.status === "waiting") return error(409, "game_not_started");
        relay.tickets++;
        return answer(200, { ticket: `t${relay.tickets}`, expiresAt: relay.now + 60_000 });
      }
      if (path === "/v3/invites/cancel") {
        if (g.joiner) return error(409, "invite_redeemed");
        games.delete(g.gameId);
        return answer(200, { cancelled: true, gameId: g.gameId });
      }
      assert.equal(path, "/v3/events");
      assert.equal(req.v, g.pin, "an append carries the Game's pin");
      const { gameId: _id, ...append } = req;
      // An append: idempotent re-append, time_up, seq_conflict, the referee, then store.
      const existing = g.entries[req.seq - 1];
      if (existing && existing.side === seat.side && existing.kind === req.kind && existing.hash === req.hash) return answer(200, { entry: existing });
      if (g.ended?.reason === "time" && req.kind !== "timeResult") return error(409, "time_up", { deadline: 1, side: g.ended.side });
      if (g.ended?.reason === "time" && g.entries.some((e) => e.kind === "timeResult")) return error(409, "game_closed");
      if (req.seq !== g.entries.length + 1) return error(409, "seq_conflict", { latestSeq: g.entries.length });
      if (relay.refuse) {
        const code = relay.refuse;
        relay.refuse = null;
        return error(422, code);
      }
      const entry = { ...append, gameId: g.gameId, side: seat.side, serverTime: relay.now };
      g.entries.push(entry);
      if (req.kind === "drawOffer") g.openDrawBy = seat.side;
      if (req.kind === "move" || req.kind === "drawDecline") g.openDrawBy = null;
      if (req.kind === "resign" || req.kind === "drawAccept" || req.end) g.status = "closed";
      if (req.kind === "resign") g.ended = { reason: "resignation", side: seat.side };
      if (req.kind === "drawAccept") g.ended = { reason: "agreement" };
      if (req.end) g.ended = { reason: "final-move", result: req.result };
      if (req.kind === "timeResult") g.ended = { ...g.ended, result: req.result };
      return answer(201, { entry });
    },
  };
  return relay;
}

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), map };
}

/** Two Clients on one fake Relay, a Game started between them: [white] created it, [black] entered the code. */
async function twoPlayers() {
  const relay = fakeRelay();
  const make = () => new Client({ base: "https://chessfax.test", fetch: relay.fetch, storage: memoryStorage(), now: () => relay.now });
  const white = make();
  const black = make();
  const made = await white.create("white", 3);
  assert.ok(made.game, JSON.stringify(made));
  const joined = await black.redeem(made.game.inviteCode.toLowerCase());
  assert.equal(joined.game?.side, "black", JSON.stringify(joined));
  const id = made.game.gameId;
  await white.refresh(id);
  await black.refresh(id);
  return { relay, white, black, id };
}

await check("Client: the joining Seat's secret is saved before the redeem, and the same secret retakes the Seat", async () => {
  const relay = fakeRelay();
  const storage = memoryStorage();
  const creator = new Client({ base: "https://chessfax.test", fetch: relay.fetch, storage: memoryStorage() });
  const made = await creator.create("black", 1);
  const joiner = new Client({ base: "https://chessfax.test", fetch: relay.fetch, storage });
  relay.down = true;
  assert.deepEqual(await joiner.redeem(made.game.inviteCode), { refused: "offline" });
  const saved = JSON.parse(storage.map.get("chessfax-play")).seats;
  assert.equal(saved.length, 1, "the Seat is saved before the request");
  relay.down = false;
  await joiner.syncSeats();
  const g = joiner.games()[0];
  assert.equal(g.secret, saved[0].secret);
  assert.equal(g.side, "white");
  assert.equal(joiner.data.seats.length, 0);
});

await check("Client: a Move with no answer stays saved and sends when the Relay answers", async () => {
  const { relay, white, black, id } = await twoPlayers();
  relay.down = true;
  const offline = await white.move(id, "e2e4");
  assert.equal(offline.offline, true);
  assert.equal(offline.pending.length, 1);
  assert.equal(offline.yourMove, false, "a Move waiting to send is shown played");
  relay.down = false;
  const sent = await white.refresh(id);
  assert.equal(sent.pending.length, 0);
  assert.equal(relay.games.get(id).entries.length, 1);
  const seen = await black.refresh(id);
  assert.equal(seen.yourMove, true);
  assert.equal(seen.log.moves[0].san, "e4");
});

await check("Client: a seq_conflict re-reads, re-drafts the Move on the new log, and sends it", async () => {
  const { relay, white, black, id } = await twoPlayers();
  await white.move(id, "e2e4");
  await black.refresh(id);
  // White's contactOffer (a phone's) arrives before Black's Move, which then has a stale seq.
  const g = relay.games.get(id);
  const hash = await digest(white.views.get(id).log.pos);
  g.entries.push({ v: "2.0", seq: 2, ply: 1, kind: "contactOffer", contact: "c".repeat(43), hash, gameId: id, side: "white", serverTime: relay.now });
  const view = await black.move(id, "e7e5");
  assert.equal(view.pending.length, 0, JSON.stringify(view.pending));
  assert.equal(view.halt, null);
  assert.deepEqual(g.entries.map((e) => [e.seq, e.kind]), [[1, "move"], [2, "contactOffer"], [3, "move"]]);
});

await check("Client: Send and offer draw sends the Move and then the offer; the other side accepts", async () => {
  const { white, black, id } = await twoPlayers();
  const view = await white.move(id, "d2d4", { offerDraw: true });
  assert.equal(view.openDraw, "white");
  assert.equal((await black.refresh(id)).openDraw, "white");
  const done = await black.acceptDraw(id);
  assert.equal(done.ended.reason, "agreement");
  assert.equal(done.log.result.text, "1/2-1/2");
});

await check("Client: a close by time is read, the Result derived, and one timeResult sent and compared", async () => {
  const { relay, white, black, id } = await twoPlayers();
  await white.move(id, "e2e4");
  relay.closeByTime(id, "black");
  const w = await white.refresh(id);
  assert.equal(w.log.result.reason, "time");
  assert.equal(w.log.result.text, "1-0");
  assert.equal(w.pending.length, 0);
  const stored = relay.games.get(id).entries.filter((e) => e.kind === "timeResult");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].result, "1-0");
  // The other side reads the stored Result and agrees; it sends none of its own.
  const b = await black.refresh(id);
  assert.equal(b.halt, null);
  assert.equal(b.log.storedTimeResult, "1-0");
  assert.equal(relay.games.get(id).entries.filter((e) => e.kind === "timeResult").length, 1);
});

await check("Client: time_up on a pending Move drops it and shows the Game lost on time", async () => {
  const { relay, white, black, id } = await twoPlayers();
  await white.move(id, "e2e4");
  await black.refresh(id);
  relay.closeByTime(id, "black");
  const view = await black.move(id, "e7e5");
  assert.equal(view.log.result.reason, "time");
  assert.equal(view.log.result.side, "black");
  assert.equal(view.game.pending.length, 0);
  assert.equal(relay.games.get(id).entries.filter((e) => e.kind === "move").length, 1);
});

await check("Client: an entry the rules refuse stops the Game as Out of sync, and nothing more is sent", async () => {
  const { relay, white, black, id } = await twoPlayers();
  await white.move(id, "e2e4");
  relay.games.get(id).entries[0].hash = "f".repeat(64);
  const view = await black.refresh(id);
  assert.equal(view.halt.reason, "out-of-sync");
  assert.match(view.halt.why, /hash/);
  assert.deepEqual(await black.move(id, "e7e5"), { refused: "out-of-sync" });
});

await check("Client: run() sends nothing until the action before it has finished, as the Tool's locked", async () => {
  const { relay, white, id } = await twoPlayers();
  // Hold the next read, as a slow poll would be; a Move asked for meanwhile must wait for it.
  const fetch = relay.fetch;
  const order = [];
  let first = true;
  relay.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    order.push(`${path} sent`);
    const answer = await fetch(url, init);
    if (path === "/v3/sync" && first) {
      first = false;
      await new Promise((r) => setTimeout(r, 30));
      order.push(`${path} answered`);
    }
    return answer;
  };
  white.fetch = relay.fetch;
  const poll = white.run(() => white.refresh(id));
  const moved = white.run(() => white.move(id, "e2e4"));
  await poll;
  const view = await moved;
  assert.deepEqual(order.slice(0, 3), ["/v3/sync sent", "/v3/sync answered", "/v3/events sent"]);
  assert.equal(view.log.ply, 1);
  assert.equal(white.view(id).yourMove, false);
});

await check("Client: at most 5 Games at once, open invites included; cancel frees a slot", async () => {
  const relay = fakeRelay();
  const client = new Client({ base: "https://chessfax.test", fetch: relay.fetch, storage: memoryStorage() });
  for (let i = 0; i < MAX_GAMES; i++) assert.ok((await client.create("white", 3)).game);
  assert.deepEqual(await client.create("white", 3), { refused: "cap" });
  assert.deepEqual(await client.redeem("CODE-0001"), { refused: "cap" });
  const first = client.games().at(-1).gameId;
  assert.deepEqual(await client.cancelInvite(first), { cancelled: true });
  assert.ok((await client.create("black", 7)).game);
});

await check("Client: a referee's 422 rolls the Move back at once, with no resend and no read; the Game goes on", async () => {
  const { relay, white, black, id } = await twoPlayers();
  relay.refuse = "wrong_hash";
  const before = relay.requests.length;
  const view = await white.move(id, "e2e4", { offerDraw: true });
  assert.deepEqual(relay.requests.slice(before).map((r) => r.path), ["/v3/events"], "one append, then nothing");
  assert.equal(view.pending.length, 0, "the Move and the draw offer after it are rolled back");
  assert.equal(view.yourMove, true);
  assert.deepEqual(white.takeNotice(id), { why: "refused", kinds: ["move", "drawOffer"] });
  assert.equal(white.takeNotice(id), null, "told once");
  assert.equal(relay.games.get(id).entries.length, 0);
  const again = await white.move(id, "d2d4");
  assert.equal(again.pending.length, 0);
  assert.equal((await black.refresh(id)).log.moves[0].san, "d4");
});

await check("Client: a refused timeResult is dropped and not drafted again", async () => {
  const { relay, white, id } = await twoPlayers();
  await white.move(id, "e2e4");
  relay.closeByTime(id, "black");
  relay.refuse = "wrong_result";
  const view = await white.refresh(id);
  assert.equal(view.log.result.reason, "time");
  assert.equal(view.pending.length, 0);
  assert.equal(white.takeNotice(id)?.why, "refused");
  const appends = relay.requests.filter((r) => r.path === "/v3/events").length;
  await white.refresh(id);
  await white.refresh(id);
  assert.equal(relay.requests.filter((r) => r.path === "/v3/events").length, appends, "no timeResult sent again");
  assert.equal(relay.games.get(id).entries.filter((e) => e.kind === "timeResult").length, 0);
});

await check("Client: a rematch keeps the Game's pin (gameV) and the other Seat joins it with the join token", async () => {
  const { relay, white, black, id } = await twoPlayers();
  relay.games.get(id).pin = "3.0";
  white.game(id).pin = "3.0";
  black.game(id).pin = "3.0";
  white.views.clear();
  black.views.clear();
  await white.refresh(id);
  assert.equal((await white.resign(id)).log.result.reason, "resignation");
  const offered = await white.offerRematch(id);
  assert.equal(offered.rematch?.offeredBy, "white", JSON.stringify(offered));
  const create = relay.requests.filter((r) => r.path === "/v3/games").at(-1).body;
  assert.equal(create.gameV, "3.0");
  assert.equal(create.invite, "token");
  await black.refresh(id);
  const taken = await black.acceptRematch(id);
  assert.equal(taken.game?.side, "white", JSON.stringify(taken));
  assert.equal(taken.game.pin, "3.0");
  assert.equal(relay.requests.filter((r) => r.path === "/v3/games/join").length, 1);
  assert.equal((await black.refresh(id)).rematch.answer, "accept");
  const next = await black.refresh(taken.game.gameId);
  assert.equal(next.yourMove, true);
  assert.equal((await black.move(taken.game.gameId, "e2e4")).log.ply, 1);
});

// ---- The live socket ----------------------------------------------------------------------------------

/** WebSocket and timers the test drives by hand: a socket opens, gets a message or closes when told. */
function fakeLive() {
  const sockets = [];
  const timeouts = [];
  const intervals = [];
  class FakeSocket {
    constructor(url, protocols) {
      Object.assign(this, { url, protocols, sent: [], closed: null });
      sockets.push(this);
    }
    send(text) {
      this.sent.push(text);
    }
    close(code) {
      this.closed = code;
    }
  }
  const timers = {
    setTimeout: (f, ms) => timeouts.push({ f, ms }),
    clearTimeout: () => {},
    setInterval: (f, ms) => intervals.push({ f, ms }),
    clearInterval: () => {},
  };
  return { FakeSocket, timers, sockets, timeouts, intervals };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function liveGame() {
  const players = await twoPlayers();
  const fake = fakeLive();
  let changes = 0;
  const live = new LiveSocket({ client: players.white, gameId: players.id, WebSocket: fake.FakeSocket, timers: fake.timers, onChange: () => changes++ });
  live.start();
  await settle();
  const paths = () => players.relay.requests.map((r) => r.path);
  return { ...players, ...fake, live, paths, changes: () => changes };
}

await check("live: a ticket, then the socket offering chessfax.v3 and the ticket; a read on open and after each pushed entry", async () => {
  const { relay, white, black, id, live, sockets, intervals, paths, changes } = await liveGame();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "wss://chessfax.test/v3/live");
  assert.deepEqual(sockets[0].protocols, ["chessfax.v3", "ticket.t1"]);
  assert.deepEqual(relay.requests.at(-1).body, { v: "3.0", gameId: id });
  const before = paths().length;
  sockets[0].onopen();
  await settle();
  assert.equal(live.state, "open");
  assert.deepEqual(paths().slice(before), ["/v3/sync"], "a read on open");
  assert.equal(intervals[0].ms, 5000);
  intervals[0].f();
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), { type: "ping" });
  await white.move(id, "e2e4");
  await black.refresh(id);
  assert.equal((await black.move(id, "e7e5")).pending.length, 0);
  const pushed = relay.games.get(id).entries.at(-1);
  sockets[0].onmessage({ data: JSON.stringify({ type: "entry", entry: pushed }) });
  await settle();
  assert.equal(white.view(id).log.ply, 2, "the pushed entry is read through /v3/sync");
  const seen = changes();
  sockets[0].onmessage({ data: JSON.stringify({ type: "presence", live: true, opponent: "here", serverTime: 1 }) });
  assert.equal(live.live, true);
  assert.equal(changes(), seen + 1);
  live.stop();
  assert.equal(sockets[0].closed, 1000);
  sockets[0].onclose({ code: 1000 });
  await settle();
  assert.equal(sockets.length, 1, "no reconnect after stop");
});

await check("live: 4001 (the Seat's socket taken) does not reconnect until the player acts", async () => {
  const { live, sockets, timeouts, paths } = await liveGame();
  sockets[0].onopen();
  await settle();
  const before = paths().length;
  sockets[0].onclose({ code: 4001 });
  await settle();
  assert.equal(live.state, "taken");
  assert.deepEqual(paths().slice(before), [], "no read, no ticket");
  assert.equal(sockets.length, 1);
  assert.equal(timeouts.length, 0);
});

await check("live: a failed open gets one new ticket at once, then a read and tries after 5, 10, 20... up to 60 s; an open resets it", async () => {
  const { relay, live, sockets, timeouts, paths } = await liveGame();
  sockets[0].onclose({ code: 1006 });
  await settle();
  assert.equal(sockets.length, 2, "one new ticket at once");
  assert.deepEqual(sockets[1].protocols, ["chessfax.v3", "ticket.t2"]);
  const waits = [];
  relay.ticketsDown = true;
  let before = paths().length;
  sockets[1].onclose({ code: 1006 });
  await settle();
  assert.deepEqual(paths().slice(before), ["/v3/sync"], "a read before waiting");
  assert.equal(live.state, "waiting");
  for (let i = 0; i < 6; i++) {
    const next = timeouts.at(-1);
    waits.push(next.ms);
    next.f();
    await settle();
  }
  assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000]);
  relay.ticketsDown = false;
  timeouts.at(-1).f();
  await settle();
  const socket = sockets.at(-1);
  socket.onopen();
  await settle();
  assert.equal(live.state, "open");
  socket.onclose({ code: 1006 });
  await settle();
  before = timeouts.length;
  sockets.at(-1).onclose({ code: 1006 });
  await settle();
  sockets.at(-1).onclose({ code: 1006 });
  await settle();
  assert.equal(timeouts.at(-1).ms, 5000, "the wait starts again at 5 s");
  assert.equal(timeouts.length, before + 1);
});

await check("live: any other close reads the Game, then asks for a new ticket", async () => {
  const { live, sockets, paths } = await liveGame();
  sockets[0].onopen();
  await settle();
  const before = paths().length;
  sockets[0].onclose({ code: 1011 });
  await settle();
  assert.deepEqual(paths().slice(before), ["/v3/sync", "/v3/live/ticket"]);
  assert.equal(sockets.length, 2);
  assert.equal(live.state, "connecting");
});

await check("live: a Game the Relay no longer has (4004) is read, stops as gone, and gets no new socket", async () => {
  const { relay, white, id, live, sockets } = await liveGame();
  sockets[0].onopen();
  await settle();
  relay.games.delete(id);
  sockets[0].onclose({ code: 4004 });
  await settle();
  assert.equal(white.game(id).halt.reason, "gone");
  assert.equal(live.state, "stopped");
  assert.equal(sockets.length, 1);
});

await check("Client: every request sent was a /v3/ request of requests-v3.json, each route at least once", () => {
  const kinds = new Set(SENT);
  for (const sent of kinds) assert.match(sent, /^POST \/v3\//, sent);
  for (const r of ["games", "invites/redeem", "games/join", "invites/cancel", "sync", "events", "live/ticket"]) assert.ok(kinds.has(`POST /v3/${r}`), `POST /v3/${r} was tested`);
});

// ---- The page's own URLs ---------------------------------------------------------------------------

await check("URLs: the page's routes are in the fragment, as requests-v3.json's page links", async () => {
  const { page } = await json(join(PROTOCOL, "vectors", "requests-v3.json"));
  const id = "f".repeat(64);
  const links = [`/play/${inviteHash("ABCD-EFGH")}`, `/play/${gameHash(id)}`, "/play/"];
  assert.ok(page.links.includes(links[0]), `${links[0]} is a page link`);
  for (const link of links) {
    const url = new URL(link, "https://chessfax.com");
    assert.ok(page.paths.includes(url.pathname), link);
    assert.equal(url.search, "", link);
    assert.doesNotMatch(url.pathname, /\d{7}|[0-9a-f]{8}/, link);
  }
  assert.deepEqual(route(inviteHash("ABCD-EFGH")), { invite: "ABCD-EFGH" });
  assert.deepEqual(route(gameHash(id)), { gameId: id });
  assert.deepEqual(route("#q=x"), {});
  const play = await readFile(join(PUBLIC, "play", "play.js"), "utf8");
  assert.doesNotMatch(play, /[?&](code|invite|game|g)=/, "play.js writes no query string");
  assert.doesNotMatch(play, /location\.hash = `/, "play.js writes its routes through gameHash and inviteHash");
});

// ---- In a browser ------------------------------------------------------------------------------

/** Serves public/ and hands /v3/ to [relay] (a fakeRelay), as one origin, the way the Relay serves /play. */
function servePlay(relay) {
  const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".json": "application/json" };
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const path = new URL(req.url, "http://x").pathname;
      try {
        if (path.startsWith("/v3/")) {
          let body = "";
          for await (const c of req) body += c;
          const headers = req.headers.authorization ? { Authorization: req.headers.authorization } : {};
          const answer = await relay.fetch(`https://chessfax.test${path}`, { method: req.method, headers, body: body || undefined });
          res.writeHead(answer.status, { "content-type": "application/json" });
          return res.end(JSON.stringify(await answer.json()));
        }
        const file = path.endsWith("/") ? path.slice(1) + "index.html" : path.slice(1);
        if (file.includes("..") || !TYPES[extname(file)]) throw new Error("not a page file");
        const read = await readFile(join(PUBLIC, file));
        res.writeHead(200, { "content-type": TYPES[extname(file)] });
        res.end(read);
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"error":{"code":"not_found"}}');
      }
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

if (!chromeBin()) console.log("skip - (browser) checks: no Chrome or Chromium (set CHROME)");
else
  await check("(browser) the board draws its pieces from the sprite in the page, before and after a Move (Safari blanked pieces.svg while revalidating it, PV102)", async () => {
    const { relay, white, black, id } = await twoPlayers();
    await white.move(id, "e2e4");
    await black.refresh(id);
    await black.move(id, "e7e5");
    const server = await servePlay(relay);
    const d = await drive(`http://127.0.0.1:${server.address().port}/pieces.svg`);
    try {
      await d.until(`location.pathname === "/pieces.svg" && document.readyState === "complete"`);
      await d.evaluate(`(localStorage.setItem("chessfax-play", ${JSON.stringify(white.store.storage.getItem("chessfax-play"))}), location.href = ${JSON.stringify("/play/" + gameHash(id))}, 0)`);
      const inPage = `(() => { const u = [...document.querySelectorAll("#board use")]; return u.length > 0 && u.every((e) => /^#geometric-/.test(e.getAttribute("href")) && document.getElementById(e.getAttribute("href").slice(1))); })()`;
      await d.until(`document.querySelector("#board use[data-sq='36']") && ${inPage}`);
      assert.equal(await d.evaluate(`document.querySelectorAll("#board use").length`), 32, "the Position after 1. e4 e5");
      await white.refresh(id);
      await white.move(id, "g1f3");
      await black.refresh(id);
      await black.move(id, "b8c6");
      await d.evaluate(`(dispatchEvent(new HashChangeEvent("hashchange")), 0)`);
      await d.until(`document.querySelector("#board use[data-sq='42']") && document.querySelector("#board use[data-sq='21']")`);
      assert.ok(await d.evaluate(inPage), "every piece names a symbol in the page after the redraw");
    } finally {
      await d.close();
      server.close();
    }
  });

// ---- Hidden ------------------------------------------------------------------------------------------

await check("hidden: noindex in the page and in _headers, no robots.txt, no link from the Log page", async () => {
  const html = await readFile(join(PUBLIC, "play", "index.html"), "utf8");
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  const headers = await readFile(join(PUBLIC, "_headers"), "utf8");
  assert.match(headers, /^\/play\n {2}X-Robots-Tag: noindex, nofollow$/m);
  assert.match(headers, /^\/play\/\*\n {2}X-Robots-Tag: noindex, nofollow$/m);
  assert.ok(!existsSync(join(PUBLIC, "robots.txt")), "robots.txt would name the path");
  for (const file of await readdir(PUBLIC)) {
    if (!/\.(html|js|css|json)$/.test(file)) continue;
    const text = await readFile(join(PUBLIC, file), "utf8");
    assert.doesNotMatch(text, /["'`(/]play\/?["'`)#?]|href="[^"]*play/, `${file} links to the web client`);
  }
});

await check("hidden: the page loads nothing from another host", async () => {
  for (const file of await readdir(join(PUBLIC, "play"))) {
    const text = await readFile(join(PUBLIC, "play", file), "utf8");
    assert.doesNotMatch(text, /(src|href)=["']?(https?:)?\/\//, `${file} loads from another host`);
    assert.doesNotMatch(text, /import[^;]*["'](https?:)?\/\//, `${file} imports from another host`);
    assert.doesNotMatch(text, /fetch\(\s*["'`]https?:/, `${file} fetches from another host`);
  }
});

await check("the Worker never imports the page's code: its rules are protocol/'s (ADR 0002, PV71)", async () => {
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(dir, e.name));
      else if (/\.(ts|js|mjs)$/.test(e.name)) files.push(join(dir, e.name));
    }
  };
  await walk(join(ROOT, "src"));
  assert.ok(files.length > 5);
  const page = /(from\s+|import\(\s*)["'][^"']*public\/(chess\.js|board\.js|play\/)/;
  for (const f of files) assert.doesNotMatch(await readFile(f, "utf8"), page, `${f} imports the page's code`);
  assert.match(await readFile(join(ROOT, "src", "rules", "chess.ts"), "utf8"), /from "\.\.\/\.\.\/protocol\/rules\/chess\.js"/);
});

console.log(`relay-play: ${results.length} checks passed`);
