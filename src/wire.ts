// Every request the Relay routes, by name, with its method and path in each request major that has it.
// The route names are the Analytics Engine names (protocol.md "Analytics"), so a v3 request and the
// v2 request it replaces share one name. `:x` is a path parameter; v3 paths have none.

import type { Major } from "./majors";

export const WIRE = {
  games_create: { 1: "POST /v1/games", 2: "POST /v2/games", 3: "POST /v3/games" },
  invite_redeem: { 1: "POST /v1/invites/:code/redeem", 2: "POST /v2/invites/:code/redeem", 3: "POST /v3/invites/redeem" },
  game_join: { 1: "POST /v1/games/:gameId/join", 2: "POST /v2/games/:gameId/join", 3: "POST /v3/games/join" },
  invite_cancel: { 1: "DELETE /v1/games/:gameId/invite", 2: "DELETE /v2/games/:gameId/invite", 3: "POST /v3/invites/cancel" },
  events_read: { 1: "GET /v1/games/:gameId/events", 2: "GET /v2/games/:gameId/events" },
  events_append: { 1: "POST /v1/games/:gameId/events", 2: "POST /v2/games/:gameId/events", 3: "POST /v3/events" },
  live: { 1: "GET /v1/games/:gameId/live", 2: "GET /v2/games/:gameId/live", 3: "GET /v3/live" },
  live_ticket: { 3: "POST /v3/live/ticket" },
  sync: { 1: "POST /v1/sync", 2: "POST /v2/sync", 3: "POST /v3/sync" },
  match_open: { 2: "POST /v2/match", 3: "POST /v3/match" },
  match_read: { 2: "GET /v2/match", 3: "GET /v3/match" },
  match_cancel: { 2: "DELETE /v2/match", 3: "POST /v3/match/cancel" },
  match_switch: { 2: "POST /v2/match/switch", 3: "POST /v3/match/switch" },
  contact_invite_open: { 2: "PUT /v2/contact-invites/:id", 3: "POST /v3/contact-invites/open" },
  contact_invite_read: { 2: "GET /v2/contact-invites/:id", 3: "POST /v3/contact-invites/read" },
  contact_invite_cancel: { 2: "DELETE /v2/contact-invites/:id", 3: "POST /v3/contact-invites/cancel" },
  contact_invite_redeem: { 2: "POST /v2/contact-invites/:id/redeem", 3: "POST /v3/contact-invites/redeem" },
  log_index: { 2: "GET /v2/log", 3: "GET /v3/log" },
  log_day: { 2: "GET /v2/log/:day", 3: "POST /v3/log/day" },
  log_entry: { 2: "GET /v2/log/:day/:h", 3: "POST /v3/log/entry" },
  find: { 3: "POST /v3/find" },
  note_settle: { 3: "POST /v3/note/settle" },
  note_renew: { 3: "POST /v3/note/renew" },
  note_keys: { 3: "GET /v3/note/keys" },
  game_cancel: { 3: "POST /v3/games/cancel" },
} as const satisfies Record<string, Partial<Record<Major, string>>>;

export type WireName = keyof typeof WIRE;
export type RouteName = WireName | "health" | "feedback" | "page" | "unknown";
/** The names major [M] routes. */
export type NamesOf<M extends Major> = { [N in WireName]: M extends keyof (typeof WIRE)[N] ? N : never }[WireName];

/** The public log reads that name no Game stay routed after their major is retired ("Retiring a major"). */
export const SURVIVES_RETIREMENT: { readonly [M in Major]?: readonly WireName[] } = { 2: ["log_index", "log_day"] };

export type Resolved =
  | { kind: "found"; name: WireName; params: string[] }
  | { kind: "method"; allowed: string[] }
  | { kind: "none" };

interface PathRoute {
  pattern: RegExp;
  methods: Map<string, WireName>;
}

function compile(major: Major): PathRoute[] {
  const byPath = new Map<string, Map<string, WireName>>();
  for (const [name, majors] of Object.entries(WIRE) as [WireName, Partial<Record<Major, string>>][]) {
    const spec = majors[major];
    if (!spec) continue;
    const [method, path] = spec.split(" ") as [string, string];
    const rest = path.slice(`/v${major}`.length);
    const methods = byPath.get(rest) ?? new Map<string, WireName>();
    methods.set(method, name);
    byPath.set(rest, methods);
  }
  return [...byPath].map(([rest, methods]) => ({ pattern: new RegExp(`^${rest.replace(/:[A-Za-z]+/g, "([^/]+)")}$`), methods }));
}

const TABLES: Record<Major, PathRoute[]> = { 1: compile(1), 2: compile(2), 3: compile(3) };

/** The route of [method] on [rest], the path after `/v<major>`. Path parameters are still percent-encoded. */
export function resolve(major: Major, method: string, rest: string): Resolved {
  for (const { pattern, methods } of TABLES[major]) {
    const match = pattern.exec(rest);
    if (!match) continue;
    const name = methods.get(method);
    if (!name) return { kind: "method", allowed: [...methods.keys()] };
    return { kind: "found", name, params: match.slice(1) };
  }
  return { kind: "none" };
}
