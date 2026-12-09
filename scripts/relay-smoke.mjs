#!/usr/bin/env node
// Checks a deployed Relay the way a 0.6.x phone uses it (protocol v1), its Public Log through the v3
// reads, and that it runs the expected commit. Needs Node 20 or later and nothing else.
//
//   node scripts/relay-smoke.mjs [base URL] [--commit <sha>] [--full]
//
// The base URL defaults to staging, https://staging.chessfax.com, every test's target (PV58).
// Without --full it creates one v1 Game and cancels its invite, which deletes it at once: the only
// check safe on production. With --full (only against staging, a workers.dev or a local address) it
// plays a v1 Game between two Seats: redeem, two Moves, an early claim refused, resign. On a Relay of
// protocol 3.5 or later it also cancels a v3 Game before White's first Move and reads it from both Seats,
// and refuses a cancel after a first Move. With --rated-state <file> it pairs two noted Tickets at 1
// day per Move, checks that White can't cancel and Black can't yet, and keeps the Game's secrets in
// the file; a run 12 hours later with the same file cancels it as Black and settles both notes.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { Board } from "./board.mjs";
import { STAGING_HOST, accessHeaders, stagingFetch } from "./staging-access.mjs";

const STAGING = "https://staging.chessfax.com";
const args = process.argv.slice(2);
const commitAt = args.indexOf("--commit");
const expectedCommit = commitAt >= 0 ? args[commitAt + 1] : null;
const full = args.includes("--full");
const ratedAt = args.indexOf("--rated-state");
const ratedState = ratedAt >= 0 ? args[ratedAt + 1] : null;
const valueAt = new Set([commitAt, ratedAt].filter((i) => i >= 0).map((i) => i + 1));
const positional = args.filter((a, i) => !a.startsWith("--") && !valueAt.has(i));
const base = (positional[0] ?? STAGING).replace(/\/+$/, "");
if (!URL.canParse(base) || (commitAt >= 0 && !expectedCommit) || (ratedAt >= 0 && (!ratedState || !full))) {
  console.error("usage: node scripts/relay-smoke.mjs [base URL] [--commit <sha>] [--full [--rated-state <file>]]   (default base URL: " + STAGING + ")");
  process.exit(2);
}
const host = new URL(base).hostname.replace(/\.$/, "").toLowerCase();
const playable = host === new URL(STAGING).hostname || host.endsWith(".workers.dev") || ["localhost", "127.0.0.1", "[::1]"].includes(host);
if (full && !playable) {
  console.error("--full plays a Game: only against staging, a workers.dev or a local Relay, never production");
  process.exit(2);
}

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const secret = () => randomBytes(32).toString("base64url");

async function call(method, path, body, bearer) {
  const headers = { "Content-Type": "application/json" };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const response = await stagingFetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 120) };
  }
  return { status: response.status, json };
}

/** GET [path] exactly as written, the request line included. */
function rawGet(path) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request({ host: url.hostname, port: url.port || undefined, path, method: "GET", headers: accessHeaders(base) }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const health = await call("GET", "/health");
check(health.status === 200 && health.json.status === "ok", `/health answers ok (protocol ${health.json.protocol})`);
check(Array.isArray(health.json.majors) && health.json.majors.includes(1), `/health serves major 1 (majors ${JSON.stringify(health.json.majors)})`);
if (expectedCommit) {
  check(health.json.commit === expectedCommit, `/health commit is ${expectedCommit} (got ${health.json.commit})`);
}

// Plain HTTP is refused on every path that runs the Worker. The page's files are served by the
// assets without the Worker (wrangler.jsonc run_worker_first), so they are not checked here. On
// staging, Cloudflare Access answers plain HTTP first, with a 301 to the same path over HTTPS, so the
// Worker never sees it (README.md "Staging").
if (base.startsWith("https:")) {
  for (const path of ["/health", "/v3/log"]) {
    const plain = await stagingFetch(`${base.replace(/^https:/, "http:")}${path}`, { redirect: "manual" }).catch(() => null);
    if (host === STAGING_HOST) {
      const location = plain?.headers.get("location");
      check(plain?.status === 301 && location === `${base}${path}`, `plain HTTP to ${path} is sent to HTTPS by Access (got ${plain?.status} ${location})`);
    } else {
      check(plain?.status === 426, `plain HTTP to ${path} is refused with 426 (got ${plain?.status})`);
    }
  }
}

// The Public Log through v3: the index, its latest sealed day, and that day's first Game with its
// proof, each matching the index's Fingerprint. A log with no sealed day yet has only the index.
const index = await call("GET", "/v3/log");
check(index.status === 200 && Array.isArray(index.json.days), `GET /v3/log answers 200 with its days (got ${index.status})`);
const latest = index.json.days?.at(-1);
if (latest) {
  const day = await call("POST", "/v3/log/day", { v: "3.0", day: latest.day });
  check(day.status === 200 && day.json.fingerprint === latest.fingerprint, `POST /v3/log/day reads ${latest.day} with the index's Fingerprint (got ${day.status})`);
  const h = day.json.entries?.[0]?.h;
  if (h) {
    const one = await call("POST", "/v3/log/entry", { v: "3.0", day: latest.day, h });
    check(one.status === 200 && one.json.entry?.h === h && one.json.fingerprint === latest.fingerprint, `POST /v3/log/entry reads one Game of ${latest.day} with its proof (got ${one.status})`);
  }
}
// A /v3/ request with a query string is refused, even a bare "?". Sent with node:http, since fetch
// drops an empty query from the request line.
const bare = await rawGet("/v3/log?").catch(() => null);
check(bare?.status === 400 && bare.json?.error?.code === "bad_request", `GET /v3/log? is refused with 400 bad_request (got ${bare?.status})`);

// The page's files carry its headers (public/_headers, src/page.ts).
const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};
for (const path of ["/", "/page.js"]) {
  const res = await stagingFetch(`${base}${path}`).catch(() => null);
  await res?.arrayBuffer();
  const wrong = Object.entries(PAGE_HEADERS).filter(([name, value]) => res?.headers.get(name) !== value).map(([name]) => name);
  check(res?.status === 200 && wrong.length === 0, `${path} answers 200 with the page's headers${wrong.length ? ` (wrong: ${wrong.join(", ")})` : ""}`);
}

const created = await call("POST", "/v1/games", { v: "1.0", side: "white", daysPerMove: 3, invite: "code" });
check(created.status === 201 && /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(created.json.inviteCode ?? ""), `v1 create answers 201 with an Invite Code`);
check(created.json.daysPerMove === 3 && created.json.timeControl === undefined, "v1 create still speaks daysPerMove");
const { gameId, seatSecret: white, inviteCode } = created.json;

if (!full) {
  const cancelled = await call("DELETE", `/v1/games/${gameId}/invite`, null, white);
  check(cancelled.status === 200 && cancelled.json.cancelled === true, "v1 cancel deletes the Game");
  const gone = await call("GET", `/v1/games/${gameId}/events`, null, white);
  check(gone.status === 404 && gone.json.error?.code === "game_not_found", "the cancelled Game is gone");
} else {
  const black = secret();
  const redeemed = await call("POST", `/v1/invites/${inviteCode}/redeem`, { v: "1.0", seatSecret: black });
  check(redeemed.status === 200 && redeemed.json.side === "black" && redeemed.json.v === "1.0", "v1 redeem takes the black Seat");
  // The referee (PV67) refuses an entry whose hash is not the Position's digest after it.
  const board = new Board();
  board.apply("e2e4");
  const afterE4 = board.digest();
  board.apply("e7e5");
  const afterE5 = board.digest();
  const append = (who, hash, body) => call("POST", `/v1/games/${gameId}/events`, { v: "1.0", hash, ...body }, who);
  check((await append(white, afterE4, { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status === 201, "White's Move is stored");
  check((await append(white, afterE4, { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status === 200, "an identical retry answers 200");
  check((await append(black, afterE5, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status === 201, "Black's Move is stored");
  const early = await append(black, afterE5, { seq: 3, ply: 2, kind: "claim" });
  check(early.status === 409 && early.json.error?.code === "claim_too_early", "a v1 claim before the deadline is refused");
  const read = await call("GET", `/v1/games/${gameId}/events?since=0`, null, black);
  check(read.status === 200 && read.json.daysPerMove === 3 && read.json.entries.length === 2 && read.json.ended === undefined, "v1 read has two entries and no v2 fields");
  check(typeof read.json.deadline === "number", "v1 read carries the deadline");
  const resign = await append(white, afterE5, { seq: 3, ply: 2, kind: "resign" });
  check(resign.status === 201, "White resigns and the log closes");
  const after = await call("GET", `/v1/games/${gameId}/events?since=3`, null, white);
  check(after.json.status === "closed" && after.json.deadline === null, "the v1 Game reads closed");

  // Protocol 3.5 (PV81): a Game cancelled before White's first Move is gone for both Seats with no Result.
  const [major, minor] = String(health.json.protocol).split(".").map(Number);
  if (major > 3 || (major === 3 && minor >= 5)) {
    const v3Game = async () => {
      const made = await call("POST", "/v3/games", { v: "3.0", side: "white", timeControl: { kind: "correspondence", days: 3 }, invite: "code" });
      const joiner = secret();
      const joined = await call("POST", "/v3/invites/redeem", { v: "3.0", inviteCode: made.json.inviteCode, seatSecret: joiner });
      check(made.status === 201 && joined.status === 200, "a v3 Game is created and started");
      return { id: made.json.gameId, white: made.json.seatSecret, black: joiner };
    };
    const cancel = (g, who) => call("POST", "/v3/games/cancel", { v: "3.5", gameId: g.id }, who);
    const sync = (g, who) => call("POST", "/v3/sync", { v: "3.5", games: [{ gameId: g.id, seatSecret: who, since: 0 }] });

    const g = await v3Game();
    const done = await cancel(g, g.black);
    check(done.status === 200 && done.json.cancelled === true && done.json.gameId === g.id, "Black cancels the Game before White's first Move");
    for (const [side, who] of [["White", g.white], ["Black", g.black]]) {
      const r = (await sync(g, who)).json.results?.[0];
      check(r?.ok === false && r.error?.code === "game_not_found" && r.error.cancelled === true, `${side} reads the Game as cancelled, with no Result`);
    }
    const late = await call("POST", "/v3/events", { v: "2.0", gameId: g.id, hash: afterE4, seq: 1, ply: 1, kind: "move", uci: "e2e4" }, g.white);
    check(late.status === 404 && late.json.error?.cancelled === true, "White's first Move after the cancel is refused as cancelled");

    const h = await v3Game();
    check((await call("POST", "/v3/events", { v: "2.0", gameId: h.id, hash: afterE4, seq: 1, ply: 1, kind: "move", uci: "e2e4" }, h.white)).status === 201, "in another Game White moves first");
    const tooLate = await cancel(h, h.black);
    check(tooLate.status === 409 && tooLate.json.error?.code === "move_played", "a cancel after White's first Move gets move_played");
    const goesOn = (await sync(h, h.black)).json.results?.[0];
    check(goesOn?.ok === true && goesOn.game.status === "active" && goesOn.game.latestPly === 1, "that Game goes on");

    const w = await v3Game();
    check((await cancel(w, w.white)).status === 200, "White cancels an unrated Game before its first Move");
    const seen = (await sync(w, w.black)).json.results?.[0];
    check(seen?.ok === false && seen.error?.cancelled === true, "Black reads White's cancel as cancelled");

    if (ratedState) await ratedCancel(cancel, sync);
  } else {
    console.log(`skip the cancelled Game: the Relay speaks protocol ${health.json.protocol}, before 3.5`);
  }
}

/** Protocol 3.5's rated cancel, in two runs 12 hours apart that share [ratedState]. */
async function ratedCancel(cancel, sync) {
  if (!existsSync(ratedState)) {
    const day = { kind: "correspondence", days: 1 };
    const [a, b] = [secret(), secret()];
    const first = await call("POST", "/v3/match", { v: "3.4", timeControl: day, seatSecret: a, note: "new" });
    const second = await call("POST", "/v3/match", { v: "3.4", timeControl: day, seatSecret: b, note: "new" });
    const read = await call("GET", "/v3/match", null, a);
    const paired = second.json.status === "matched" && read.json.gameId === second.json.gameId;
    check(paired, "two noted Tickets at 1 day per Move pair with each other");
    if (!paired) return;
    const bWhite = second.json.side === "white";
    const g = { id: second.json.gameId, white: bWhite ? b : a, black: bWhite ? a : b };
    const notes = { white: bWhite ? second.json.note : first.json.note, black: bWhite ? first.json.note : second.json.note };
    const game = (await sync(g, g.black)).json.results?.[0]?.game;
    check(game?.rating !== undefined, "the paired Game is rated");
    const notAllowed = await cancel(g, g.white);
    check(notAllowed.status === 403 && notAllowed.json.error?.code === "cancel_not_allowed", "White can't cancel a rated Game");
    const early = await cancel(g, g.black);
    const opensAt = game.startedAt + 43_200_000;
    check(early.status === 409 && early.json.error?.code === "cancel_too_early" && early.json.error.opensAt === opensAt, "Black's cancel opens 12 hours after the start");
    writeFileSync(ratedState, JSON.stringify({ base, g, notes, opensAt }));
    console.log(`rated Game kept in ${ratedState}; run again with it after ${new Date(opensAt).toISOString()}`);
    return;
  }
  const { g, notes, opensAt } = JSON.parse(readFileSync(ratedState, "utf8"));
  if (Date.now() < opensAt) {
    check(false, `the rated cancel opens at ${new Date(opensAt).toISOString()}; run again after it`);
    return;
  }
  const done = await cancel(g, g.black);
  check(done.status === 200 && done.json.cancelled === true, "Black cancels the rated Game after opensAt");
  for (const side of ["white", "black"]) {
    const r = (await sync(g, g[side])).json.results?.[0];
    check(r?.ok === false && r.error?.cancelled === true, `${side} reads the rated Game as cancelled`);
    const settled = await call("POST", "/v3/note/settle", { v: "3.4", note: notes[side] });
    check(settled.status === 200 && settled.json.settled?.length === 1 && settled.json.settled[0].outcome === "unrated", `${side}'s note settles the Game unrated`);
  }
}

console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
