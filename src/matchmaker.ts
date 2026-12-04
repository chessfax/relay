// The Matchmaker: one Durable Object pairing Find an opponent Tickets, first in first out among
// Tickets with the same Time Control. Two paired Tickets' seat-secret hashes become the two Seats
// of a new Game, so neither phone needs anything more than the secret it chose.
//
// It also counts Tickets per source for the daily summary, under an HMAC keyed by a random salt made
// for each UTC day, which never leaves this object and is deleted, with the day's counts, once the
// day's summary is written.

import { DurableObject } from "cloudflare:workers";
import { recordEvent, recordMatchmakerDay } from "./analytics";
import { utcDay } from "./log";
import { MAX_OPEN_TICKETS, SIDES, TICKET_TTL_MS, fail, ok, opponentOf, timeControlKey, type Reply, type Side, type TimeControl } from "./protocol";

interface TicketRow {
  seat_hash: string;
  v: string;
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
    sql.exec("CREATE TABLE IF NOT EXISTS salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL)");
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private ticket(seatHash: string): TicketRow | null {
    return this.sql.exec<TicketRow>("SELECT * FROM tickets WHERE seat_hash = ?", seatHash).toArray()[0] ?? null;
  }

  private purge(now: number): void {
    this.sql.exec("DELETE FROM tickets WHERE expires_at <= ?", now);
  }

  /** Opens a Ticket for [seatHash], or answers its current state if it has one (W9). */
  async enter(v: string, seatHash: string, timeControl: TimeControl, clientKey: string): Promise<Reply> {
    const counted = await this.sourceOf(clientKey);
    const now = Date.now();
    this.purge(now);
    const existing = this.ticket(seatHash);
    if (existing) return this.answer(existing, now);
    const open = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE game_id IS NULL").one().n;
    if (open >= MAX_OPEN_TICKETS) return fail("matchmaker_full", "Too many players are waiting; try again later");

    // A salt deleted during the await belongs to a day already summarized: the Ticket goes uncounted.
    if (this.saltOf(counted.day) === counted.salt) {
      this.sql.exec(
        "INSERT INTO source_counts (day, source, tickets) VALUES (?, ?, 1) ON CONFLICT (day, source) DO UPDATE SET tickets = tickets + 1",
        counted.day,
        counted.source,
      );
    }
    const tc = timeControlKey(timeControl);
    const partner = this.sql
      .exec<TicketRow>("SELECT * FROM tickets WHERE game_id IS NULL AND tc = ? ORDER BY created_at, rowid LIMIT 1", tc)
      .toArray()[0];
    if (!partner) {
      this.sql.exec(
        "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        seatHash,
        v,
        tc,
        now,
        now + TICKET_TTL_MS,
      );
      recordEvent(this.env, "match_waiting");
      return this.answer(this.ticket(seatHash)!, now);
    }

    // Both Tickets become matched before the first await, so no other request can take the partner.
    const gameId = this.env.GAME.newUniqueId().toString();
    const partnerSide = SIDES[crypto.getRandomValues(new Uint8Array(1))[0]! & 1]!;
    this.sql.exec(
      "UPDATE tickets SET game_id = ?, side = ?, started_at = ?, expires_at = ? WHERE seat_hash = ?",
      gameId,
      partnerSide,
      now,
      now + TICKET_TTL_MS,
      partner.seat_hash,
    );
    this.sql.exec(
      "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at, game_id, side, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      seatHash,
      v,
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

  /** The Ticket of [seatHash]: waiting or matched, or `ticket_not_found`. */
  async status(seatHash: string): Promise<Reply> {
    const now = Date.now();
    this.purge(now);
    const ticket = this.ticket(seatHash);
    if (!ticket) return fail("ticket_not_found", "No such Ticket, or it expired");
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
    const first = tickets[0]!;
    const stub = this.env.GAME.get(this.env.GAME.idFromString(gameId));
    await stub.createMatched(first.v, JSON.parse(first.tc) as TimeControl, seats, first.started_at!);
    this.sql.exec("UPDATE tickets SET game_ready = 1 WHERE game_id = ?", gameId);
  }

  private saltOf(day: string): string | undefined {
    return this.sql.exec<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", day).toArray()[0]?.salt;
  }

  /** The source key [clientKey] counts under today: an HMAC under today's salt, made on the day's first use. */
  private async sourceOf(clientKey: string): Promise<{ day: string; salt: string; source: string }> {
    const day = utcDay(Date.now());
    let salt = this.saltOf(day);
    if (!salt) {
      salt = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.sql.exec("DELETE FROM salts WHERE day < ?", day);
      this.sql.exec("INSERT INTO salts (day, salt) VALUES (?, ?)", day, salt);
    }
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(clientKey));
    return { day, salt, source: [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("") };
  }

  /** Writes [day]'s summary to Analytics Engine, then deletes the counts and salts of that day and before. */
  summarize(day: string): MatchmakerDay {
    const rows = this.sql.exec<{ tickets: number }>("SELECT tickets FROM source_counts WHERE day = ?", day).toArray();
    const tickets = rows.reduce((sum, r) => sum + r.tickets, 0);
    const top = rows.reduce((max, r) => Math.max(max, r.tickets), 0);
    const summary = { tickets, sources: rows.length, topShare: tickets === 0 ? 0 : top / tickets };
    recordMatchmakerDay(this.env, day, summary.tickets, summary.sources, summary.topShare);
    this.sql.exec("DELETE FROM source_counts WHERE day <= ?", day);
    this.sql.exec("DELETE FROM salts WHERE day <= ?", day);
    return summary;
  }
}
