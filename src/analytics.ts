// Counts written to Workers Analytics Engine (binding ANALYTICS). Every blob here is a fixed word, a
// route name, a status class or a UTC day: never an address, a Seat, a Game, a Ticket or a contact.
// A write that fails is dropped, never surfaced: counting must not cost a phone its request.

import type { EndReason } from "./protocol";

export type RequestMajor = "v1" | "v2" | "-";

export type RouteName =
  | "health"
  | "page"
  | "games_create"
  | "invite_redeem"
  | "game_join"
  | "invite_cancel"
  | "events_read"
  | "events_append"
  | "sync"
  | "live"
  | "match_open"
  | "match_read"
  | "match_cancel"
  | "match_switch"
  | "contact_invite_open"
  | "contact_invite_read"
  | "contact_invite_redeem"
  | "contact_invite_cancel"
  | "log_index"
  | "log_day"
  | "log_entry"
  | "unknown";

export type AnalyticsEvent =
  | "game_created"
  | "invite_redeemed"
  | "match_waiting"
  | "match_paired"
  | "match_switched"
  | `game_ended:${EndReason}`
  | "log_day_sealed";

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
