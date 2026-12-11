// The wire protocol (protocol/protocol.md): constants, shapes, validation and errors. No chess here:
// the referee's rules are in src/rules/.
// Major 1 is frozen for the phones that speak it; major 2 adds typed Time Controls, losing on time,
// the Public Log, matchmaking and contacts. Major 3 changes only how requests are shaped (src/majors.ts).

import { PINS, type Dialect } from "./majors";

/** The highest version the Relay speaks. */
export const PROTOCOL = "3.6";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const INVITE_TTL_MS = 48 * HOUR_MS;
export const RETENTION_MS = 30 * DAY_MS;
/** The opponent counts as gone after this long without a ping (G3). */
export const PRESENCE_TIMEOUT_MS = 10_000;
export const MAX_SYNC_GAMES = 5;
export const MAX_ENTRIES = 2_000;
/** Request bodies larger than this get 413 body_too_large (R5). */
export const MAX_BODY_BYTES = 4_096;
/** WebSocket messages larger than this get an error (R5). */
export const MAX_WS_MESSAGE_BYTES = 256;
export const DAYS_PER_MOVE: readonly number[] = [1, 3, 7];
/** A matchmaking Ticket waits this long, and a matched one is kept this long for the waiting phone. */
export const TICKET_TTL_MS = 7 * DAY_MS;
export const MAX_OPEN_TICKETS = 1_000;

/** A Correspondence Time Control (C2). The `live` kind is reserved: the 2.0 Relay refuses it. */
export interface TimeControl {
  kind: "correspondence";
  days: number;
}

export type Result = "1-0" | "0-1" | "1/2-1/2";
export const RESULTS: readonly Result[] = ["1-0", "0-1", "1/2-1/2"];
export type EndReason = "final-move" | "resignation" | "agreement" | "time";

/** How a v2 Game's log closed: `side` resigned or ran out of time; `result` is the final Move's, or the stored `timeResult`'s. */
export interface Ended {
  reason: EndReason;
  side?: Side;
  result?: Result;
}

export type Side = "white" | "black";
export const SIDES: readonly Side[] = ["white", "black"];
export const opponentOf = (side: Side): Side => (side === "white" ? "black" : "white");
/** The side that plays Move number [ply] (ply 1 is White's first Move). */
export const sideOfPly = (ply: number): Side => (ply % 2 === 1 ? "white" : "black");

export const KINDS = [
  "move",
  "resign",
  "drawOffer",
  "drawAccept",
  "drawDecline",
  "claim",
  "rematchOffer",
  "rematchAccept",
  "rematchDecline",
] as const;
/** Major 2 drops `claim` (the Relay decides time) and adds `contactOffer` and `timeResult`. */
export const KINDS_V2 = [
  "move",
  "resign",
  "drawOffer",
  "drawAccept",
  "drawDecline",
  "rematchOffer",
  "rematchAccept",
  "rematchDecline",
  "contactOffer",
  "timeResult",
] as const;
export type Kind = (typeof KINDS)[number] | (typeof KINDS_V2)[number];
export const TERMINAL_KINDS: ReadonlySet<Kind> = new Set(["resign", "drawAccept", "claim"]);
export const REMATCH_KINDS: ReadonlySet<Kind> = new Set(["rematchOffer", "rematchAccept", "rematchDecline"]);
/** The only kinds refused once the log holds MAX_ENTRIES; the others are bounded by the log closing (R4). */
export const CAPPED_KINDS: ReadonlySet<Kind> = new Set(["move", "drawOffer", "drawDecline"]);
/** How long a v2 Game closed by time waits for a `timeResult` before the Public Log gets the projected Result (PV37). */
export const TIME_RESULT_WAIT_MS = 3 * DAY_MS;
/** v2 kinds accepted at or after the Deadline, and on a closed log (contactOffer) or only there (rematch). */
export const TIMELESS_KINDS: ReadonlySet<Kind> = new Set(["rematchOffer", "rematchAccept", "rematchDecline", "contactOffer"]);

export interface RematchRef {
  gameId: string;
  joinToken: string;
}

export interface Entry {
  v: string;
  gameId: string;
  seq: number;
  ply: number;
  side: Side;
  kind: Kind;
  uci?: string;
  /** Only on a `move` that ends the Game by the mover's rules core; closes the log (R2). */
  end?: true;
  hash: string;
  rematch?: RematchRef;
  /** v2: on a `move` with `end`, the mover's Result; on a `timeResult`, the Result of the loss on time. */
  result?: Result;
  /** v2, only on `contactOffer`: the sender's half, until both Seats have read past it. */
  contact?: string;
  /** v3.2, only on `contactOffer` and in place of `contact`: the sender's Contact key, until both Seats' reads' `since` pass it. */
  contactKey?: string;
  /** v2: set once the Relay has forgotten this entry's `contact` or `contactKey`. */
  contactForgotten?: true;
  serverTime: number;
}

/** What a phone sends to append: an Entry without the fields the Relay stamps. */
export type Append = Omit<Entry, "gameId" | "side" | "serverTime">;

export type InviteKind = "code" | "token" | "contact";

export interface CreateRequest {
  v: string;
  side: Side;
  daysPerMove: number;
  /** v2 only; v1 Games have none. */
  timeControl?: TimeControl;
  invite: InviteKind;
}

export type ErrorCode =
  | "bad_request"
  | "unsupported_version"
  | "bad_seat_secret"
  | "not_your_turn"
  | "not_found"
  | "game_not_found"
  | "invite_not_found"
  | "method_not_allowed"
  | "version_mismatch"
  | "invite_used"
  | "invite_redeemed"
  | "game_not_started"
  | "seq_conflict"
  | "game_closed"
  | "rematch_already_offered"
  | "no_rematch_offer"
  | "rematch_answered"
  | "claim_too_early"
  | "draw_already_offered"
  | "no_draw_offer"
  | "game_not_over"
  | "log_full"
  | "body_too_large"
  | "upgrade_required"
  | "rate_limited"
  | "unsupported_time_control"
  | "time_up"
  | "contact_already_offered"
  | "ticket_not_found"
  | "ticket_matched"
  | "no_ticket_waiting"
  | "matchmaker_full"
  | "bad_live_ticket"
  | "illegal_move"
  | "wrong_result"
  | "wrong_hash"
  | "bad_note"
  | "note_expired"
  | "note_spent"
  | "note_full"
  | "note_overdue"
  | "move_played"
  | "cancel_not_allowed"
  | "cancel_too_early";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unsupported_version: 400,
  bad_seat_secret: 401,
  not_your_turn: 403,
  not_found: 404,
  game_not_found: 404,
  invite_not_found: 404,
  method_not_allowed: 405,
  version_mismatch: 409,
  invite_used: 409,
  invite_redeemed: 409,
  game_not_started: 409,
  seq_conflict: 409,
  game_closed: 409,
  rematch_already_offered: 409,
  no_rematch_offer: 409,
  rematch_answered: 409,
  claim_too_early: 409,
  draw_already_offered: 409,
  no_draw_offer: 409,
  game_not_over: 409,
  log_full: 409,
  body_too_large: 413,
  upgrade_required: 426,
  rate_limited: 429,
  unsupported_time_control: 400,
  time_up: 409,
  contact_already_offered: 409,
  ticket_not_found: 404,
  ticket_matched: 409,
  no_ticket_waiting: 409,
  matchmaker_full: 429,
  bad_live_ticket: 401,
  illegal_move: 422,
  wrong_result: 422,
  wrong_hash: 422,
  bad_note: 401,
  note_expired: 409,
  note_spent: 409,
  note_full: 409,
  note_overdue: 409,
  move_played: 409,
  cancel_not_allowed: 403,
  cancel_too_early: 409,
};

/** Every error code the protocol names: the closed list an error word is drawn from (src/analytics.ts). */
export const ERROR_CODES = Object.keys(STATUS) as readonly ErrorCode[];

/** An HTTP status and a JSON body: what every Relay operation returns, over RPC or HTTP. */
export interface Reply {
  status: number;
  body: unknown;
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string } & Record<string, unknown>;
}

export const ok = (body: unknown, status = 200): Reply => ({ status, body });

export const fail = (code: ErrorCode, message: string, extra: Record<string, unknown> = {}): Reply => ({
  status: STATUS[code],
  body: { error: { code, message, ...extra } } satisfies ErrorBody,
});

/** Thrown by validators; turned into a Reply at the boundary. */
export class ProtocolError extends Error {
  constructor(readonly reply: Reply) {
    super((reply.body as ErrorBody).error.message);
  }
}

export const bad = (message: string): never => {
  throw new ProtocolError(fail("bad_request", message));
};

export const majorOf = (v: string): number => Number(v.split(".")[0]);

/**
 * Checks `v` is major.minor and returns it. A request's `v` ([as] "request") names a served major, the
 * request's own: under /v1/ and /v2/ any other is `unsupported_version`; under /v3/ a served major other
 * than 3 is `bad_request`. An append's `v` under /v3/ ([as] "pin") names the Game's pin, any of PINS.
 */
export function checkVersion(v: unknown, d: Dialect, as: "request" | "pin" = "request"): string {
  if (typeof v !== "string" || !/^\d{1,4}\.\d{1,4}$/.test(v)) bad('"v" must be "major.minor", such as "1.0"');
  const version = v as string;
  const major = majorOf(version);
  const known = as === "pin" ? PINS.includes(major as 1) : d.served.has(major);
  if (!known || (as === "request" && major !== d.major && d.major !== 3)) {
    throw new ProtocolError(
      fail("unsupported_version", `This Relay serves majors ${d.served.list.join(", ")}; got ${version}`, {
        majors: [...d.served.list],
      }),
    );
  }
  if (as === "request" && major !== d.major) bad(`A /v3/ request carries "v" of major 3, such as "3.0"; got ${version}`);
  return version;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export function asObject(x: unknown): Record<string, unknown> {
  if (!isObject(x)) bad("The body must be a JSON object");
  return x as Record<string, unknown>;
}

const HASH = /^[0-9a-f]{64}$/;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
/** Seat secrets and join tokens: 32 bytes of unpadded base64url. */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** A Durable Object id as the Worker hands it out. */
export const GAME_ID = /^[0-9a-f]{64}$/;
/**
 * A Contact key (v3.2): 65 bytes, 0x04 then X and Y, as 87 unpadded base64url characters in the one
 * canonical encoding. 0x04 makes the first character "B" and the second's top two bits zero (A to P);
 * the last character carries 2 bits of padding, which must be zero. Its form only: no curve arithmetic.
 */
export const CONTACT_KEY = /^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/;

const isCount = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/**
 * A create. Its `v` is the new Game's pin: the request's own under /v1/ and /v2/; under /v3/, `gameV`
 * ("2.0" or "3.0") or else the default pin, read with v2's fields ("Versions in v3").
 */
export function parseCreate(body: unknown, d: Dialect): CreateRequest {
  const o = asObject(body);
  let v = checkVersion(o.v, d);
  if (d.major === 3) {
    if (o.gameV !== undefined && o.gameV !== "2.0" && o.gameV !== "3.0") bad('"gameV" is "2.0" or "3.0", or absent for the default pin');
    v = (o.gameV as string | undefined) ?? d.served.defaultPin;
  }
  if (!SIDES.includes(o.side as Side)) bad('"side" must be "white" or "black"');
  if (d.major >= 2) {
    const timeControl = parseTimeControl(o.timeControl);
    const invite = o.invite ?? "code";
    if (invite !== "code" && invite !== "token") bad('"invite" must be "code" or "token"');
    return { v, side: o.side as Side, daysPerMove: timeControl.days, timeControl, invite: invite as InviteKind };
  }
  if (!DAYS_PER_MOVE.includes(o.daysPerMove as number)) bad(`"daysPerMove" must be one of ${DAYS_PER_MOVE.join(", ")}`);
  const invite = o.invite ?? "code";
  if (invite !== "code" && invite !== "token") bad('"invite" must be "code" or "token"');
  return { v, side: o.side as Side, daysPerMove: o.daysPerMove as number, invite: invite as InviteKind };
}

/**
 * A v2 `timeControl`, rebuilt in canonical key order. A kind other than `correspondence` (the
 * reserved `live` included) is `unsupported_time_control`, so a newer phone learns this Relay can't
 * hold it; a malformed one is `bad_request`.
 */
export function parseTimeControl(x: unknown): TimeControl {
  if (!isObject(x) || typeof x.kind !== "string") bad('"timeControl" must be { "kind": "correspondence", "days": 1, 3 or 7 }');
  const o = x as Record<string, unknown>;
  if (o.kind !== "correspondence") {
    throw new ProtocolError(fail("unsupported_time_control", `This Relay holds only correspondence Games; got ${String(o.kind)}`));
  }
  if (!DAYS_PER_MOVE.includes(o.days as number)) bad(`"timeControl.days" must be one of ${DAYS_PER_MOVE.join(", ")}`);
  return { kind: "correspondence", days: o.days as number };
}

/** The canonical JSON of a Time Control: `kind`, then its own fields. Matchmaking pairs on it. */
export const timeControlKey = (tc: TimeControl): string => JSON.stringify({ kind: tc.kind, days: tc.days });

/** An append, read by the rules of its `v`: the path's major under /v1/ and /v2/, the Game's pin under /v3/. */
export function parseAppend(body: unknown, d: Dialect): Append {
  const o = asObject(body);
  const v = checkVersion(o.v, d, d.major === 3 ? "pin" : "request");
  const rules = majorOf(v);
  if (!isCount(o.seq) || o.seq < 1) bad('"seq" must be an integer >= 1');
  if (!isCount(o.ply)) bad('"ply" must be an integer >= 0');
  const kinds: readonly Kind[] = rules >= 2 ? KINDS_V2 : KINDS;
  if (!kinds.includes(o.kind as Kind)) bad(`"kind" must be one of ${kinds.join(", ")}`);
  const kind = o.kind as Kind;
  if (typeof o.hash !== "string" || !HASH.test(o.hash)) bad('"hash" must be 64 lowercase hex characters');
  const entry: Append = { v, seq: o.seq as number, ply: o.ply as number, kind, hash: o.hash as string };
  if (kind === "move") {
    if (typeof o.uci !== "string" || !UCI.test(o.uci)) bad('A "move" needs "uci", such as "e2e4" or "e7e8q"');
    entry.uci = o.uci as string;
    if (o.end !== undefined) {
      if (o.end !== true) bad('"end" is either true or absent');
      entry.end = true;
    }
  } else if (o.uci !== undefined || o.end !== undefined) {
    bad('Only a "move" carries "uci" or "end"');
  }
  if (kind === "rematchOffer") {
    const r = o.rematch;
    if (!isObject(r) || typeof r.gameId !== "string" || !GAME_ID.test(r.gameId) || typeof r.joinToken !== "string" || !TOKEN.test(r.joinToken)) {
      bad('A "rematchOffer" needs "rematch": { "gameId", "joinToken" } from creating the new Game');
    }
    const ref = r as Record<string, string>;
    entry.rematch = { gameId: ref.gameId!, joinToken: ref.joinToken! };
  } else if (o.rematch !== undefined) {
    bad('Only a "rematchOffer" carries "rematch"');
  }
  if (rules >= 2) parseV2Fields(o, entry);
  return entry;
}

/**
 * The v2 fields of an append: `result` on an ending Move or a `timeResult`, and on a contactOffer
 * exactly one of `contact` (v2's half) and `contactKey` (v3.2). Which Result a `timeResult` may carry
 * depends on who ran out: the Game checks it.
 */
function parseV2Fields(o: Record<string, unknown>, entry: Append): void {
  if (entry.kind === "move" && entry.end) {
    const win: Result = sideOfPly(entry.ply) === "white" ? "1-0" : "0-1";
    if (o.result !== win && o.result !== "1/2-1/2") {
      bad(`A "move" with "end" carries "result": "${win}" (a win for the mover) or "1/2-1/2"`);
    }
    entry.result = o.result as Result;
  } else if (entry.kind === "timeResult") {
    if (!RESULTS.includes(o.result as Result)) bad('A "timeResult" carries "result": "1-0", "0-1" or "1/2-1/2"');
    entry.result = o.result as Result;
  } else if (o.result !== undefined) {
    bad('Only a "move" with "end" or a "timeResult" carries "result"');
  }
  if (entry.kind === "contactOffer") {
    if ((o.contact === undefined) === (o.contactKey === undefined)) bad('A "contactOffer" carries exactly one of "contact" and "contactKey"');
    if (o.contactKey !== undefined) {
      if (typeof o.contactKey !== "string" || !CONTACT_KEY.test(o.contactKey)) {
        bad('"contactKey" is a P-256 public key, 0x04 then X and Y, as 87 base64url characters');
      }
      entry.contactKey = o.contactKey as string;
    } else {
      if (typeof o.contact !== "string" || !TOKEN.test(o.contact)) bad('A "contactOffer" needs "contact": 43 base64url characters');
      entry.contact = o.contact as string;
    }
  } else if (o.contact !== undefined || o.contactKey !== undefined) {
    bad('Only a "contactOffer" carries "contact" or "contactKey"');
  }
}

/**
 * The body of a redeem (`{ v, seatSecret }`) or a join (`{ v, seatSecret, joinToken }`) (W9): the
 * phone chooses its own seat secret, so a retry after a lost response takes the same Seat again.
 */
export function parseSeatRequest(body: unknown, d: Dialect, withJoinToken: boolean): { v: string; seatSecret: string; joinToken?: string } {
  const o = asObject(body);
  const v = checkVersion(o.v, d);
  if (typeof o.seatSecret !== "string" || !TOKEN.test(o.seatSecret)) {
    bad('Send "seatSecret": 32 random bytes the phone chose, as 43 base64url characters');
  }
  if (!withJoinToken) return { v, seatSecret: o.seatSecret as string };
  // Only a 43-character token: an Invite Code must not redeem at /join, around the rate limit (F11).
  if (typeof o.joinToken !== "string" || !TOKEN.test(o.joinToken)) bad('Send "joinToken", 43 base64url characters');
  return { v, seatSecret: o.seatSecret as string, joinToken: o.joinToken as string };
}

export interface SyncItem {
  gameId: string;
  seatSecret: string;
  since: number;
}

export function parseSync(body: unknown, d: Dialect): SyncItem[] {
  const o = asObject(body);
  checkVersion(o.v, d);
  const games = o.games;
  if (!Array.isArray(games) || games.length < 1 || games.length > MAX_SYNC_GAMES) {
    bad(`"games" must list 1 to ${MAX_SYNC_GAMES} games`);
  }
  return (games as unknown[]).map((g) => {
    const item = asObject(g);
    if (typeof item.gameId !== "string") bad('Each game needs "gameId"');
    if (typeof item.seatSecret !== "string" || !TOKEN.test(item.seatSecret)) {
      bad('Each game needs "seatSecret", 43 base64url characters');
    }
    const since = item.since ?? 0;
    if (!isCount(since)) bad('"since" must be an integer >= 0');
    return { gameId: item.gameId as string, seatSecret: item.seatSecret as string, since: since as number };
  });
}

export function parseSince(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  if (!/^\d{1,9}$/.test(raw)) bad('"since" must be an integer >= 0');
  return Number(raw);
}

/** `POST /v2/match`: Find an opponent. */
export function parseMatch(body: unknown, d: Dialect): { v: string; timeControl: TimeControl; seatSecret: string } {
  const o = asObject(body);
  const v = checkVersion(o.v, d);
  const timeControl = parseTimeControl(o.timeControl);
  return { v, timeControl, seatSecret: parseSeatSecret(o.seatSecret) };
}

/** `POST /v2/match/switch` (2.1): the Time Control to switch a waiting Ticket to. */
export function parseSwitch(body: unknown, d: Dialect): TimeControl {
  const o = asObject(body);
  checkVersion(o.v, d);
  return parseTimeControl(o.timeControl);
}

/**
 * `PUT /v2/contact-invites/{id}`: the creator chooses its own seat secret, so a retry is idempotent.
 * Under /v3/ its Game gets the default pin.
 */
export function parseContactInvite(body: unknown, d: Dialect): CreateRequest & { seatSecret: string } {
  const o = asObject(body);
  const requested = checkVersion(o.v, d);
  const v = d.major === 3 ? d.served.defaultPin : requested;
  if (!SIDES.includes(o.side as Side)) bad('"side" must be "white" or "black"');
  const timeControl = parseTimeControl(o.timeControl);
  const seatSecret = parseSeatSecret(o.seatSecret);
  return { v, side: o.side as Side, daysPerMove: timeControl.days, timeControl, invite: "contact", seatSecret };
}

function parseSeatSecret(x: unknown): string {
  if (typeof x !== "string" || !TOKEN.test(x)) bad('Send "seatSecret": 32 random bytes the phone chose, as 43 base64url characters');
  return x as string;
}

/** A Contact Invite's id: 64 lowercase hex characters, derived by both phones from their contact secret. */
export const CONTACT_INVITE_ID = /^[0-9a-f]{64}$/;
