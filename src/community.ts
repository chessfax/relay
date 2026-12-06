// Which community a request is in (decision log PV42). A community has its own Public Log (its day
// chain) and its own Matchmaker pool. Today there is one, the Commons, at https://chessfax.com, and
// every request is in it, whatever its host. A later tenant would be a group with its own log, day
// chain and pool at <name>.chessfax.com; none exists, and nothing here creates one.
//
// The Commons keeps the Durable Object names the Relay has always used, "log" and "matchmaker", so no
// stored data moves. The Heartbeat is not per community: one Heartbeat serves every Game.

/** The default community, at https://chessfax.com. */
export const COMMONS = "commons";

export type Community = typeof COMMONS;

/** Every community the crons serve. */
export const COMMUNITIES: readonly Community[] = [COMMONS];

/** The community [url] is in: the Commons, for every host today. */
export function community(_url: URL | string): Community {
  return COMMONS;
}

/** Each community's Durable Object names. The Commons' are the names stored data already lives under. */
const NAMES: Record<Community, { log: string; matchmaker: string }> = {
  commons: { log: "log", matchmaker: "matchmaker" },
};

export const logName = (c: Community): string => NAMES[c].log;
export const matchmakerName = (c: Community): string => NAMES[c].matchmaker;

/** The community's PublicLog Durable Object. */
export const publicLogOf = (env: Env, c: Community) => env.PUBLIC_LOG.getByName(logName(c));

/** The community's Matchmaker Durable Object. */
export const matchmakerOf = (env: Env, c: Community) => env.MATCHMAKER.getByName(matchmakerName(c));

/**
 * Names no tenant may take (owner, 2026-12-05): the addresses ChessFax uses or may use, and "light",
 * because Light has given no permission for its name. Any name starting with "chessfax" is reserved
 * too (isReservedName).
 */
export const RESERVED_NAMES: readonly string[] = [
  "play",
  "www",
  "api",
  "staging",
  "status",
  "admin",
  "mail",
  "docs",
  "help",
  "blog",
  "dev",
  "test",
  "app",
  "cdn",
  "assets",
  "log",
  "relay",
  "light",
];

/** True when no tenant may be named [name]: a reserved name, or any name starting with "chessfax". */
export function isReservedName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return RESERVED_NAMES.includes(n) || n.startsWith("chessfax");
}
