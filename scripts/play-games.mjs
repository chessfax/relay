#!/usr/bin/env node
// Plays real v2 Games end to end against a Relay, so a staging Public Log holds Games to look at.
//
//   node scripts/play-games.mjs [base-url] [count]
//   node scripts/play-games.mjs                                  # staging, https://staging.chessfax.com
//   node scripts/play-games.mjs http://127.0.0.1:8787 4          # npm run dev
//   node scripts/play-games.mjs https://staging.chessfax.com 8
//
// Each Game is a fixed short game: Fool's mate and Scholar's mate (ended by the mating Move, with
// `end` and `result`), a resignation, and a draw by agreement. Games alternate between Share or
// enter a code (create, then redeem the Invite Code) and Find an opponent (two /v2/match Tickets).
//
// `hash` is the real Position digest: SHA-256 of the first four FEN fields, built here by applying
// each UCI Move to a board. One simplification: the en passant field is written when a pawn of the
// side to move stands beside the pawn that just advanced two squares, without checking that the
// capture would be legal (a pin). None of the fixed games below reaches that case, so every digest
// sent equals the rules core's. The Relay itself only checks that `hash` is 64 hex characters.
//
// It refuses the production Relay, whose Public Log is permanent and holds only real players' Games
// (PV58): chessfax.com, any <name>.chessfax.com but staging's, and chess-relay.yarosz.com.

import { createHash, randomBytes } from "node:crypto";
import { stagingFetch } from "./staging-access.mjs";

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

const [baseArg = STAGING, countArg] = process.argv.slice(2);
if (!URL.canParse(baseArg)) {
  console.error("usage: node scripts/play-games.mjs [base-url] [count]   (default base-url: " + STAGING + ")");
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

// ---- A tiny board: just enough to write FEN's first four fields after each UCI Move ----------

class Board {
  constructor() {
    const back = "rnbqkbnr";
    this.squares = Array.from({ length: 8 }, (_, rank) =>
      Array.from({ length: 8 }, (_, file) => {
        if (rank === 0) return back[file].toUpperCase();
        if (rank === 1) return "P";
        if (rank === 6) return "p";
        if (rank === 7) return back[file];
        return null;
      }),
    );
    this.white = true;
    this.castling = "KQkq";
    this.ep = "-";
  }

  static square(name) {
    return { file: name.charCodeAt(0) - 97, rank: Number(name[1]) - 1 };
  }

  at({ file, rank }) {
    return this.squares[rank]?.[file] ?? null;
  }

  apply(uci) {
    const from = Board.square(uci.slice(0, 2));
    const to = Board.square(uci.slice(2, 4));
    const piece = this.at(from);
    if (!piece) throw new Error(`no piece on ${uci.slice(0, 2)}`);
    const pawn = piece.toLowerCase() === "p";
    if (pawn && from.file !== to.file && !this.at(to)) this.squares[from.rank][to.file] = null;
    if (piece.toLowerCase() === "k" && Math.abs(to.file - from.file) === 2) {
      const [rookFrom, rookTo] = to.file === 6 ? [7, 5] : [0, 3];
      this.squares[from.rank][rookTo] = this.squares[from.rank][rookFrom];
      this.squares[from.rank][rookFrom] = null;
    }
    this.squares[to.rank][to.file] = uci[4] ? (this.white ? uci[4].toUpperCase() : uci[4]) : piece;
    this.squares[from.rank][from.file] = null;
    for (const [square, rights] of [["e1", "KQ"], ["h1", "K"], ["a1", "Q"], ["e8", "kq"], ["h8", "k"], ["a8", "q"]]) {
      if (uci.includes(square)) this.castling = [...this.castling].filter((r) => !rights.includes(r)).join("");
    }
    this.ep = "-";
    if (pawn && Math.abs(to.rank - from.rank) === 2) {
      const enemy = this.white ? "p" : "P";
      if ([to.file - 1, to.file + 1].some((file) => this.at({ file, rank: to.rank }) === enemy)) {
        this.ep = `${uci[0]}${(from.rank + to.rank) / 2 + 1}`;
      }
    }
    this.white = !this.white;
  }

  digest() {
    const rows = [];
    for (let rank = 7; rank >= 0; rank--) {
      let row = "";
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const piece = this.squares[rank][file];
        if (!piece) empty++;
        else {
          row += (empty || "") + piece;
          empty = 0;
        }
      }
      rows.push(row + (empty || ""));
    }
    const fen = `${rows.join("/")} ${this.white ? "w" : "b"} ${this.castling || "-"} ${this.ep}`;
    return createHash("sha256").update(fen).digest("hex");
  }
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
    const res = await api("POST", `/v2/games/${game.gameId}/events`, { secret, body: { v: "2.0", seq, ply, hash: board.digest(), ...entry } });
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
if (!health.majors?.includes(2)) throw new Error(`${origin} does not serve protocol v2: ${JSON.stringify(health)}`);
console.log(`${origin}: protocol ${health.protocol}, commit ${health.commit}`);

for (let i = 0; i < count; i++) {
  const script = GAMES[i % GAMES.length];
  const game = i % 2 === 0 ? await startByCode() : await startByMatch();
  const ended = await play(game, script);
  console.log(`${i + 1}. ${script.name} (${game.how}): ${JSON.stringify(ended)}`);
}
console.log("Each Game enters the Public Log under today's UTC date, served once the day is sealed at 00:05 UTC.");
