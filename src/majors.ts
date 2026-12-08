// The two version numbers of protocol v3 ("Versions in v3"): the request major, the major in a request's
// path, and the pin, a Game's `v`. The Relay serves a set of request majors (`Served`); a Game keeps its
// pin for life, and a pin stays valid after the request major of the same number is retired.

import { fail, majorOf, type Reply } from "./protocol";

export type Major = 1 | 2 | 3;

/** Every pin a Game can have, served or not. */
export const PINS: readonly Major[] = [1, 2, 3];

/** The request majors this build serves. Retiring a major is a change here, never a setting. */
const DEFAULT: readonly Major[] = [1, 2, 3];

export interface Served {
  /** /health's `majors`, and the `majors` of an `unsupported_version`. */
  readonly list: readonly Major[];
  has(m: number): m is Major;
  /** The pin of a new Game that asks for none: "2.0" while major 2 is served. */
  readonly defaultPin: "2.0" | "3.0";
  /** Whether open Games write the daily `seat_major` point: while major 3 and an older one are both served. */
  readonly countsSeatMajors: boolean;
}

function served(list: readonly Major[]): Served {
  const has = (m: number): m is Major => list.includes(m as Major);
  return { list, has, defaultPin: has(2) ? "2.0" : "3.0", countsSeatMajors: has(3) && (has(1) || has(2)) };
}

export const DEFAULT_SERVED: Served = served(DEFAULT);

let memo: { raw: string; served: Served } | null = null;

/**
 * The served request majors: DEFAULT, or `SERVED_MAJORS` (such as "1,3") when the env sets it. Tests set
 * it to run a Relay with a major retired; wrangler.jsonc never does. It may only narrow DEFAULT and must
 * keep its newest major: anything else throws, so a deploy with a bad value fails on its first request.
 */
export function servedOf(env: { SERVED_MAJORS?: string }): Served {
  const raw = env.SERVED_MAJORS;
  if (raw === undefined) return DEFAULT_SERVED;
  if (memo?.raw === raw) return memo.served;
  const list = raw.split(",").map((s) => Number(s.trim()));
  const newest = DEFAULT[DEFAULT.length - 1]!;
  const valid =
    list.every((m) => DEFAULT.includes(m as Major)) && new Set(list).size === list.length && list.includes(newest);
  if (!valid) throw new Error(`SERVED_MAJORS must list some of ${DEFAULT.join(", ")}, ${newest} included; got "${raw}"`);
  memo = { raw, served: served(DEFAULT.filter((m) => list.includes(m))) };
  return memo.served;
}

/** How a parser reads a body: the request's major and what the Relay serves. */
export interface Dialect {
  readonly major: Major;
  readonly served: Served;
}

/**
 * Null when a request on [requestMajor] may act on a Game pinned [gameV], else `409 version_mismatch`
 * with `gameV`. Major 1 serves pin 1, major 2 pin 2, major 3 every pin. [claimedV], an append's own `v`,
 * must also name the Game's pin.
 */
export function gatePin(requestMajor: number, gameV: string, claimedV?: string): Reply | null {
  const pin = majorOf(gameV);
  const serves = requestMajor === 3 || requestMajor === pin;
  if (serves && (claimedV === undefined || majorOf(claimedV) === pin)) return null;
  return fail("version_mismatch", `This Game uses protocol ${gameV}`, { gameV });
}
