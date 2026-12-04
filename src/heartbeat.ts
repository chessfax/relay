// The Heartbeat: one Durable Object holding a beat every 5 minutes from a Cron Trigger.
// A hole in the beats is time the Relay may not have been running, so a Deadline is extended by
// every such hole near it (Outage Grace): an outage never loses a Game on time.

import { DurableObject } from "cloudflare:workers";
import { DAY_MS, HOUR_MS } from "./protocol";

const MINUTE_MS = 60_000;
/** Two consecutive beats further apart than this are a gap; a latest beat older than this is stale. */
export const GAP_MS = 15 * MINUTE_MS;
/** A gap this long after a Deadline still extends it. */
export const GRACE_TAIL_MS = 6 * HOUR_MS;
export const BEAT_KEEP_MS = 60 * DAY_MS;

/** A Deadline as the Heartbeat sees it: extended by Outage Grace, and whether the Heartbeat is stale. */
export interface Grace {
  deadline: number;
  stale: boolean;
}

/**
 * The Outage Grace for a turn that started at [turnStart] with the unextended Deadline [base]: the
 * total length of every gap overlapping [turnStart, base + extension + 6 h), to a fixed point, since
 * each gap added moves the window's end and can bring in another. [beats] is ascending.
 */
export function extensionOf(beats: readonly number[], turnStart: number, base: number): number {
  const gaps: [number, number][] = [];
  for (let i = 1; i < beats.length; i++) {
    if (beats[i]! - beats[i - 1]! > GAP_MS) gaps.push([beats[i - 1]!, beats[i]!]);
  }
  let extension = 0;
  for (;;) {
    const end = base + extension + GRACE_TAIL_MS;
    const next = gaps.filter(([from, to]) => from < end && to > turnStart).reduce((sum, [from, to]) => sum + to - from, 0);
    if (next === extension) return extension;
    extension = next;
  }
}

export class Heartbeat extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS beats (at INTEGER PRIMARY KEY)");
  }

  beat(now: number): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO beats (at) VALUES (?)", now);
    this.ctx.storage.sql.exec("DELETE FROM beats WHERE at < ?", now - BEAT_KEEP_MS);
  }

  /** The Deadline [base] of a turn that started at [turnStart], extended, as of [now]. */
  grace(turnStart: number, base: number, now: number): Grace {
    // From the last beat before the turn, so a gap spanning its start counts.
    const beats = this.ctx.storage.sql
      .exec<{ at: number }>(
        "SELECT at FROM beats WHERE at >= COALESCE((SELECT MAX(at) FROM beats WHERE at < ?), ?) ORDER BY at",
        turnStart,
        turnStart,
      )
      .toArray()
      .map((row) => row.at);
    const latest = beats.at(-1);
    return {
      deadline: base + extensionOf(beats, turnStart, base),
      stale: latest === undefined || now - latest > GAP_MS,
    };
  }
}
