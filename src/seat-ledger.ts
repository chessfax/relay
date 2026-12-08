// Per Game, the last request major heard from each Seat, and the UTC day of the Game's last
// `seat_major` data point (protocol.md "Retiring a major"). Its own table, not a field of the Game's
// meta: an operation reads meta, awaits, and writes it back, which would erase a major noted meanwhile.
// The table is made on first use, which only a request that found the Game reaches.

import type { Major } from "./majors";
import type { Side } from "./protocol";

export class SeatLedger {
  constructor(private readonly sql: SqlStorage) {}

  private table(): SqlStorage {
    this.sql.exec("CREATE TABLE IF NOT EXISTS seat_ledger (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return this.sql;
  }

  private value(key: string): string | null {
    return this.table().exec<{ value: string }>("SELECT value FROM seat_ledger WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private set(key: string, value: string): void {
    this.table().exec("INSERT OR REPLACE INTO seat_ledger (key, value) VALUES (?, ?)", key, value);
  }

  /** Records that [side] was last heard on [major]; writes only a change. */
  note(side: Side, major: Major): void {
    if (this.value(side) !== String(major)) this.set(side, String(major));
  }

  /** [s1, s2, s3]: the Seats last heard on each major. A Seat never heard since recording began counts on its Game's pin. */
  tally(seats: Record<Side, string | null>, pinMajor: number): [number, number, number] {
    const counts: [number, number, number] = [0, 0, 0];
    for (const side of ["white", "black"] as const) {
      if (seats[side] === null) continue;
      const major = Number(this.value(side) ?? pinMajor);
      counts[major - 1]! += 1;
    }
    return counts;
  }

  countedDay(): string | null {
    return this.value("countedDay");
  }

  markCounted(day: string): void {
    this.set("countedDay", day);
  }
}
