// A /v3/ request after its path, method and query string are checked: steps 4 to 12 of "Order of checks
// (v3)", in one place. A route says which steps apply to it; it cannot reorder them.

import { clientKeys } from "../address-key";
import { bearerHash, body, limited, ticketHash } from "../http";
import type { Dialect } from "../majors";
import { asObject, checkVersion } from "../protocol";

export type LimitKind = "create" | "redeem" | "match" | "log" | "note";

const LIMITS: Record<LimitKind, { narrow: (env: Env) => RateLimit; wide: (env: Env) => RateLimit; what: string }> = {
  create: { narrow: (env) => env.CREATE_LIMITER, wide: (env) => env.CREATE_WIDE_LIMITER, what: "Games created" },
  redeem: { narrow: (env) => env.REDEEM_LIMITER, wide: (env) => env.REDEEM_WIDE_LIMITER, what: "invite redemptions" },
  match: { narrow: (env) => env.MATCH_LIMITER, wide: (env) => env.MATCH_WIDE_LIMITER, what: "matchmaking requests" },
  log: { narrow: (env) => env.LOG_LIMITER, wide: (env) => env.LOG_WIDE_LIMITER, what: "Public Log searches and entry reads" },
  note: { narrow: (env) => env.NOTE_LIMITER, wide: (env) => env.NOTE_WIDE_LIMITER, what: "note settles and renewals" },
};

export interface V3Context {
  request: Request;
  env: Env;
  d: Dialect;
  /** The client keys of a rate-limited request, for the Matchmaker's daily counts. */
  keys: { client: string; wide: string } | null;
}

export interface V3Route<P = unknown> {
  /** Step 5: counted before the body is read. */
  limit?: LimitKind;
  /** Steps 6 to 10 run only for a route with a body (every POST). */
  body: boolean;
  /** Step 8: a body's `v` is of request major 3, except an append's, which names the Game's pin. */
  version?: "request" | "pin";
  /** Steps 9 and 10: the ids, then the other fields, each throwing its own error. */
  parse?: (o: Record<string, unknown>, d: Dialect) => P;
  /** Step 11: a Seat's bearer, or a Ticket's (43 base64url characters). */
  bearer?: "seat" | "ticket";
  /** Step 12: the Durable Object, in v2's order. */
  run: (c: V3Context, parsed: P, bearer: string | null) => Promise<Response>;
}

export const v3Route = <P>(route: V3Route<P>): V3Route => route as V3Route;

export async function serveV3(route: V3Route, c: Omit<V3Context, "keys">): Promise<Response> {
  // Step 4, a PrivateToken in Authorization, is read and ignored in v3.0: there is nothing to do.
  let keys: V3Context["keys"] = null;
  if (route.limit) {
    const limit = LIMITS[route.limit];
    keys = await clientKeys(c.request, c.env);
    const refused = await limited(keys, limit.narrow(c.env), limit.wide(c.env), limit.what);
    if (refused) return refused;
  }
  let parsed: unknown;
  if (route.body) {
    const o = asObject(await body(c.request));
    checkVersion(o.v, c.d, route.version ?? "request");
    parsed = route.parse?.(o, c.d);
  }
  const bearer = !route.bearer ? null : route.bearer === "seat" ? await bearerHash(c.request) : await ticketHash(c.request);
  return route.run({ ...c, keys }, parsed, bearer);
}
