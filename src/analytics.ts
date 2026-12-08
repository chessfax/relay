// Counts written to Workers Analytics Engine (binding ANALYTICS). Every blob here is a fixed word, a
// route name, a status class or a UTC day: never an address, a Seat, a Game, a Ticket or a contact.
// A write that fails is dropped, never surfaced: counting must not cost a phone its request.

import type { EndReason } from "./protocol";
import type { RefusalCode } from "./rules";
import type { RouteName } from "./wire";

export type RequestMajor = "v1" | "v2" | "v3" | "-";

export type { RouteName };

export type AnalyticsEvent =
  | "game_created"
  | "invite_redeemed"
  | "match_waiting"
  | "match_paired"
  | "match_switched"
  | `game_ended:${EndReason}`
  | "log_day_sealed"
  | `referee_refused:${RefusalCode}`
  | "referee_unjudged"
  | "referee_failed";

function write(env: Env, point: AnalyticsEngineDataPoint): void {
  try {
    env.ANALYTICS?.writeDataPoint(point);
  } catch {
    // Dropped on purpose (see the file comment).
  }
}

/** One data point per request: its major, its route's name and its status class ("2xx"). */
export function recordRequest(env: Env, major: RequestMajor, route: RouteName, status: number): void {
  write(env, { blobs: [major, route, `${Math.floor(status / 100)}xx`], doubles: [1], indexes: [route] });
}

export function recordEvent(env: Env, event: AnalyticsEvent): void {
  write(env, { blobs: [event], doubles: [1], indexes: [event] });
}

/** The Matchmaker's day: Tickets opened, distinct sources, and the busiest source's share of the Tickets. */
export function recordMatchmakerDay(env: Env, day: string, tickets: number, sources: number, topShare: number): void {
  write(env, { blobs: ["matchmaker_daily", day], doubles: [tickets, sources, topShare], indexes: ["matchmaker_daily"] });
}

/** One open Game's Seats by the request major each was last heard on: what retiring a major reads. */
export function recordSeatMajor(env: Env, [s1, s2, s3]: [number, number, number]): void {
  write(env, { blobs: ["seat_major"], doubles: [s1, s2, s3], indexes: ["seat_major"] });
}
