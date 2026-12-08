// The Matchmaker: one Durable Object pairing Find an opponent Tickets, first in first out among
// Tickets with the same Time Control. Two paired Tickets' seat-secret hashes become the two Seats
// of a new Game, so neither phone needs anything more than the secret it chose.
//
// From protocol 2.1 (ADR 0008) a waiting answer lists the other Time Controls at which a Ticket
// opened before the caller's waits, and a Ticket may switch to one of them: it joins the oldest
// Ticket there, which keeps the Time Control it asked for. Only Tickets opened earlier are listed or
// joined, so only the arriving player is offered a switch. The list is in offer order (owner,
// 2026-12-08; offerOrder below): the longest wait first, then the nearest days when two have waited
// a similar time.
//
// It also counts Tickets per source for the daily summary. A source is the client key from
// src/address-key.ts, an HMAC of the client's grouped address under a key that is never stored, so
// these counts hold no address. The day's counts are deleted once its summary is written.

import { DurableObject } from "cloudflare:workers";
import { recordEvent, recordMatchmakerDay } from "./analytics";
import { utcDay } from "./log";
import { servedOf } from "./majors";
import { MAX_OPEN_TICKETS, SIDES, majorOf, TICKET_TTL_MS, fail, ok, opponentOf, timeControlKey, type Reply, type Side, type TimeControl } from "./protocol";

interface TicketRow {
  seat_hash: string;
  /** The `v` the Ticket was opened with; once matched, its Game's pin. */
  v: string;
  /** The request major the Ticket was last opened, read or switched on; null in Tickets older than the column, all opened on major 2. */
  major: number | null;
  tc: string;
  created_at: number;
  /** A waiting Ticket's expiry, or how long a matched one is kept for its phone to read. */
  expires_at: number;
  game_id: string | null;
  side: Side | null;
  started_at: number | null;
  /** 1 once the Game's Durable Object holds the Game; a matched Ticket is retried until then. */
  game_ready: number;
  [key: string]: SqlStorageValue;
}

export interface MatchmakerDay {
  tickets: number;
  sources: number;
  topShare: number;
}

/** Two Time Controls whose oldest Tickets were opened this close count as a similar wait (2.1). */
export const SIMILAR_WAIT_MS = 3_600_000;

/**
 * [waiting] in offer order for a caller at [own] days (protocol.md "Offer order"): sorted by when
 * each Time Control's oldest Ticket was [opened], oldest first; cut into groups, each starting at
 * the first Time Control not yet grouped and taking every following one opened at most
 * SIMILAR_WAIT_MS after that first, so the hour never chains; inside a group, nearest [own] first,
 * then the shorter days.
 */
export function offerOrder<T extends { tc: TimeControl; opened: number }>(waiting: T[], own: number): T[] {
  const near = (a: T, b: T) => Math.abs(a.tc.days - own) - Math.abs(b.tc.days - own) || a.tc.days - b.tc.days;
  const groups: T[][] = [];
  for (const w of [...waiting].sort((a, b) => a.opened - b.opened || near(a, b))) {
    const group = groups.at(-1);
    if (group && w.opened - group[0]!.opened <= SIMILAR_WAIT_MS) group.push(w);
    else groups.push([w]);
  }
  return groups.flatMap((g) => g.sort(near));
}

export class Matchmaker extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS tickets (
      seat_hash TEXT PRIMARY KEY,
      v TEXT NOT NULL,
      tc TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      game_id TEXT,
      side TEXT,
      started_at INTEGER,
      game_ready INTEGER NOT NULL DEFAULT 0
    )`);
    if (!sql.exec<{ name: string }>("PRAGMA table_info(tickets)").toArray().some((c) => c.name === "major")) {
      sql.exec("ALTER TABLE tickets ADD COLUMN major INTEGER");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS tickets_waiting ON tickets (tc, created_at) WHERE game_id IS NULL");
    // The first v2 build kept one undated salt and its counts; staging may still hold them.
    sql.exec("DROP TABLE IF EXISTS sources");
    sql.exec("DROP TABLE IF EXISTS salt");
    sql.exec(`CREATE TABLE IF NOT EXISTS source_counts (
      day TEXT NOT NULL,
      source TEXT NOT NULL,
      tickets INTEGER NOT NULL,
      PRIMARY KEY (day, source)
    )`);
    // Builds before src/address-key.ts kept each day's HMAC salt here.
    sql.exec("DROP TABLE IF EXISTS salts");
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private ticket(seatHash: string): TicketRow | null {
    return this.sql.exec<TicketRow>("SELECT * FROM tickets WHERE seat_hash = ?", seatHash).toArray()[0] ?? null;
  }

  /** Tickets opened before [ticket]: first in, first out, as pairing orders them. */
  private static readonly OLDER = "(created_at < ? OR (created_at = ? AND rowid < ?))";

  private rowid(seatHash: string): number {
    return this.sql.exec<{ id: number }>("SELECT rowid AS id FROM tickets WHERE seat_hash = ?", seatHash).one().id;
  }

  /** The canonical Time Controls at which a Ticket opened before [ticket] waits, in offer order (2.1). */
  private waitingTimeControls(ticket: TicketRow): TimeControl[] {
    const rowid = this.rowid(ticket.seat_hash);
    const waiting = this.sql
      .exec<{ tc: string; opened: number }>(
        `SELECT tc, MIN(created_at) AS opened FROM tickets WHERE game_id IS NULL AND tc != ? AND ${Matchmaker.OLDER} GROUP BY tc`,
        ticket.tc,
        ticket.created_at,
        ticket.created_at,
        rowid,
      )
      .toArray()
      .map((r) => ({ tc: JSON.parse(r.tc) as TimeControl, opened: r.opened }));
    return offerOrder(waiting, (JSON.parse(ticket.tc) as TimeControl).days).map((w) => w.tc);
  }

  /** Records the request major a Ticket was opened, read or switched on, writing only a change. */
  private heard(ticket: TicketRow, major: number): void {
    if (ticket.major === major) return;
    this.sql.exec("UPDATE tickets SET major = ? WHERE seat_hash = ?", major, ticket.seat_hash);
    ticket.major = major;
  }

  /** Drops expired Tickets, and waiting ones last heard on a retired request major: they hold no Game. */
  private purge(now: number): void {
    this.sql.exec("DELETE FROM tickets WHERE expires_at <= ?", now);
    const served = servedOf(this.env).list.join(", ");
    this.sql.exec(`DELETE FROM tickets WHERE game_id IS NULL AND COALESCE(major, 2) NOT IN (${served})`);
  }

  /** Opens a Ticket for [seatHash], or answers its current state if it has one (W9). */
  async enter(v: string, seatHash: string, timeControl: TimeControl, source: string): Promise<Reply> {
    const now = Date.now();
    this.purge(now);
    const existing = this.ticket(seatHash);
    if (existing) {
      this.heard(existing, majorOf(v));
      return this.answer(existing, now);
    }
    const open = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE game_id IS NULL").one().n;
    if (open >= MAX_OPEN_TICKETS) return fail("matchmaker_full", "Too many players are waiting; try again later");

    this.sql.exec(
      "INSERT INTO source_counts (day, source, tickets) VALUES (?, ?, 1) ON CONFLICT (day, source) DO UPDATE SET tickets = tickets + 1",
      utcDay(now),
      source,
    );
    const tc = timeControlKey(timeControl);
    this.sql.exec(
      "INSERT INTO tickets (seat_hash, v, major, tc, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      seatHash,
      v,
      majorOf(v),
      tc,
      now,
      now + TICKET_TTL_MS,
    );
    const partner = this.sql
      .exec<TicketRow>("SELECT * FROM tickets WHERE game_id IS NULL AND tc = ? AND seat_hash != ? ORDER BY created_at, rowid LIMIT 1", tc, seatHash)
      .toArray()[0];
    if (partner) {
      this.pair(partner.seat_hash, seatHash, tc, now);
      recordEvent(this.env, "match_paired");
    } else {
      recordEvent(this.env, "match_waiting");
    }
    return this.answer(this.ticket(seatHash)!, now);
  }

  /** The Ticket of [seatHash], read on request [major]: waiting or matched, or `ticket_not_found`. */
  async status(seatHash: string, major: number): Promise<Reply> {
    const now = Date.now();
    this.purge(now);
    const ticket = this.ticket(seatHash);
    if (!ticket) return fail("ticket_not_found", "No such Ticket, or it expired");
    this.heard(ticket, major);
    return this.answer(ticket, now);
  }

  /**
   * Switches [seatHash]'s waiting Ticket to [timeControl] (2.1): it pairs with the oldest Ticket
   * opened before it that waits there, which keeps its own Time Control. `no_ticket_waiting` when
   * there is none, and the Ticket keeps waiting unchanged; a matched Ticket answers `ticket_matched`
   * with its Game, as a cancel does.
   */
  async switchTo(seatHash: string, timeControl: TimeControl, major: number): Promise<Reply> {
    const now = Date.now();
    this.purge(now);
    const ticket = this.ticket(seatHash);
    if (!ticket) return fail("ticket_not_found", "No such Ticket, or it expired");
    this.heard(ticket, major);
    if (ticket.game_id !== null) {
      const matched = await this.answer(ticket, now);
      return fail("ticket_matched", "The Ticket was already matched", matched.body as Record<string, unknown>);
    }
    const tc = timeControlKey(timeControl);
    const partner = this.sql
      .exec<TicketRow>(
        `SELECT * FROM tickets WHERE game_id IS NULL AND tc = ? AND seat_hash != ? AND ${Matchmaker.OLDER} ORDER BY created_at, rowid LIMIT 1`,
        tc,
        seatHash,
        ticket.created_at,
        ticket.created_at,
        this.rowid(seatHash),
      )
      .toArray()[0];
    if (!partner) return fail("no_ticket_waiting", "No Ticket waits at that Time Control");

    this.pair(partner.seat_hash, seatHash, tc, now);
    recordEvent(this.env, "match_paired");
    recordEvent(this.env, "match_switched");
    return this.answer(this.ticket(seatHash)!, now);
  }

  /**
   * Marks [older] and [newer] (both stored) matched into one new Game on [tc], with random sides.
   * Callers pair before their first await, so no other request can take either Ticket. The Game gets
   * the default pin, whichever majors the two Tickets came on ("Versions in v3").
   */
  private pair(older: string, newer: string, tc: string, now: number): void {
    const gameId = this.env.GAME.newUniqueId().toString();
    const olderSide = SIDES[crypto.getRandomValues(new Uint8Array(1))[0]! & 1]!;
    const pin = servedOf(this.env).defaultPin;
    const update = "UPDATE tickets SET v = ?, tc = ?, game_id = ?, side = ?, started_at = ?, expires_at = ? WHERE seat_hash = ?";
    this.sql.exec(update, pin, tc, gameId, olderSide, now, now + TICKET_TTL_MS, older);
    this.sql.exec(update, pin, tc, gameId, opponentOf(olderSide), now, now + TICKET_TTL_MS, newer);
  }

  /** Withdraws a waiting Ticket. A matched one stays, and the answer carries its Game. */
  async cancel(seatHash: string): Promise<Reply> {
    const now = Date.now();
    this.purge(now);
    const ticket = this.ticket(seatHash);
    if (!ticket) return fail("ticket_not_found", "No such Ticket, or it expired");
    if (ticket.game_id === null) {
      this.sql.exec("DELETE FROM tickets WHERE seat_hash = ?", seatHash);
      return ok({ cancelled: true });
    }
    const matched = await this.answer(ticket, now);
    return fail("ticket_matched", "The Ticket was already matched", matched.body as Record<string, unknown>);
  }

  /**
   * The pin of a matched Ticket's Game: the `v` of its oldest Ticket, as createGame reads it. A
   * pairing writes the pin on both rows, but a Ticket matched by an older build kept its own `v`.
   */
  private pinOf(gameId: string): string {
    return this.sql.exec<{ v: string }>("SELECT v FROM tickets WHERE game_id = ? ORDER BY created_at, rowid LIMIT 1", gameId).one().v;
  }

  private async answer(ticket: TicketRow, now: number): Promise<Reply> {
    if (ticket.game_id === null) {
      const waitingTimeControls = this.waitingTimeControls(ticket);
      // Absent rather than empty, so a 2.0 phone's answer is unchanged when there is nothing to list.
      return ok({ status: "waiting", ticketExpiresAt: ticket.expires_at, ...(waitingTimeControls.length ? { waitingTimeControls } : {}) });
    }
    if (!ticket.game_ready) await this.createGame(ticket.game_id);
    return ok({
      status: "matched",
      v: this.pinOf(ticket.game_id),
      gameId: ticket.game_id,
      side: ticket.side,
      timeControl: JSON.parse(ticket.tc) as TimeControl,
      startedAt: ticket.started_at,
      serverTime: now,
    });
  }

  /** Creates the matched Game; idempotent, so a failed attempt is retried by the next read of either Ticket. */
  private async createGame(gameId: string): Promise<void> {
    const tickets = this.sql.exec<TicketRow>("SELECT * FROM tickets WHERE game_id = ? ORDER BY created_at, rowid", gameId).toArray();
    const seats = Object.fromEntries(tickets.map((t) => [t.side!, t.seat_hash])) as Record<Side, string>;
    const majors = Object.fromEntries(tickets.map((t) => [t.side!, t.major ?? 2])) as Record<Side, number>;
    const first = tickets[0]!;
    const stub = this.env.GAME.get(this.env.GAME.idFromString(gameId));
    await stub.createMatched(first.v, JSON.parse(first.tc) as TimeControl, seats, first.started_at!, majors);
    this.sql.exec("UPDATE tickets SET game_ready = 1 WHERE game_id = ?", gameId);
  }

  /** Writes [day]'s summary to Analytics Engine, then deletes the counts of that day and before. */
  summarize(day: string): MatchmakerDay {
    const rows = this.sql.exec<{ tickets: number }>("SELECT tickets FROM source_counts WHERE day = ?", day).toArray();
    const tickets = rows.reduce((sum, r) => sum + r.tickets, 0);
    const top = rows.reduce((max, r) => Math.max(max, r.tickets), 0);
    const summary = { tickets, sources: rows.length, topShare: tickets === 0 ? 0 : top / tickets };
    recordMatchmakerDay(this.env, day, summary.tickets, summary.sources, summary.topShare);
    this.sql.exec("DELETE FROM source_counts WHERE day <= ?", day);
    return summary;
  }
}
