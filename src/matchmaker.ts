// The Matchmaker: one Durable Object pairing Find an opponent Tickets, first in first out among
// Tickets with the same Time Control. Two paired Tickets' seat-secret hashes become the two Seats
// of a new Game, so neither phone needs anything more than the secret it chose.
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
  /** The request major the Ticket was last opened or read on; null in Tickets older than the column, all opened on major 2. */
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

  /** Records the request major a Ticket was opened or read on, writing only a change. */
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
    const partner = this.sql
      .exec<TicketRow>("SELECT * FROM tickets WHERE game_id IS NULL AND tc = ? ORDER BY created_at, rowid LIMIT 1", tc)
      .toArray()[0];
    if (!partner) {
      this.sql.exec(
        "INSERT INTO tickets (seat_hash, v, major, tc, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        seatHash,
        v,
        majorOf(v),
        tc,
        now,
        now + TICKET_TTL_MS,
      );
      recordEvent(this.env, "match_waiting");
      return this.answer(this.ticket(seatHash)!, now);
    }

    // Both Tickets become matched before the first await, so no other request can take the partner.
    // The Game gets the default pin, whichever majors the two Tickets came on ("Versions in v3").
    const gameId = this.env.GAME.newUniqueId().toString();
    const pin = servedOf(this.env).defaultPin;
    const partnerSide = SIDES[crypto.getRandomValues(new Uint8Array(1))[0]! & 1]!;
    this.sql.exec(
      "UPDATE tickets SET v = ?, game_id = ?, side = ?, started_at = ?, expires_at = ? WHERE seat_hash = ?",
      pin,
      gameId,
      partnerSide,
      now,
      now + TICKET_TTL_MS,
      partner.seat_hash,
    );
    this.sql.exec(
      "INSERT INTO tickets (seat_hash, v, major, tc, created_at, expires_at, game_id, side, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      seatHash,
      pin,
      majorOf(v),
      tc,
      now,
      now + TICKET_TTL_MS,
      gameId,
      opponentOf(partnerSide),
      now,
    );
    recordEvent(this.env, "match_paired");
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

  private async answer(ticket: TicketRow, now: number): Promise<Reply> {
    if (ticket.game_id === null) return ok({ status: "waiting", ticketExpiresAt: ticket.expires_at });
    if (!ticket.game_ready) await this.createGame(ticket.game_id);
    return ok({
      status: "matched",
      v: ticket.v,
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
