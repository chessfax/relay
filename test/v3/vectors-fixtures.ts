// The v3 request vectors (protocol/vectors/requests-v3.json) and what it takes to send them to the
// Worker: their placeholder ids and secrets, the state each request needs, a request that keeps a raw
// URL or body, and the shape comparison of an answer against the vector's example.
import { SELF, runInDurableObject } from "cloudflare:test";
import vectorsText from "../../protocol/vectors/requests-v3.json?raw";
import logEntryText from "../../protocol/vectors/log-entry.json?raw";
import type { LogEntry } from "../../src/log";
import { newToken } from "../../src/secrets";
import { ORIGIN, freshIp, freshV6, trueHash } from "../helpers";
import { publicLog, resetLog, tc, utc } from "../v2/helpers";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export interface VectorRequest {
  method: string;
  path: string;
  query?: string | null;
  headers?: Record<string, string>;
  body?: Json;
  rawBody?: string;
}

export interface RequestVector {
  name: string;
  method: string;
  path: string;
  example: { headers: Record<string, string>; body: Json };
  response: { status: number; body: Json };
}

export interface CaseVector {
  name: string;
  relayMajors: number[];
  game: { v: string } | null;
  request: VectorRequest;
  before?: VectorRequest[];
  /** A rate limit (protocol.md "Rate limits are approximate"): the refusal arrives by request `by`. */
  rateLimit?: { limit: number; windowSeconds: number; by: number; retryAfter: number };
  rawUrl?: string;
  status: number;
  code: string | null;
  extra?: Record<string, Json>;
}

export interface Vectors {
  requests: RequestVector[];
  cases: CaseVector[];
  sync: {
    request: { v: string; games: { gameId: string; seatSecret: string; since: number }[] };
    response: { status: number; body: { results: JsonObject[] } };
    wholeBatch: { why: string; status: number; code: string }[];
  };
  live: {
    selected: string;
    valid: { header: string; ticket: string }[];
    invalid: { header: string; why: string }[];
    refused: { why: string; header?: string; status: number; code: string }[];
  };
  page: { links: string[] };
}

export const V = JSON.parse(vectorsText) as Vectors;
const LOG_VECTOR = JSON.parse(logEntryText) as { entry: LogEntry; h: string };

const request = (name: string): RequestVector => {
  const found = V.requests.find((r) => r.name === name);
  if (!found) throw new Error(`requests-v3.json has no request ${name}`);
  return found;
};
const body = (name: string) => request(name).example.body as JsonObject;
const answer = (name: string) => request(name).response.body as JsonObject;

/** The placeholder ids and secrets of the vectors, read from the examples that introduce them. */
export const P = {
  gameId: answer("games_create").gameId as string,
  creatorSecret: answer("games_create").seatSecret as string,
  inviteCode: answer("games_create").inviteCode as string,
  rematchGameId: body("game_join").gameId as string,
  joinToken: body("game_join").joinToken as string,
  phoneSecret: body("invite_redeem").seatSecret as string,
  ticketSecret: body("match_open").seatSecret as string,
  contactInviteId: body("contact_invite_open").contactInviteId as string,
  ticket: answer("live_ticket").ticket as string,
  h: body("log_entry").h as string,
};

/** Placeholder to real value; every string of a request is rewritten with it. */
export type Subst = Map<string, string>;

export function substitute<T>(value: T, subst: Subst): T {
  if (typeof value === "string") {
    let s: string = value;
    for (const [from, to] of subst) s = s.replaceAll(from, to);
    return s as T;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, subst)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, subst)])) as T;
  }
  return value;
}

export interface Sent {
  status: number;
  headers: Headers;
  json: any;
  webSocket: WebSocket | null;
}

/**
 * Sends [req] as the vector writes it: its JSON body serialized, or its raw body as is, and its
 * query string kept even when empty. [url] overrides the path for a vector with a raw URL.
 */
export async function send(req: VectorRequest, opts: { ip?: string; url?: string } = {}): Promise<Sent> {
  const headers: Record<string, string> = { ...req.headers, "CF-Connecting-IP": opts.ip ?? freshIp() };
  let payload: string | undefined;
  if (req.rawBody !== undefined) payload = req.rawBody;
  else if (req.body !== null && req.body !== undefined) {
    payload = JSON.stringify(req.body);
    headers["Content-Type"] = "application/json";
  }
  const url = opts.url ?? ORIGIN + req.path + (req.query === null || req.query === undefined ? "" : `?${req.query}`);
  const res = await SELF.fetch(url, { method: req.method, headers, body: payload });
  const socket = res.webSocket;
  if (socket) {
    socket.accept();
    socket.close(1000, "vector test done");
  }
  const text = res.status === 101 ? "" : await res.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: res.status, headers: res.headers, json, webSocket: socket };
}

export const post = (path: string, b: Json, headers: Record<string, string> = {}) =>
  send({ method: "POST", path, headers, body: b }, { ip: freshV6() });

const bearer = (secret: string) => ({ Authorization: `Bearer ${secret}` });

async function expectOk(res: Sent, status: number, what: string): Promise<any> {
  if (res.status !== status) throw new Error(`${what}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

const kindOf = (x: Json): string => (x === null ? "null" : Array.isArray(x) ? "array" : typeof x);

/**
 * Where [actual] differs in shape from [example]: the same keys at every depth and the same JSON
 * type, a null on either side matching any type. Each element of an array is held to the example's
 * first element; an empty example array admits any elements.
 */
export function shapeDiff(example: Json, actual: Json, at = "$"): string[] {
  if (example === null || actual === null) return [];
  const [ek, ak] = [kindOf(example), kindOf(actual)];
  if (ek !== ak) return [`${at}: ${ak}, expected ${ek}`];
  if (Array.isArray(example)) {
    const first = example[0];
    if (first === undefined) return [];
    return (actual as Json[]).flatMap((a, i) => shapeDiff(first, a, `${at}[${i}]`));
  }
  if (ek === "object") {
    const [e, a] = [example as JsonObject, actual as JsonObject];
    const missing = Object.keys(e).filter((k) => !(k in a)).map((k) => `${at}.${k}: missing`);
    const added = Object.keys(a).filter((k) => !(k in e)).map((k) => `${at}.${k}: not in the example`);
    return [...missing, ...added, ...Object.keys(e).filter((k) => k in a).flatMap((k) => shapeDiff(e[k]!, a[k]!, `${at}.${k}`))];
  }
  return [];
}

/** Reads a path such as `results[0].game.v`. */
export function at(value: any, path: string): unknown {
  return path
    .split(/\.|(?=\[)/)
    .map((part) => (part.startsWith("[") ? Number(part.slice(1, -1)) : part))
    .reduce((v, key) => (v === null || v === undefined ? undefined : v[key]), value);
}

export async function servedMajors(): Promise<number[]> {
  const res = await send({ method: "GET", path: "/health" });
  return res.json.majors as number[];
}

export const sameSet = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

/** A Game made by the vectors' rules: White created it, Black (when started) holds [black]. */
export interface VGame {
  pin: string;
  gameId: string;
  white: string;
  black: string | null;
  inviteCode?: string;
  joinToken?: string;
}

const majorOf = (v: string) => Number(v.split(".")[0]);

/**
 * Creates a Game pinned [pin]: "1.0" through /v1/games, "2.0" through /v2/games while major 2 is
 * served and through /v3/games with gameV "2.0" once it is not, "3.0" through /v3/games. With an
 * Invite Code it is then started by [black] redeeming it, unless [started] is false.
 */
export async function makeGame(
  served: readonly number[],
  pin: string,
  opts: { invite?: "code" | "token"; started?: boolean; black?: string } = {},
): Promise<VGame> {
  const invite = opts.invite ?? "code";
  const viaOwnMajor = served.includes(majorOf(pin)) && pin !== "3.0";
  let created: any;
  if (pin === "1.0") {
    created = await expectOk(await post("/v1/games", { v: "1.0", side: "white", daysPerMove: 3, invite }), 201, "create 1.0");
  } else if (viaOwnMajor) {
    created = await expectOk(await post("/v2/games", { v: "2.0", side: "white", timeControl: tc(3), invite }), 201, "create 2.0");
  } else {
    created = await expectOk(await post("/v3/games", { v: "3.0", gameV: pin, side: "white", timeControl: tc(3), invite }), 201, `create ${pin}`);
  }
  const game: VGame = { pin, gameId: created.gameId, white: created.seatSecret, black: null, inviteCode: created.inviteCode, joinToken: created.joinToken };
  if (invite === "code" && opts.started !== false) {
    const black = opts.black ?? P.phoneSecret;
    const redeemed =
      pin === "1.0" || viaOwnMajor
        ? await post(`/v${majorOf(pin)}/invites/${encodeURIComponent(game.inviteCode!)}/redeem`, { v: pin, seatSecret: black })
        : await post("/v3/invites/redeem", { v: "3.0", inviteCode: game.inviteCode!, seatSecret: black });
    await expectOk(redeemed, 200, `redeem ${pin}`);
    game.black = black;
  }
  return game;
}

/** Appends through the path of the Game's pin when it is served, else through /v3/events. */
export async function appendTo(served: readonly number[], game: VGame, secret: string, e: JsonObject): Promise<void> {
  const entry = { v: game.pin, hash: await trueHash(game.gameId, e as { seq: number; kind: string; uci?: string }), ...e };
  const major = majorOf(game.pin);
  const res =
    major < 3 && served.includes(major)
      ? await post(`/v${major}/games/${game.gameId}/events`, entry, bearer(secret))
      : await post("/v3/events", { ...entry, gameId: game.gameId }, bearer(secret));
  await expectOk(res, 201, `append ${JSON.stringify(e)}`);
}

/** Black mates at ply 8, the Position of the rematchOffer example's hash; the Move examples follow f2f3. */
const UCIS = ["f2f3", "e7e5", "a2a3", "b8c6", "a3a4", "c6b4", "g2g4", "d8h4"];

/**
 * Brings a started Game to the state [append] needs. A Move with seq s and ply p needs latestSeq s-1
 * and latestPly p-1: p-1 Moves, then a draw offer by the side that just moved when s-p is 1. A
 * rematchOffer needs a closed log: p Moves, the last ending the Game, with latestSeq s-1 = p.
 */
export async function prelude(served: readonly number[], game: VGame, append: JsonObject): Promise<void> {
  const seq = append.seq as number;
  const ply = append.ply as number;
  const secretOf = (p: number) => (p % 2 === 1 ? game.white : game.black!);
  if (append.kind === "move") {
    for (let p = 1; p < ply; p++) await appendTo(served, game, secretOf(p), { seq: p, ply: p, kind: "move", uci: UCIS[p - 1]! });
    if (seq - ply === 1 && ply > 1) await appendTo(served, game, secretOf(ply - 1), { seq: ply, ply: ply - 1, kind: "drawOffer" });
    else if (seq !== ply) throw new Error(`no prelude for a Move with seq ${seq} and ply ${ply}`);
  } else if (append.kind === "rematchOffer") {
    if (seq - 1 !== ply) throw new Error(`no prelude for a rematchOffer with seq ${seq} and ply ${ply}`);
    for (let p = 1; p <= ply; p++) {
      const ending = p === ply ? { end: true, ...(majorOf(game.pin) >= 2 ? { result: p % 2 === 1 ? "1-0" : "0-1" } : {}) } : {};
      await appendTo(served, game, secretOf(p), { seq: p, ply: p, kind: "move", uci: UCIS[p - 1]!, ...ending });
    }
  } else {
    throw new Error(`no prelude for kind ${String(append.kind)}`);
  }
}

/** A fresh Contact Invite id: the phone chooses it, so each test needs its own. */
export const freshContactInviteId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Opens a Contact Invite as White with [secret] through /v3/. */
export async function openContactInvite(id: string, secret: string): Promise<void> {
  await expectOk(
    await post("/v3/contact-invites/open", { v: "3.0", contactInviteId: id, side: "white", timeControl: tc(3), seatSecret: secret }),
    201,
    "contact invite open",
  );
}

/**
 * Empties the Public Log and seals the vectors' day: 2026-12-05 holding only the log-entry.json
 * vector, chained to GENESIS, so h, root and fingerprint equal the examples'.
 */
export async function sealVectorDay(): Promise<void> {
  await resetLog();
  await runInDurableObject(publicLog(), (_i, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO log_meta (key, value) VALUES ('first', ?)", "2026-12-05");
  });
  await publicLog().add(LOG_VECTOR.entry, utc("2026-12-05T18:00:00Z"));
  const sealed = await publicLog().seal(utc("2026-12-06T00:05:00Z"));
  if (JSON.stringify(sealed) !== JSON.stringify(["2026-12-05"])) throw new Error(`sealed ${JSON.stringify(sealed)}`);
}

export async function liveTicket(gameId: string, secret: string): Promise<{ ticket: string; expiresAt: number }> {
  return expectOk(await post("/v3/live/ticket", { v: "3.0", gameId }, bearer(secret)), 200, "live ticket");
}

export const openLive = (protocols: string, upgrade = true) =>
  send({ method: "GET", path: "/v3/live", headers: { ...(upgrade ? { Upgrade: "websocket" } : {}), "Sec-WebSocket-Protocol": protocols } });

export { bearer, newToken };
