// The Public Log: every finished v2 Game with at least one Move, as a Log Entry under the UTC day it
// ended. A day is served only once sealed; each sealed day's record names the one before it by its
// Fingerprint, so anyone holding a day's Fingerprint can check every day before it. No entry carries
// a time finer than a day, a Seat, or how the players met. A day record covers the day's entries
// through their Merkle root (ADR 0007), so one entry can be shown to be in a day with an inclusion
// proof of about log2(count) hashes, without the rest of the day.

import { DurableObject } from "cloudflare:workers";
import { DAY_MS, type EndReason, type Result, type TimeControl } from "./protocol";
import { sha256Hex } from "./secrets";
// The page, the Worker and the Node scripts share one copy of the Merkle algorithm (public/merkle.js).
import { merkleLevels, pathPositions } from "../public/merkle.js";

export interface LogEntry {
  /** SHA-256 of the gameId string. */
  game: string;
  timeControl: TimeControl;
  moves: string[];
  /** The day number of each Move, counting the first Move's UTC day as 1. */
  days: number[];
  endDay: number;
  ending: EndReason;
  result: Result;
}

export interface DayRecord {
  day: string;
  prev: string;
  /** The number of entries in the day, redacted ones included. */
  count: number;
  /** The RFC 6962 Merkle Tree Hash of the day's Entry Hashes, ascending. */
  root: string;
}

export const GENESIS = "0".repeat(64);

/** The canonical JSON of a Log Entry: keys in this exact order, no whitespace. Its SHA-256 is the Entry Hash. */
export const canonicalEntry = (e: LogEntry): string =>
  JSON.stringify({
    game: e.game,
    timeControl: { kind: e.timeControl.kind, days: e.timeControl.days },
    moves: e.moves,
    days: e.days,
    endDay: e.endDay,
    ending: e.ending,
    result: e.result,
  });

/** The canonical JSON of a day record. Its SHA-256 is the day's Fingerprint. */
export const canonicalDay = (r: DayRecord): string => JSON.stringify({ day: r.day, prev: r.prev, count: r.count, root: r.root });

/** The UTC date of [ms], as YYYY-MM-DD. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const dayNumber = (ms: number): number => Math.floor(ms / DAY_MS);
/** The first UTC midnight after [ms]. */
export const nextUtcMidnight = (ms: number): number => (dayNumber(ms) + 1) * DAY_MS;
export const nextDay = (day: string): string => utcDay(Date.parse(`${day}T00:00:00Z`) + DAY_MS);

/** The `days` and `endDay` of an entry: UTC day numbers counted from the first Move's day as 1. */
export function dayNumbers(moveTimes: readonly number[], endedAt: number): { days: number[]; endDay: number } {
  const first = dayNumber(moveTimes[0]!);
  return { days: moveTimes.map((t) => dayNumber(t) - first + 1), endDay: dayNumber(endedAt) - first + 1 };
}

/** A sealed day's record and its Fingerprint, as the log endpoints serve them. */
export interface SealedDay extends DayRecord {
  fingerprint: string;
}

export interface LogIndex {
  first: string | null;
  latest: string | null;
  days: SealedDay[];
}

export type ServedEntry = { h: string } & (LogEntry | { redacted: true });

export interface ServedDay extends SealedDay {
  entries: ServedEntry[];
}

/** One entry of a sealed day with its inclusion proof: [i] is its position in the day, from 0. */
export interface ProvedEntry extends SealedDay {
  i: number;
  proof: string[];
  entry: ServedEntry;
}

const served = (h: string, json: string | null): ServedEntry =>
  json === null ? { h, redacted: true as const } : { h, ...(JSON.parse(json) as LogEntry) };

export class PublicLog extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS log_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    // json is the canonical entry; null once redacted. game keeps a retried publish from adding twice.
    sql.exec("CREATE TABLE IF NOT EXISTS entries (game TEXT PRIMARY KEY, day TEXT NOT NULL, h TEXT NOT NULL, json TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS entries_day ON entries (day, h)");
    // root has been here from the start: the log with day records in this form began in a new Durable
    // Object (community.ts, ADR 0007), so no table predates it.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, prev TEXT NOT NULL, fingerprint TEXT NOT NULL, count INTEGER NOT NULL, root TEXT NOT NULL)",
    );
    // Every level of each sealed day's tree (merkle.js merkleLevels), written once at sealing, so an
    // inclusion proof is about log2(count) reads instead of about 2 x count hashes per request.
    sql.exec("CREATE TABLE IF NOT EXISTS nodes (day TEXT NOT NULL, level INTEGER NOT NULL, i INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (day, level, i))");
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** The log's first day, or null until the first heartbeat after the first v2 deploy writes it (PV31). */
  private first(): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM log_meta WHERE key = 'first'").toArray()[0]?.value ?? null;
  }

  /** Called by every heartbeat: writes the first day, the UTC day of [now], if it is missing. */
  open(now: number): void {
    this.sql.exec("INSERT OR IGNORE INTO log_meta (key, value) VALUES ('first', ?)", utcDay(now));
  }

  /** The latest day that takes no more entries: set when its sealing starts, before the record is made. */
  private closedThrough(): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM log_meta WHERE key = 'closed_through'").toArray()[0]?.value ?? null;
  }

  private lastSealed(): { day: string; fingerprint: string } | null {
    return this.sql.exec<{ day: string; fingerprint: string }>("SELECT day, fingerprint FROM days ORDER BY day DESC LIMIT 1").toArray()[0] ?? null;
  }

  /**
   * Adds a finished Game under the day it ended. Idempotent per Game. An entry whose day is already
   * sealed (a publish retried after midnight) goes under the first unsealed day, since a sealed day
   * never changes. Returns whether the log took it (or already had it): false before the log has a
   * first day, and the Game sends it again from its alarm.
   */
  async add(entry: LogEntry, endedAt: number): Promise<boolean> {
    const json = canonicalEntry(entry);
    const h = await sha256Hex(json);
    const first = this.first();
    if (!first) return false;
    let day = utcDay(endedAt);
    if (day < first) day = first;
    const closed = this.closedThrough();
    if (closed && day <= closed) day = nextDay(closed);
    this.sql.exec("INSERT OR IGNORE INTO entries (game, day, h, json) VALUES (?, ?, ?, ?)", entry.game, day, h, json);
    return true;
  }

  /**
   * Seals every unsealed day up to the day before [now], in order, empty days included, and returns
   * them. The days are closed to new entries before the first await, so an add() resuming meanwhile
   * files its entry under a later day; a second seal waits for the first.
   */
  async seal(now: number): Promise<string[]> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const yesterday = utcDay(now - DAY_MS);
      const last = this.lastSealed();
      const first = this.first();
      if (!first) return [];
      let day = last ? nextDay(last.day) : first;
      if (day <= yesterday) this.sql.exec("INSERT OR REPLACE INTO log_meta (key, value) VALUES ('closed_through', ?)", yesterday);
      let prev = last?.fingerprint ?? GENESIS;
      const sealed: string[] = [];
      while (day <= yesterday) {
        const entries = this.sql
          .exec<{ h: string }>("SELECT h FROM entries WHERE day = ? ORDER BY h", day)
          .toArray()
          .map((row) => row.h);
        const levels = await merkleLevels(entries);
        const root = levels[levels.length - 1]![0]!;
        const fingerprint = await sha256Hex(canonicalDay({ day, prev, count: entries.length, root }));
        // Every await is above: the day's tree and its record are written in one transaction, so a seal
        // cut off (CPU limit, eviction, deploy) leaves both or neither, and the next seal starts the
        // day again. OR REPLACE: a day's tree is fixed by its entries, so rows left by any earlier
        // attempt are the same rows.
        const sealDay = day;
        this.ctx.storage.transactionSync(() => {
          // The day's tree is exactly the rows written here, whatever an earlier attempt left.
          this.sql.exec("DELETE FROM nodes WHERE day = ?", sealDay);
          levels.forEach((hashes, level) =>
            hashes.forEach((hash, i) => this.sql.exec("INSERT OR REPLACE INTO nodes (day, level, i, hash) VALUES (?, ?, ?, ?)", sealDay, level, i, hash)),
          );
          this.sql.exec("INSERT INTO days (day, prev, fingerprint, count, root) VALUES (?, ?, ?, ?, ?)", sealDay, prev, fingerprint, entries.length, root);
        });
        sealed.push(day);
        prev = fingerprint;
        day = nextDay(day);
      }
      return sealed;
    });
  }

  private sealedDays(day?: string): SealedDay[] {
    const query = "SELECT day, prev, count, root, fingerprint FROM days" + (day === undefined ? " ORDER BY day" : " WHERE day = ?");
    return this.sql
      .exec<{ day: string; prev: string; count: number; root: string; fingerprint: string }>(query, ...(day === undefined ? [] : [day]))
      .toArray()
      .map(({ day, prev, count, root, fingerprint }) => ({ day, prev, count, root, fingerprint }));
  }

  index(): LogIndex {
    const days = this.sealedDays();
    return { first: this.first(), latest: days.at(-1)?.day ?? null, days };
  }

  /** A sealed day with its entries, or null if [day] is not sealed. */
  day(day: string): ServedDay | null {
    const record = this.sealedDays(day)[0];
    if (!record) return null;
    const entries = this.sql
      .exec<{ h: string; json: string | null }>("SELECT h, json FROM entries WHERE day = ? ORDER BY h", day)
      .toArray()
      .map(({ h, json }) => served(h, json));
    return { ...record, entries };
  }

  /**
   * The entry with Entry Hash [h] in sealed day [day], with its position and inclusion proof, or null
   * if the day is not sealed or does not hold it. The proof is read from the levels stored at sealing:
   * no hashing per request.
   */
  entry(day: string, h: string): ProvedEntry | null {
    const record = this.sealedDays(day)[0];
    if (!record) return null;
    const found = this.sql.exec<{ json: string | null }>("SELECT json FROM entries WHERE day = ? AND h = ?", day, h).toArray()[0];
    if (!found) return null;
    // Its position: the number of the day's Entry Hashes below it (entries_day indexes (day, h)).
    const i = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM entries WHERE day = ? AND h < ?", day, h).one().n;
    const proof = pathPositions(record.count, i).map(
      ([level, at]) => this.sql.exec<{ hash: string }>("SELECT hash FROM nodes WHERE day = ? AND level = ? AND i = ?", day, level, at).one().hash,
    );
    return { ...record, i, proof, entry: served(h, found.json) };
  }

  /**
   * Redaction, for the operator only (no HTTP route): drops an entry's content and keeps its Entry
   * Hash, so every Fingerprint still verifies. Returns whether an entry had that hash.
   */
  redact(h: string): boolean {
    return this.sql.exec("UPDATE entries SET json = NULL WHERE h = ?", h).rowsWritten > 0;
  }
}
