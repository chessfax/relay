#!/usr/bin/env node
// Tests the web client at /play (public/play, decision log PV60) without a browser:
//
//   node scripts/relay-play-test.mjs
//
// - the browser's rules (public/chess.js) on protocol/'s digest and Log code vectors, and the Result
//   on time (the rules conformance runner checks the rest of chess.js against chessfax/protocol);
// - GameLog's verdicts on logs built here, and the refusals that stop a Game as Out of sync;
// - the Client against a fake Relay, for what a real one rarely does on cue: no answer, a
//   seq_conflict, time_up, a close by time and the timeResult it needs, the cap of 5 Games;
// - that the page stays hidden: noindex in the page and in _headers, no link from the Log page, no
//   robots.txt, nothing loaded from another host.
//
// - that the Worker never imports the browser's rules (ADR 0002).
//
// A whole Game against a real local Relay: scripts/play-games.mjs --web <url>.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = join(ROOT, "public");
const PROTOCOL = join(ROOT, "protocol");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

const chess = await import(join(PUBLIC, "chess.js"));
const { GameLog } = await import(join(PUBLIC, "play", "game-log.js"));
const { Client, MAX_GAMES, freshSecret, sha256hex } = await import(join(PUBLIC, "play", "client.js"));
const { parseWordList, logCode } = await import(join(PUBLIC, "logcode.js"));

const results = [];
async function check(name, f) {
  await f();
  results.push(name);
  console.log(`ok - ${name}`);
}

// ---- Vectors -------------------------------------------------------------------------------------

await check("the Result on time: the side that ran out loses, except against a lone king (V4)", () => {
  const cases = [
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "white", "0-1"],
    ["8/8/4k3/8/8/8/4P3/4K3 w - - 0 1", "white", "1/2-1/2"],
    ["8/8/4k3/8/8/8/4P3/4K3 b - - 0 1", "black", "1-0"],
    // King and two knights can't force mate, but they are not a lone king: the exact case only.
    ["8/8/4k3/8/8/8/3NN3/4K3 b - - 0 1", "black", "1-0"],
  ];
  for (const [fen, ranOut, result] of cases) assert.equal(chess.timeResult(chess.fromFen(fen), ranOut), result, fen);
});

await check("digest.json: the canonical FEN and the digest two phones compare", async () => {
  const { cases } = await json(join(PROTOCOL, "vectors", "digest.json"));
  for (const c of cases) {
    const pos = chess.fromFen(c.fen);
    assert.equal(chess.toFen(pos), c.canonicalFen, c.name);
    assert.equal(await chess.digest(pos), c.digest, c.name);
  }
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
  let log = GameLog.start(GAME_ID);
  log = await play(log, moves.map((uci, i) => [i % 2 ? "black" : "white", "move", { uci }]));
  assert.equal(log.result.text, "0-1");
  assert.equal(log.result.reason, "checkmate");
  assert.equal(log.entries.at(-1).end, true);
  assert.equal(log.entries.at(-1).result, "0-1");
  assert.deepEqual(log.moves.map((m) => m.san), ["f3", "e5", "g4", "Qh4#"]);
});

await check("GameLog: draw offers, answers, resignation and the rematch kinds follow the protocol", async () => {
  let log = await play(GameLog.start(GAME_ID), [["white", "move", { uci: "e2e4" }], ["white", "drawOffer"]]);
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
  let log = await play(GameLog.start(GAME_ID), [["white", "move", { uci: "d2d4" }], ["black", "contactOffer"]]);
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
    [{ ...good, v: "1.0" }, /protocol 1.0/],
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
  const log = await play(GameLog.start(GAME_ID), ["f2f3", "e7e5", "g2g4"].map((uci, i) => [i % 2 ? "black" : "white", "move", { uci }]));
  const mate = await entryOf(log, "black", "move", { uci: "d8h4" });
  assert.match((await log.check({ ...mate, end: undefined, result: undefined })).why, /ends the Game \(0-1\) but isn't marked end/);
  assert.match((await log.check({ ...mate, result: "1/2-1/2" })).why, /result 1\/2-1\/2, this page derives 0-1/);
});

await check("GameLog: lost on time, with the lone-king draw, and the timeResult compared", async () => {
  let log = await play(GameLog.start(GAME_ID), [["white", "move", { uci: "e2e4" }]]);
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
  // replay() places the time loss before the first rematch or timeResult entry.
  const replayed = await GameLog.replay(GAME_ID, [log.entries[0], { ...body, gameId: GAME_ID, side: "black", seq: 2, serverTime: 2 }], "black");
  assert.ok(replayed.log && !replayed.why, replayed.why);
  assert.equal(replayed.log.storedTimeResult, "1-0");
});

// ---- The Client against a fake Relay ---------------------------------------------------------------

/**
 * Just enough of the Relay (docs/protocol.md v2) for one or more Games by Invite Code: create, redeem,
 * read, append with seq and ply checks, cancel. `down` makes every request fail as a network error;
 * `closeByTime(gameId, side)` closes a Game as the Relay's alarm would.
 */
function fakeRelay() {
  const games = new Map();
  const codes = new Map();
  let n = 0;
  const hashOf = (s) => createHash("sha256").update(s).digest("hex");
  const relay = {
    down: false,
    games,
    requests: [],
    now: 1_790_000_000_000,
    closeByTime(gameId, side) {
      const g = games.get(gameId);
      g.status = "closed";
      g.ended = { reason: "time", side };
    },
    async fetch(url, { method, headers, body }) {
      const path = new URL(url, "https://chessfax.test").pathname + new URL(url, "https://chessfax.test").search;
      relay.requests.push(`${method} ${path}`);
      if (relay.down) throw new TypeError("fetch failed");
      relay.now += 1000;
      const req = body ? JSON.parse(body) : null;
      const secret = headers.Authorization?.slice(7);
      const answer = (status, value) => ({ status, json: async () => value });
      const error = (status, code, extra = {}) => answer(status, { error: { code, message: code, ...extra } });
      let m;
      if (method === "POST" && path === "/v2/games") {
        const gameId = hashOf(`game ${++n}`);
        const seatSecret = freshSecret();
        const code = `CODE-${String(n).padStart(4, "0")}`;
        games.set(gameId, { gameId, status: "waiting", creator: { side: req.side, hash: hashOf(seatSecret) }, joiner: null, timeControl: req.timeControl, entries: [], ended: null, startedAt: null, openDrawBy: null });
        codes.set(code, gameId);
        return answer(201, { v: "2.0", gameId, side: req.side, timeControl: req.timeControl, seatSecret, inviteCode: code, inviteExpiresAt: relay.now + 172_800_000, serverTime: relay.now });
      }
      if (method === "POST" && (m = path.match(/^\/v2\/invites\/([^/]+)\/redeem$/))) {
        const gameId = codes.get(decodeURIComponent(m[1]).toUpperCase());
        const g = games.get(gameId);
        if (!g) return error(404, "invite_not_found");
        if (g.joiner && g.joiner.hash !== hashOf(req.seatSecret)) return error(409, "invite_used");
        if (!g.joiner) {
          g.joiner = { side: g.creator.side === "white" ? "black" : "white", hash: hashOf(req.seatSecret) };
          g.status = "active";
          g.startedAt = relay.now;
        }
        return answer(200, { v: "2.0", gameId, side: g.joiner.side, timeControl: g.timeControl, startedAt: g.startedAt, serverTime: relay.now });
      }
      if ((m = path.match(/^\/v2\/games\/([0-9a-f]{64})\/(events|invite)(\?since=(\d+))?$/))) {
        const g = games.get(m[1]);
        if (!g) return error(404, "game_not_found");
        const seat = [g.creator, g.joiner].find((s) => s && s.hash === hashOf(secret ?? ""));
        if (!seat) return error(401, "bad_seat_secret");
        if (method === "DELETE") {
          if (g.joiner) return error(409, "invite_redeemed");
          games.delete(g.gameId);
          return answer(200, { cancelled: true, gameId: g.gameId });
        }
        if (method === "GET") {
          const since = Number(m[4] ?? 0);
          const latestPly = g.entries.at(-1)?.ply ?? 0;
          return answer(200, {
            v: "2.0", gameId: g.gameId, status: g.status, side: seat.side, timeControl: g.timeControl, createdAt: 0,
            startedAt: g.startedAt, inviteExpiresAt: null, latestSeq: g.entries.length, latestPly, openDrawBy: g.openDrawBy,
            deadline: g.status === "active" ? relay.now + 86_400_000 : null, ended: g.ended, rematch: null, serverTime: relay.now,
            entries: g.entries.filter((e) => e.seq > since),
          });
        }
        // An append: idempotent re-append, time_up, seq_conflict, then store.
        const existing = g.entries[req.seq - 1];
        if (existing && existing.side === seat.side && existing.kind === req.kind && existing.hash === req.hash) return answer(200, { entry: existing });
        if (g.ended?.reason === "time" && req.kind !== "timeResult") return error(409, "time_up", { deadline: 1, side: g.ended.side });
        if (g.ended?.reason === "time" && g.entries.some((e) => e.kind === "timeResult")) return error(409, "game_closed");
        if (req.seq !== g.entries.length + 1) return error(409, "seq_conflict", { latestSeq: g.entries.length });
        const entry = { ...req, gameId: g.gameId, side: seat.side, serverTime: relay.now };
        g.entries.push(entry);
        if (req.kind === "drawOffer") g.openDrawBy = seat.side;
        if (req.kind === "move" || req.kind === "drawDecline") g.openDrawBy = null;
        if (req.kind === "resign" || req.kind === "drawAccept" || req.end) g.status = "closed";
        if (req.kind === "resign") g.ended = { reason: "resignation", side: seat.side };
        if (req.kind === "drawAccept") g.ended = { reason: "agreement" };
        if (req.end) g.ended = { reason: "final-move", result: req.result };
        if (req.kind === "timeResult") g.ended = { ...g.ended, result: req.result };
        return answer(201, { entry });
      }
      return error(404, "not_found");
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
  const hash = await chess.digest(white.views.get(id).log.pos);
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

await check("Client: run() keeps a read that started before a Move from putting back the log without it", async () => {
  const { relay, white, id } = await twoPlayers();
  // Hold the next read until the Move has been stored, as a slow poll would be.
  const fetch = relay.fetch;
  let release;
  const held = new Promise((r) => (release = r));
  let first = true;
  relay.fetch = async (url, init) => {
    if (init.method === "GET" && first) {
      first = false;
      const answer = await fetch(url, init);
      await held;
      return answer;
    }
    const answer = await fetch(url, init);
    if (init.method === "POST") setTimeout(release, 0);
    return answer;
  };
  white.fetch = relay.fetch;
  const poll = white.run(() => white.refresh(id));
  const moved = white.run(() => white.move(id, "e2e4"));
  setTimeout(release, 50); // with run() the Move waits for the read, so nothing else would release it
  await poll;
  const view = await moved;
  assert.equal(view.log.ply, 1);
  assert.equal(white.view(id).log.ply, 1, "the Move is still in the log after both finish");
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

await check("the Worker never imports the browser's rules or the web client (ADR 0002)", async () => {
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(dir, e.name));
      else if (/\.(ts|js|mjs)$/.test(e.name)) files.push(join(dir, e.name));
    }
  };
  await walk(join(ROOT, "src"));
  assert.ok(files.length > 5);
  for (const f of files) {
    const text = await readFile(f, "utf8");
    assert.doesNotMatch(text, /from\s+["'][^"']*public\/(chess|board|play\/)/, `${f} imports the browser's rules`);
    assert.doesNotMatch(text, /import\(\s*["'][^"']*public\/(chess|board|play\/)/, `${f} imports the browser's rules`);
  }
});

console.log(`relay-play: ${results.length} checks passed`);
