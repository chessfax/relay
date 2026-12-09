#!/usr/bin/env node
// Plays one rated Game of protocol v3.4 against a local Relay (`npm run dev`) and prints the two notes
// the settles answer: two Tickets opened with `"note": "new"`, paired, Fool's mate, both notes settled,
// each answer note checked against GET /v3/note/keys.
//
//   node scripts/note-play.mjs [base-url]      # default http://127.0.0.1:8787
//
// Local only: a rated Game on staging or production would leave results in its store of notes.

import { createHash, randomBytes } from "node:crypto";
import { decode, verify } from "../protocol/rating/note.js";
import { positionKey, replay } from "../public/chess.js";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8787");
if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  console.error(`refusing ${base.hostname}: this script plays only against a local Relay`);
  process.exit(2);
}
const TIME_CONTROL = { kind: "correspondence", days: 1 };
const MOVES = ["f2f3", "e7e5", "g2g4", "d8h4"];

async function api(method, path, { body, secret } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (secret) headers.Authorization = `Bearer ${secret}`;
  const res = await fetch(new URL(path, base), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const secret = () => randomBytes(32).toString("base64url");
const digest = (ucis) => createHash("sha256").update(positionKey(replay(ucis).plies.at(-1).pos)).digest("hex");
const open = (seatSecret) => api("POST", "/v3/match", { body: { v: "3.4", timeControl: TIME_CONTROL, seatSecret, note: "new" } });

// A Ticket left waiting by an earlier run would take the first one: open again until the pair is ours.
let a;
let first;
do {
  a = secret();
  first = await open(a);
} while (first.status !== "waiting");
const b = secret();
const second = await open(b);
if (second.status !== "matched") throw new Error(`the second Ticket is ${second.status}`);
const read = await api("GET", "/v3/match", { secret: a });
console.log(`paired: Game ${second.gameId}; rating shown to both: ${JSON.stringify(second.rating)}`);

const players = { [read.side]: { secret: a, ...first }, [second.side]: { secret: b, ...second } };
for (const [i, uci] of MOVES.entries()) {
  const side = i % 2 ? "black" : "white";
  const last = i === MOVES.length - 1 ? { end: true, result: "0-1" } : {};
  await api("POST", "/v3/events", {
    secret: players[side].secret,
    body: { v: second.v, gameId: second.gameId, seq: i + 1, ply: i + 1, kind: "move", uci, hash: digest(MOVES.slice(0, i + 1)), ...last },
  });
}
console.log(`played: ${MOVES.join(" ")}, 0-1`);

const keys = new Map((await api("GET", "/v3/note/keys")).keys.map((k) => [k.kid, Buffer.from(k.publicKey, "base64url")]));
for (const side of ["white", "black"]) {
  const settled = await api("POST", "/v3/note/settle", { body: { v: "3.4", note: players[side].note } });
  const d = decode(settled.note);
  const { id, open: openGames, ...fields } = d.note;
  const signed = await verify(d, keys.get(d.note.kid));
  console.log(`${side}: settled ${JSON.stringify(settled.settled)}`);
  console.log(`${side}: new note ${JSON.stringify({ ...fields, id: Buffer.from(id).toString("hex"), open: openGames.length })}, signature ${signed ? "verifies" : "FAILS"}`);
}
