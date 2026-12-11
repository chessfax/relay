// Counts written to Workers Analytics Engine (binding ANALYTICS). Every blob here is a fixed word, a
// route name, a status class, an error word, a client word, a Time Control word, a wait bucket or a
// UTC day: never an address, a Seat, a Game, a Ticket, a contact, a time stamp, an error message or
// a client's own text (decision log PV64, PV85).
// A write that fails is dropped, never surfaced: counting must not cost a phone its request.
//
// The columns of each kind of point. A request point and a refusal point share blob1, blob2, blob4
// and blob5, so one query counts both by error word and client word. Points written before PV64 have
// only blob1 to blob3; their blob4 and blob5 read as ''.
//
// | kind       | index1         | blob1          | blob2 | blob3        | blob4      | blob5       | double1 |
// | request    | route          | major          | route | status class | error word | client word | 1       |
// | refusal    | "refusal"      | major          | route | refusal kind | error word | client word | 1       |
// | event      | event          | event          |       |              |            |             | 1       |
// | match      | event          | event          | tc    |              |            |             | 1       |
// | ticket end | "ticket_ended" | "ticket_ended" | tc    | outcome      | wait       |             | 1       |
//
// A match point is match_waiting, match_paired or match_switched; its blob2 is the Time Control
// word of the Ticket opened (match_waiting) or of the Game paired. A ticket end point is written once per
// Ticket, when it stops waiting: its Time Control word is the one it was opened with. Match points
// written before PV85 have no blob2; it reads as ''.
//
// The matchmaker_daily and seat_major points are described on their functions below.

import { ERROR_CODES, type EndReason, type ErrorCode, type TimeControl } from "./protocol";
import type { NoteRefusal } from "./notes/store";
import type { RefusalCode } from "./rules";
import type { RouteName } from "./wire";

export type RequestMajor = "v1" | "v2" | "v3" | "-";

/** A refused request's error code from the protocol's list; "other" for any other code; "-" for no error. */
export type ErrorWord = ErrorCode | "other" | "-";

/**
 * The client's version from its User-Agent: `chess-<x.y.z>` for Chess for the Light Phone III once it
 * names its version, `chess-unversioned` for the releases before that (okhttp's own User-Agent, up to
 * 0.7.6 at least), `other` for anything else.
 */
export type ClientWord = `chess-${number}.${number}.${number}` | "chess-unversioned" | "other";

/** What a refusal point counts: one Game's `ok:false` in a sync answer, or a live socket's error frame. */
export type RefusalKind = "game" | "frame";

const CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/** [code] as an error word: only a code the protocol names is kept. */
export const errorWord = (code: unknown): ErrorWord =>
  typeof code === "string" && CODES.has(code) ? (code as ErrorCode) : "other";

/** At most three digits each, so a client word is bounded; whatever follows the first space is dropped. */
const CHESS_UA = /^Chess\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?: |$)/;
const MAX_USER_AGENT = 256;

/** [userAgent] as a client word. Nothing a client sends reaches the dataset except three small numbers. */
export function clientWord(userAgent: string | null): ClientWord {
  if (!userAgent || userAgent.length > MAX_USER_AGENT) return "other";
  const chess = CHESS_UA.exec(userAgent);
  if (chess) return `chess-${Number(chess[1])}.${Number(chess[2])}.${Number(chess[3])}`;
  return userAgent.startsWith("okhttp/") ? "chess-unversioned" : "other";
}

export type { RouteName };

/** A Time Control as a fixed word: `corr-<days>d` for the days the protocol allows, `other` for anything else. */
export type TimeControlWord = "corr-1d" | "corr-3d" | "corr-7d" | "other";

const TC_WORDS: Readonly<Record<number, TimeControlWord>> = { 1: "corr-1d", 3: "corr-3d", 7: "corr-7d" };

export const timeControlWord = (tc: TimeControl): TimeControlWord =>
  (tc.kind === "correspondence" && TC_WORDS[tc.days]) || "other";

/** How long a Ticket waited, as one of six buckets: never a time stamp or an exact duration. */
export type WaitBucket = "<1m" | "<10m" | "<1h" | "<6h" | "<24h" | "24h+";

const MINUTE_MS = 60_000;
const WAIT_BUCKETS: readonly [number, WaitBucket][] = [
  [MINUTE_MS, "<1m"],
  [10 * MINUTE_MS, "<10m"],
  [60 * MINUTE_MS, "<1h"],
  [6 * 60 * MINUTE_MS, "<6h"],
  [24 * 60 * MINUTE_MS, "<24h"],
];

export const waitBucket = (ms: number): WaitBucket => WAIT_BUCKETS.find(([limit]) => ms < limit)?.[1] ?? "24h+";

/**
 * How a Ticket stopped waiting: paired at its own Time Control, `switched` to another one's older
 * Ticket, `cancelled` by its player, `expired` unpaired, or `retired` with the request major it was
 * last heard on.
 */
export type TicketOutcome = "paired" | "switched" | "cancelled" | "expired" | "retired";

export type MatchEvent = "match_waiting" | "match_paired" | "match_switched";

export type AnalyticsEvent =
  | "game_created"
  | "invite_redeemed"
  | `game_ended:${EndReason}`
  | "log_day_sealed"
  | "feedback_relay_full"
  | `referee_refused:${RefusalCode}`
  | "referee_unjudged"
  | "referee_failed"
  // Protocol v3.4 ("Analytics (v3.4)"): none names a note, a Game, a Seat or a rating.
  | "note_new"
  | `note_used:${"match" | "settle" | "renew"}`
  | "note_retry"
  | "note_held"
  | `note_refused:${NoteRefusal}`
  | `note_settled:${"rated" | "unrated"}`
  // Protocol v3.5: names neither the Game nor its Seats.
  | "game_cancelled";

function write(env: Env, point: AnalyticsEngineDataPoint): void {
  try {
    env.ANALYTICS?.writeDataPoint(point);
  } catch {
    // Dropped on purpose (see the file comment).
  }
}

/** One data point per request: its major, its route's name, its status class ("2xx"), its error word and client word. */
export function recordRequest(env: Env, major: RequestMajor, route: RouteName, status: number, error: ErrorWord, client: ClientWord): void {
  write(env, { blobs: [major, route, `${Math.floor(status / 100)}xx`, error, client], doubles: [1], indexes: [route] });
}

/** One refusal that its request's status cannot show: a sync answer's `ok:false` Game, or a live error frame. */
export function recordRefusal(env: Env, major: RequestMajor, route: RouteName, kind: RefusalKind, error: ErrorWord, client: ClientWord): void {
  write(env, { blobs: [major, route, kind, error, client], doubles: [1], indexes: ["refusal"] });
}

export function recordEvent(env: Env, event: AnalyticsEvent): void {
  write(env, { blobs: [event], doubles: [1], indexes: [event] });
}

/** A Ticket opened (`match_waiting` or `match_paired`) or switched (`match_switched`), with its Game's or its own Time Control word. */
export function recordMatch(env: Env, event: MatchEvent, tc: TimeControlWord): void {
  write(env, { blobs: [event, tc], doubles: [1], indexes: [event] });
}

/** A Ticket that stopped waiting: the Time Control it was opened with, how it ended, and how long it waited. */
export function recordTicketEnded(env: Env, tc: TimeControlWord, outcome: TicketOutcome, wait: WaitBucket): void {
  write(env, { blobs: ["ticket_ended", tc, outcome, wait], doubles: [1], indexes: ["ticket_ended"] });
}

/** The Matchmaker's day: Tickets opened, distinct sources, and the busiest source's share of the Tickets. */
export function recordMatchmakerDay(env: Env, day: string, tickets: number, sources: number, topShare: number): void {
  write(env, { blobs: ["matchmaker_daily", day], doubles: [tickets, sources, topShare], indexes: ["matchmaker_daily"] });
}

/** One open Game's Seats by the request major each was last heard on: what retiring a major reads. */
export function recordSeatMajor(env: Env, [s1, s2, s3]: [number, number, number]): void {
  write(env, { blobs: ["seat_major"], doubles: [s1, s2, s3], indexes: ["seat_major"] });
}
