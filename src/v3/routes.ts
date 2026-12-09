// The v3 routes ("Request shapes (v3)"): each reads its ids from the body, then calls what its v2
// request calls. The ids keep the formats, and the errors, that v2 gave them in the path.

import { openLiveTicket, sealLiveTicket } from "../address-key";
import { clientWord } from "../analytics";
import { community, matchmakerOf, publicLogOf } from "../community";
import { forwardLive } from "../forward";
import { respond } from "../game";
import { gameStub } from "../http";
import * as ops from "../ops";
import {
  CONTACT_INVITE_ID,
  GAME_ID,
  ProtocolError,
  bad,
  fail,
  ok,
  parseAppend,
  parseContactInvite,
  parseCreate,
  parseMatch,
  parseSeatRequest,
  parseSwitch,
  parseSync,
  type Reply,
} from "../protocol";
import { parseLiveProtocols } from "../live-ticket";
import { cachedLogRead } from "../log-cache";
import { parseFind } from "../log-keys";
import { noteSecrets, publicKeys } from "../notes/keys";
import { matchWithNote, parseNote, sendAnswer } from "../notes/match";
import { notesOf } from "../notes/store";
import { normalizeInviteCode, sha256Hex } from "../secrets";
import type { NamesOf } from "../wire";
import { v3Route, type V3Context, type V3Route } from "./pipeline";

const present = (o: Record<string, unknown>, field: string): unknown => o[field] ?? bad(`Send "${field}"`);

function gameIdOf(o: Record<string, unknown>): string {
  const id = present(o, "gameId");
  if (typeof id !== "string" || !GAME_ID.test(id)) throw new ProtocolError(fail("game_not_found", "No such Game"));
  return id;
}

function inviteCodeOf(o: Record<string, unknown>): string {
  const raw = present(o, "inviteCode");
  return (typeof raw === "string" && normalizeInviteCode(raw)) || bad("An Invite Code is 8 characters, such as ABCD-EFGH");
}

function contactIdOf(o: Record<string, unknown>): string {
  const id = present(o, "contactInviteId");
  if (typeof id !== "string" || !CONTACT_INVITE_ID.test(id)) bad("A Contact Invite id is 64 lowercase hex characters");
  return id as string;
}

/** A `day` or an `h` that can't name a sealed day's entry is the same 404 as one that names none. */
function logField(o: Record<string, unknown>, field: "day" | "h", format: RegExp): string {
  const value = present(o, field);
  if (typeof value !== "string" || !format.test(value)) throw new ProtocolError(fail("not_found", `No sealed log ${field} ${String(value)}`));
  return value;
}
const dayOf = (o: Record<string, unknown>) => logField(o, "day", /^\d{4}-\d{2}-\d{2}$/);
const hOf = (o: Record<string, unknown>) => logField(o, "h", /^[0-9a-f]{64}$/);

const contactStub = (env: Env, id: string) => env.GAME.getByName(`contact:${id}`);
const publicLog = (c: V3Context) => publicLogOf(c.env, community(c.request.url));
const matchmaker = (c: V3Context) => matchmakerOf(c.env, community(c.request.url));
const answer = async (reply: Promise<Reply>) => respond(await reply);

export const V3: Record<NamesOf<3>, V3Route> = {
  games_create: v3Route({
    limit: "create",
    body: true,
    parse: (o, d) => parseCreate(o, d),
    run: (c, req) => ops.createGame(c.env, req, 3),
  }),
  invite_redeem: v3Route({
    limit: "redeem",
    body: true,
    parse: (o, d) => ({ code: inviteCodeOf(o), ...parseSeatRequest(o, d, false) }),
    run: async (c, { code, v, seatSecret }) =>
      answer(c.env.GAME.getByName(`invite:${code}`).redeem(v, await sha256Hex(code), await sha256Hex(seatSecret))),
  }),
  game_cancel: v3Route({
    body: true,
    parse: (o) => gameIdOf(o),
    bearer: "seat",
    run: (c, gameId, seat) => answer(gameStub(c.env, gameId).cancelGame(seat!)),
  }),
  game_join: v3Route({
    body: true,
    parse: (o, d) => ({ gameId: gameIdOf(o), ...parseSeatRequest(o, d, true) }),
    run: async (c, { gameId, v, joinToken, seatSecret }) =>
      answer(gameStub(c.env, gameId).redeem(v, await sha256Hex(joinToken!), await sha256Hex(seatSecret))),
  }),
  invite_cancel: v3Route({
    body: true,
    parse: (o) => gameIdOf(o),
    bearer: "seat",
    run: (c, gameId, seat) => answer(gameStub(c.env, gameId).cancel(seat!, 3)),
  }),
  sync: v3Route({
    body: true,
    parse: (o, d) => parseSync(o, d),
    run: (c, items) => ops.sync(c.env, items, 3, clientWord(c.request.headers.get("User-Agent"))),
  }),
  events_append: v3Route({
    body: true,
    version: "pin",
    parse: (o, d) => ({ gameId: gameIdOf(o), entry: parseAppend(o, d) }),
    bearer: "seat",
    run: (c, { gameId, entry }, seat) => answer(gameStub(c.env, gameId).append(seat!, entry, 3)),
  }),
  live_ticket: v3Route({
    body: true,
    parse: (o) => gameIdOf(o),
    bearer: "seat",
    run: async (c, gameId, seat) => {
      const checked: Reply = await gameStub(c.env, gameId).liveSeat(seat!);
      if (checked.status !== 200) return respond(checked);
      return Response.json(await sealLiveTicket(c.env, gameId, seat!));
    },
  }),
  live: v3Route({
    body: false,
    run: async ({ request, env }) => {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return respond(fail("upgrade_required", "This endpoint is a WebSocket"), { Upgrade: "websocket", Connection: "Upgrade" });
      }
      const ticket = parseLiveProtocols(request.headers.get("Sec-WebSocket-Protocol"));
      if (!ticket) return respond(fail("bad_request", 'Offer exactly "chessfax.v3" and "ticket.<ticket>" as the subprotocols'));
      const claims = await openLiveTicket(env, ticket);
      if (!claims) return respond(fail("bad_live_ticket", "The ticket is forged, expired or used; ask for a new one"));
      return forwardLive(request, gameStub(env, claims.gameId), claims.seatHash);
    },
  }),
  match_open: v3Route({
    limit: "match",
    body: true,
    parse: (o, d) => ({ ...parseMatch(o, d), note: parseNote(o.note, true) }),
    run: async (c, req) => {
      const seatHash = await sha256Hex(req.seatSecret);
      if (req.note !== null) {
        const noted = { ...req, seatHash, note: req.note, community: community(c.request.url) };
        return matchWithNote(notesOf(c.env), (at) => matchmakerOf(c.env, at), noted, c.keys!.client);
      }
      const reply: Reply = await matchmaker(c).enter(req.v, seatHash, req.timeControl, c.keys!.client);
      return respond(reply, reply.status === 429 ? { "Retry-After": "60" } : {});
    },
  }),
  match_read: v3Route({
    body: false,
    bearer: "ticket",
    run: (c, _none, ticket) => answer(matchmaker(c).status(ticket!, 3)),
  }),
  match_cancel: v3Route({
    body: true,
    bearer: "ticket",
    run: (c, _none, ticket) => answer(matchmaker(c).cancel(ticket!)),
  }),
  match_switch: v3Route({
    body: true,
    parse: (o, d) => parseSwitch(o, d),
    bearer: "ticket",
    run: (c, timeControl, ticket) => answer(matchmaker(c).switchTo(ticket!, timeControl, 3)),
  }),
  contact_invite_open: v3Route({
    limit: "create",
    body: true,
    parse: (o, d) => ({ id: contactIdOf(o), req: parseContactInvite(o, d) }),
    run: async (c, { id, req }) =>
      answer(contactStub(c.env, id).createContact(req, await sha256Hex(req.seatSecret), await sha256Hex(id), 3)),
  }),
  contact_invite_read: v3Route({
    body: true,
    parse: (o) => contactIdOf(o),
    run: async (c, id) => answer(contactStub(c.env, id).inviteInfo(await sha256Hex(id))),
  }),
  contact_invite_redeem: v3Route({
    body: true,
    parse: (o, d) => ({ id: contactIdOf(o), ...parseSeatRequest(o, d, false) }),
    run: async (c, { id, v, seatSecret }) => answer(contactStub(c.env, id).redeem(v, await sha256Hex(id), await sha256Hex(seatSecret))),
  }),
  log_index: v3Route({
    body: false,
    run: async (c) => respond(ok(await publicLog(c).index()), { "Cache-Control": "public, max-age=300" }),
  }),
  log_day: v3Route({
    body: true,
    parse: (o) => dayOf(o),
    run: (c, day) =>
      cachedLogRead(c.request.url, community(c.request.url), { kind: "day", day }, async () => {
        const served = await publicLog(c).day(day);
        return served ? ok(served) : fail("not_found", `No sealed log day ${day}`);
      }),
  }),
  log_entry: v3Route({
    limit: "log",
    body: true,
    parse: (o) => ({ day: dayOf(o), h: hOf(o) }),
    run: (c, { day, h }) =>
      cachedLogRead(c.request.url, community(c.request.url), { kind: "entry", day, h }, async () => {
        const proved = await publicLog(c).entry(day, h);
        return proved ? ok(proved) : fail("not_found", `No entry ${h} in a sealed log day ${day}`);
      }),
  }),
  find: v3Route({
    limit: "log",
    body: true,
    parse: (o) => parseFind(o),
    run: (c, q) => {
      const before = q.before ? `${q.before.day}:${q.before.h}` : undefined;
      return cachedLogRead(c.request.url, community(c.request.url), { kind: "find", ...q.by, before }, async () => ok(await publicLog(c).find(q)));
    },
  }),
  note_settle: v3Route({
    limit: "note",
    body: true,
    parse: (o) => parseNote(present(o, "note"), false)!,
    run: async (c, note) => sendAnswer(await notesOf(c.env).settle(note)),
  }),
  note_renew: v3Route({
    limit: "note",
    body: true,
    parse: (o) => parseNote(present(o, "note"), false)!,
    run: async (c, note) => sendAnswer(await notesOf(c.env).renew(note)),
  }),
  note_keys: v3Route({
    body: false,
    run: async ({ request, env }) => {
      if (request.body !== null && Number(request.headers.get("Content-Length") ?? "1") !== 0) {
        return respond(fail("bad_request", "GET /v3/note/keys takes no body"));
      }
      const { keyring } = await noteSecrets(env);
      return respond(ok({ keys: publicKeys(keyring, Math.floor(Date.now() / 86_400_000)) }), { "Cache-Control": "public, max-age=3600" });
    },
  }),
  contact_invite_cancel: v3Route({
    body: true,
    parse: (o) => contactIdOf(o),
    bearer: "seat",
    run: (c, id, seat) => answer(contactStub(c.env, id).cancel(seat!, 3)),
  }),
};
