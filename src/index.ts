// The Relay's Worker: routes docs/protocol.md onto one CorrespondenceGame Durable Object per Game,
// and in v2 onto the singleton Matchmaker and PublicLog; its crons feed the Heartbeat and seal the
// Public Log. It hashes every secret before handing it on, so a Durable Object never sees a seat
// secret or an open invite in the clear. (A rematchOffer's join token is the exception: it is a Game
// Event, kept in the old Game's log so the other Seat can read it.) The creator's seat secret is made
// here, except for a Contact Invite; the joining Seat's is the phone's own, sent with the redeem or
// join, so a retry is idempotent (W9).

import { recordEvent, recordRequest, type RequestMajor, type RouteName } from "./analytics";
import { CorrespondenceGame, MAJOR_HEADER, respond } from "./game";
import { Heartbeat } from "./heartbeat";
import { PublicLog, utcDay } from "./log";
import { Matchmaker } from "./matchmaker";
import {
  CONTACT_INVITE_ID,
  DAY_MS,
  GAME_ID,
  MAJORS,
  MAX_BODY_BYTES,
  PROTOCOL,
  ProtocolError,
  TOKEN,
  fail,
  ok,
  parseAppend,
  parseContactInvite,
  parseCreate,
  parseMatch,
  parseSeatRequest,
  parseSince,
  parseSync,
  type Reply,
} from "./protocol";
import { clientKey, isRefusedPlainHttp, wideClientKey } from "./limits";
import { displayInviteCode, newInviteCode, newToken, normalizeInviteCode, sha256Hex } from "./secrets";

export { CorrespondenceGame, Heartbeat, Matchmaker, PublicLog };

/** How many fresh Invite Codes to try before giving up on a collision (40-bit codes: never in practice). */
const CODE_ATTEMPTS = 5;

// The main module exports only handlers and Durable Object classes: workerd refuses anything else.
/** The Public Log's sealing and the Matchmaker summary; every other trigger is the 5-minute Heartbeat. */
const DAILY_CRON = "5 0 * * *";

type Handler = (request: Request, env: Env, major: number, params: string[]) => Promise<Response>;

interface Route {
  pattern: RegExp;
  majors: readonly number[];
  methods: Record<string, { name: RouteName; handler: Handler }>;
}

const BOTH = [1, 2];
const V2 = [2];

const ROUTES: Route[] = [
  { pattern: /^\/games$/, majors: BOTH, methods: { POST: { name: "games_create", handler: createGame } } },
  { pattern: /^\/invites\/([^/]+)\/redeem$/, majors: BOTH, methods: { POST: { name: "invite_redeem", handler: redeemCode } } },
  { pattern: /^\/games\/([^/]+)\/join$/, majors: BOTH, methods: { POST: { name: "game_join", handler: redeemToken } } },
  { pattern: /^\/games\/([^/]+)\/invite$/, majors: BOTH, methods: { DELETE: { name: "invite_cancel", handler: cancelInvite } } },
  {
    pattern: /^\/games\/([^/]+)\/events$/,
    majors: BOTH,
    methods: { GET: { name: "events_read", handler: readEvents }, POST: { name: "events_append", handler: appendEvent } },
  },
  { pattern: /^\/games\/([^/]+)\/live$/, majors: BOTH, methods: { GET: { name: "live", handler: live } } },
  { pattern: /^\/sync$/, majors: BOTH, methods: { POST: { name: "sync", handler: sync } } },
  {
    pattern: /^\/match$/,
    majors: V2,
    methods: {
      POST: { name: "match_open", handler: openTicket },
      GET: { name: "match_read", handler: readTicket },
      DELETE: { name: "match_cancel", handler: cancelTicket },
    },
  },
  {
    pattern: /^\/contact-invites\/([^/]+)$/,
    majors: V2,
    methods: {
      PUT: { name: "contact_invite_open", handler: openContactInvite },
      GET: { name: "contact_invite_read", handler: readContactInvite },
      DELETE: { name: "contact_invite_cancel", handler: cancelContactInvite },
    },
  },
  {
    pattern: /^\/contact-invites\/([^/]+)\/redeem$/,
    majors: V2,
    methods: { POST: { name: "contact_invite_redeem", handler: redeemContactInvite } },
  },
  { pattern: /^\/log$/, majors: V2, methods: { GET: { name: "log_index", handler: logIndex } } },
  { pattern: /^\/log\/([^/]+)$/, majors: V2, methods: { GET: { name: "log_day", handler: logDay } } },
];

/** What a request is counted as in Analytics Engine; route() fills it in as it routes. */
interface Counted {
  major: RequestMajor;
  route: RouteName;
}

export default {
  async fetch(request, env): Promise<Response> {
    const counted: Counted = { major: "-", route: "unknown" };
    let response: Response;
    try {
      response = await route(request, env, counted);
    } catch (e) {
      if (!(e instanceof ProtocolError)) {
        recordRequest(env, counted.major, counted.route, 500);
        throw e;
      }
      response = respond(e.reply);
    }
    recordRequest(env, counted.major, counted.route, response.status);
    return response;
  },

  async scheduled(controller, env): Promise<void> {
    // The day's work is named by the trigger's own time; a beat must say when it ran, or a late
    // trigger would hide a gap.
    if (controller.cron === DAILY_CRON) await daily(env, controller.scheduledTime);
    else await heartbeat(env, Date.now());
  },
} satisfies ExportedHandler<Env>;

/** Every 5 minutes: a beat, and the Public Log's first day if it has none yet (PV31). */
async function heartbeat(env: Env, now: number): Promise<void> {
  await Promise.all([env.HEARTBEAT.getByName("heartbeat").beat(now), env.PUBLIC_LOG.getByName("log").open(now)]);
}

/** 00:05 UTC: seal the Public Log up to yesterday, and write yesterday's Matchmaker summary. */
async function daily(env: Env, now: number): Promise<void> {
  const [sealed, summary] = await Promise.allSettled([
    env.PUBLIC_LOG.getByName("log").seal(now),
    env.MATCHMAKER.getByName("matchmaker").summarize(utcDay(now - DAY_MS)),
  ]);
  if (sealed.status === "fulfilled") for (const _ of sealed.value) recordEvent(env, "log_day_sealed");
  for (const settled of [sealed, summary]) if (settled.status === "rejected") throw settled.reason;
}

async function route(request: Request, env: Env, counted: Counted): Promise<Response> {
  const url = new URL(request.url);
  // Refused, never redirected: a client that sent a secret in the clear has already sent it, and a
  // redirected POST can come back as a GET (L3). A 426 must name the protocol to switch to (RFC 9110
  // 15.5.22). `TLS/1.0, HTTP/1.1` is RFC 2817's own example for switching to TLS, and TLS/1.0 its
  // registered token; no client is expected to upgrade in place, the message says to use HTTPS.
  if (isRefusedPlainHttp(url)) {
    return respond(fail("upgrade_required", `Use HTTPS: https://${url.host}${url.pathname}`), {
      Upgrade: "TLS/1.0, HTTP/1.1",
      Connection: "Upgrade",
    });
  }
  const { pathname } = url;
  if (pathname === "/health") {
    counted.route = "health";
    if (request.method !== "GET") return respond(fail("method_not_allowed", "Use GET"));
    return Response.json({ status: "ok", protocol: PROTOCOL, majors: MAJORS, commit: env.RELAY_COMMIT || "unknown" });
  }
  const versioned = /^\/v(\d+)(\/.*)$/.exec(pathname);
  if (!versioned) return page(request, env, counted);
  const major = Number(versioned[1]);
  if (!MAJORS.includes(major)) {
    return respond(
      fail("unsupported_version", `This Relay serves majors ${MAJORS.join(", ")}; got ${major}`, { majors: [...MAJORS] }),
    );
  }
  counted.major = `v${major}` as RequestMajor;
  const rest = versioned[2]!;
  for (const { pattern, majors, methods } of ROUTES) {
    const match = majors.includes(major) ? pattern.exec(rest) : null;
    if (!match) continue;
    const method = methods[request.method];
    if (!method) return respond(fail("method_not_allowed", `Use ${Object.keys(methods).join(" or ")}`));
    counted.route = method.name;
    let params: string[];
    try {
      params = match.slice(1).map(decodeURIComponent);
    } catch {
      return respond(fail("bad_request", "The path has a malformed percent-escape"));
    }
    return method.handler(request, env, major, params);
  }
  return respond(fail("not_found", `No endpoint ${pathname}`));
}

/** The public page and its files, from Workers static assets; anything else outside the API is not_found JSON. */
async function page(request: Request, env: Env, counted: Counted): Promise<Response> {
  const notFound = () => respond(fail("not_found", `No endpoint ${new URL(request.url).pathname}`));
  if (request.method !== "GET" && request.method !== "HEAD") return notFound();
  const asset = await env.ASSETS.fetch(request);
  if (asset.status === 404) return notFound();
  counted.route = "page";
  // The page's whole policy, plus frame-ancestors, which a meta tag can't set.
  const served = new Response(asset.body, asset);
  served.headers.set("Content-Security-Policy", PAGE_CSP);
  served.headers.set("X-Frame-Options", "DENY");
  served.headers.set("Referrer-Policy", "no-referrer");
  return served;
}

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The JSON body, at most MAX_BODY_BYTES (R5). Content-Length is checked first, and the bytes are
 * counted as they are read, because a chunked body has no Content-Length.
 */
async function body(request: Request): Promise<unknown> {
  const tooLarge = () => new ProtocolError(fail("body_too_large", `A request body is at most ${MAX_BODY_BYTES} bytes`));
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ProtocolError(fail("bad_request", "The body must be JSON"));
  }
}

function gameStub(env: Env, gameId: string): DurableObjectStub<CorrespondenceGame> {
  const notFound = new ProtocolError(fail("game_not_found", "No such Game"));
  if (!GAME_ID.test(gameId)) throw notFound;
  try {
    return env.GAME.get(env.GAME.idFromString(gameId));
  } catch {
    throw notFound;
  }
}

async function bearerHash(request: Request): Promise<string> {
  const secret = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!secret) throw new ProtocolError(fail("bad_seat_secret", "Send the seat secret as Authorization: Bearer <secret>"));
  return sha256Hex(secret);
}

/** Adds the secrets (known only here, never stored) to a successful Durable Object reply. */
function withSecrets(reply: Reply, secrets: Record<string, string>): Response {
  if (reply.status >= 300) return respond(reply);
  return respond({ status: reply.status, body: { ...(reply.body as object), ...secrets } });
}

/**
 * Counts one request against [perClient] under its client's key (L1), then against [wide] under its
 * /48 (L5). Null when both let it go on, else the `429 rate_limited` reply, with Retry-After set to
 * the limiters' 60-second period. The narrow limit goes first, so a request it refuses is not also
 * charged to the /48: one busy /64 spends at most its own 10 of its /48's 100 a minute.
 */
async function limited(request: Request, perClient: RateLimit, wide: RateLimit, what: string): Promise<Response | null> {
  const address = request.headers.get("CF-Connecting-IP");
  const passed =
    (await perClient.limit({ key: clientKey(address) })).success && (await wide.limit({ key: wideClientKey(address) })).success;
  if (passed) return null;
  return respond(fail("rate_limited", `Too many ${what}; wait a minute`), { "Retry-After": "60" });
}

async function createGame(request: Request, env: Env, major: number): Promise<Response> {
  // Counted before the body is read, like a redemption (L2, L5).
  const refused = await limited(request, env.CREATE_LIMITER, env.CREATE_WIDE_LIMITER, "Games created");
  if (refused) return refused;
  const req = parseCreate(await body(request), major);
  const seatSecret = newToken();
  const seatHash = await sha256Hex(seatSecret);
  if (req.invite === "token") {
    const joinToken = newToken();
    const stub = env.GAME.get(env.GAME.newUniqueId());
    const reply = await stub.create(req, seatHash, await sha256Hex(joinToken));
    return withSecrets(reply!, { seatSecret, joinToken });
  }
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = newInviteCode();
    const stub = env.GAME.getByName(`invite:${code}`);
    const reply = await stub.create(req, seatHash, await sha256Hex(code));
    if (reply) return withSecrets(reply, { seatSecret, inviteCode: displayInviteCode(code) });
  }
  throw new Error("no free Invite Code after several attempts");
}

async function redeemCode(request: Request, env: Env, major: number, [rawCode]: string[]): Promise<Response> {
  // Counted before the code is read, so malformed guesses cost the same as wrong ones (F11, L5).
  const refused = await limited(request, env.REDEEM_LIMITER, env.REDEEM_WIDE_LIMITER, "invite redemptions");
  if (refused) return refused;
  const req = parseSeatRequest(await body(request), major, false);
  const code = normalizeInviteCode(rawCode!);
  if (!code) return respond(fail("bad_request", "An Invite Code is 8 characters, such as ABCD-EFGH"));
  const stub = env.GAME.getByName(`invite:${code}`);
  return respond(await stub.redeem(req.v, await sha256Hex(code), await sha256Hex(req.seatSecret)));
}

async function redeemToken(request: Request, env: Env, major: number, [gameId]: string[]): Promise<Response> {
  const req = parseSeatRequest(await body(request), major, true);
  const stub = gameStub(env, gameId!);
  return respond(await stub.redeem(req.v, await sha256Hex(req.joinToken!), await sha256Hex(req.seatSecret)));
}

async function cancelInvite(request: Request, env: Env, major: number, [gameId]: string[]): Promise<Response> {
  const secretHash = await bearerHash(request);
  return respond(await gameStub(env, gameId!).cancel(secretHash, major));
}

async function readEvents(request: Request, env: Env, major: number, [gameId]: string[]): Promise<Response> {
  const since = parseSince(new URL(request.url).searchParams.get("since"));
  const secretHash = await bearerHash(request);
  return respond(await gameStub(env, gameId!).read(secretHash, since, major));
}

async function appendEvent(request: Request, env: Env, major: number, [gameId]: string[]): Promise<Response> {
  const secretHash = await bearerHash(request);
  const entry = parseAppend(await body(request), major);
  return respond(await gameStub(env, gameId!).append(secretHash, entry));
}

async function live(request: Request, env: Env, major: number, [gameId]: string[]): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return respond(fail("upgrade_required", "This endpoint is a WebSocket"), { Upgrade: "websocket", Connection: "Upgrade" });
  }
  const stub = gameStub(env, gameId!);
  const headers = new Headers(request.headers);
  headers.set(MAJOR_HEADER, String(major));
  return stub.fetch(new Request(request, { headers }));
}

async function sync(request: Request, env: Env, major: number): Promise<Response> {
  const items = parseSync(await body(request), major);
  const results = await Promise.all(
    items.map(async ({ gameId, seatSecret, since }) => {
      let reply: Reply;
      try {
        reply = await gameStub(env, gameId).read(await sha256Hex(seatSecret), since, major);
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        reply = e.reply;
      }
      return reply.status === 200
        ? { gameId, ok: true, game: reply.body }
        : { gameId, ok: false, ...(reply.body as object) };
    }),
  );
  return Response.json({ results });
}

// ---- v2: Find an opponent -------------------------------------------------------------------

const matchmaker = (env: Env) => env.MATCHMAKER.getByName("matchmaker");

async function openTicket(request: Request, env: Env, major: number): Promise<Response> {
  const refused = await limited(request, env.MATCH_LIMITER, env.MATCH_WIDE_LIMITER, "matchmaking requests");
  if (refused) return refused;
  const req = parseMatch(await body(request), major);
  const key = clientKey(request.headers.get("CF-Connecting-IP"));
  const reply: Reply = await matchmaker(env).enter(req.v, await sha256Hex(req.seatSecret), req.timeControl, key);
  return respond(reply, reply.status === 429 ? { "Retry-After": "60" } : {});
}

/** A Ticket's bearer: the seat secret the phone chose, 43 base64url characters, hashed. */
async function ticketHash(request: Request): Promise<string> {
  const secret = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!secret || !TOKEN.test(secret)) {
    throw new ProtocolError(fail("bad_seat_secret", "Send the Ticket's seat secret as Authorization: Bearer <secret>"));
  }
  return sha256Hex(secret);
}

async function readTicket(request: Request, env: Env): Promise<Response> {
  return respond(await matchmaker(env).status(await ticketHash(request)));
}

async function cancelTicket(request: Request, env: Env): Promise<Response> {
  return respond(await matchmaker(env).cancel(await ticketHash(request)));
}

// ---- v2: Contact Invites ----------------------------------------------------------------------

function contactInvite(env: Env, id: string): DurableObjectStub<CorrespondenceGame> {
  if (!CONTACT_INVITE_ID.test(id)) throw new ProtocolError(fail("bad_request", "A Contact Invite id is 64 lowercase hex characters"));
  return env.GAME.getByName(`contact:${id}`);
}

async function openContactInvite(request: Request, env: Env, major: number, [id]: string[]): Promise<Response> {
  const refused = await limited(request, env.CREATE_LIMITER, env.CREATE_WIDE_LIMITER, "Games created");
  if (refused) return refused;
  const stub = contactInvite(env, id!);
  const req = parseContactInvite(await body(request), major);
  return respond(await stub.createContact(req, await sha256Hex(req.seatSecret), await sha256Hex(id!)));
}

async function readContactInvite(_request: Request, env: Env, _major: number, [id]: string[]): Promise<Response> {
  return respond(await contactInvite(env, id!).inviteInfo(await sha256Hex(id!)));
}

async function redeemContactInvite(request: Request, env: Env, major: number, [id]: string[]): Promise<Response> {
  const stub = contactInvite(env, id!);
  const req = parseSeatRequest(await body(request), major, false);
  return respond(await stub.redeem(req.v, await sha256Hex(id!), await sha256Hex(req.seatSecret)));
}

async function cancelContactInvite(request: Request, env: Env, major: number, [id]: string[]): Promise<Response> {
  const stub = contactInvite(env, id!);
  return respond(await stub.cancel(await bearerHash(request), major));
}

// ---- v2: the Public Log ----------------------------------------------------------------------

const CACHED = { "Cache-Control": "public, max-age=300" };

async function logIndex(_request: Request, env: Env): Promise<Response> {
  return respond(ok(await env.PUBLIC_LOG.getByName("log").index()), CACHED);
}

async function logDay(_request: Request, env: Env, _major: number, [day]: string[]): Promise<Response> {
  const served = /^\d{4}-\d{2}-\d{2}$/.test(day!) ? await env.PUBLIC_LOG.getByName("log").day(day!) : null;
  if (!served) return respond(fail("not_found", `No sealed log day ${day}`));
  return respond(ok(served), CACHED);
}
