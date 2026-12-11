// One Correspondence Game: its Seats, its invite and its log of Game Events (ADR 0002).
//
// Every operation reads and writes SQLite synchronously between two awaits, so the Durable Object's
// single thread serialises them: an append races nothing, and a cancel and a redeem of the same
// invite can't both win. Secrets arrive already hashed (the Worker hashes them), and live() is
// synchronous, so no await splits a check from its write (a test in invite.test.ts holds this).
//
// Every append is judged by the rules module of the Game's kind (src/rules/, ADR 0002 as amended):
// its state after the latest entry is stored in the `rules` table, in the same transaction as the
// entry, so judging costs one entry, not a replay. The module and the hash are synchronous.
//
// A v2 Game (one with a timeControl) also decides time: once the side to move's Deadline has
// passed, the next request or the alarm closes the log with `ended`. The one await that decision
// needs (asking the Heartbeat) comes before an operation's own reads, which then start over.

import { DurableObject } from "cloudflare:workers";
import { clientWord, recordEvent, recordRefusal, recordSeatMajor, type ClientWord, type RequestMajor } from "./analytics";
import { MAJOR_HEADER, SEAT_HASH_HEADER } from "./forward";
import { COMMONS, publicLogOf } from "./community";
import { GAP_MS, type Grace } from "./heartbeat";
import { dayNumbers, nextUtcMidnight, utcDay, type LogEntry } from "./log";
import { PINS, gatePin, servedOf, type Major } from "./majors";
import {
  CAPPED_KINDS,
  DAY_MS,
  INVITE_TTL_MS,
  MAX_ENTRIES,
  MAX_WS_MESSAGE_BYTES,
  PRESENCE_TIMEOUT_MS,
  RETENTION_MS,
  SIDES,
  TERMINAL_KINDS,
  TIMELESS_KINDS,
  TIME_RESULT_WAIT_MS,
  fail,
  majorOf,
  ok,
  opponentOf,
  sideOfPly,
  type Append,
  type CreateRequest,
  type Ended,
  type Entry,
  type InviteKind,
  type Kind,
  type Reply,
  type Result,
  type Side,
  type TimeControl,
} from "./protocol";
import { DEFAULT_KIND, RULES, isGameKind, type Judged } from "./rules";
import { unsealText } from "./notes/keys";
import { SEAL_TICKET, notesOf, type NoteSeat, type Result as NoteResult, type Shown } from "./notes/store";
import { SeatLedger } from "./seat-ledger";
import { sha256Hex } from "./secrets";

/** How soon the alarm retries sending a finished Game to the Public Log after a failed send. */
const PUBLISH_RETRY_MS = 60_000;
/** How long the alarm waits for the Public Log to acknowledge an entry before counting the send as failed. */
const PUBLISH_TIMEOUT_MS = 30_000;
/** How long a cancelled Game's tombstone answers `cancelled: true` (protocol.md "What the Relay keeps (v3.5)"). */
const TOMBSTONE_MS = 30 * DAY_MS;
/** Every table a Game keeps; a cancel drops them all and keeps only its tombstone. */
const GAME_TABLES = ["entries", "rules", "meta", "seat_ledger"] as const;

/** All a cancelled Game leaves behind (protocol.md "v3.5", PV81). */
interface Tombstone {
  cancelledAt: number;
  /** When the alarm deletes the tombstone, once no result waits to be written. */
  deleteAt: number;
  /** The sealed NoteSeat of each token whose `unrated` result is still to be written. */
  unwritten: string[];
  /** When the alarm next retries them; null while none waits. */
  retryAt: number | null;
}

const tombstoneAlarm = (t: Tombstone): number => Math.min(t.deleteAt, t.retryAt ?? Infinity);

interface Meta {
  v: string;
  gameId: string;
  createdAt: number;
  daysPerMove: number;
  creatorSide: Side;
  /** SHA-256 of each Seat's secret; the joining Seat is null until the invite is redeemed. */
  seats: Record<Side, string | null>;
  /** The open invite; null once redeemed. */
  invite: { kind: InviteKind; hash: string; expiresAt: number } | null;
  /** The redeemed invite's hash, so a wrong token still gets invite_not_found and the right one invite_used. */
  usedInviteHash: string | null;
  startedAt: number | null;
  /** When the alarm deletes the Game. */
  deleteAt: number;
  latestSeq: number;
  latestPly: number;
  lastMoveAt: number | null;
  closed: boolean;
  /** The Seat whose draw offer is open, from kinds alone (R1). */
  openDrawBy: Side | null;
  rematch: { offeredBy: Side; gameId: string; answer: "accept" | "decline" | null } | null;
  // The fields below exist on v2 Games only.
  timeControl?: TimeControl;
  ended?: Ended | null;
  endedAt?: number | null;
  /** The Deadline that ran out, for the time_up answers after a close by time. */
  timeUpDeadline?: number | null;
  /** When the alarm next decides the side to move's time; null means at the unextended Deadline. */
  timeCheckAt?: number | null;
  /** The highest seq each Seat has received in a read (its `since` or the entries returned), for forgetting `contact`. */
  readSeq?: Record<Side, number>;
  /** The highest `since` each Seat has sent in a read, for forgetting `contactKey` (PV70); absent on Games from before 3.2. */
  heldSeq?: Record<Side, number>;
  /** False while a finished Game with Moves is still to be sent to the Public Log. */
  published?: boolean;
  /** When the alarm next sends the unpublished Game to the Public Log. */
  publishAt?: number | null;
  /**
   * The time rule's Result, taken when a Game the referee judges closes by time (PV86): its Public Log
   * entry carries it and is sent at once. `ended.result` still waits for a phone's `timeResult` (PV36).
   */
  timeRule?: Result | null;
  // The fields below exist on Games paired from at least one Ticket opened with a note (protocol 3.4).
  /** Each Seat's NoteSeat (its token and the numbers its note showed), sealed; null for a Seat without a note. */
  notes?: Record<Side, string | null>;
  /** The seq of the Opponent's latest `move` entry sent to each Seat, in a read or on the live socket. */
  sentMove?: Record<Side, number>;
  /** The Game's latest seq when the referee last refused an entry of each Seat; -1 for never. */
  refusedAt?: Record<Side, number>;
  /** True once the referee left an entry unjudged (marked not judged, or the module failed). */
  unjudged?: boolean;
  /** Decided when the Game closes ("Which Games are rated", "The conduct count"). */
  rating?: { rated: boolean; score: Record<Side, 0 | 1 | 2>; conduct: Record<Side, 0 | 1> };
  /** False while a result is still to be written to the store of notes; the alarm retries at resultsRetryAt. */
  resultsWritten?: boolean;
  resultsRetryAt?: number | null;
}

interface EntryRow {
  seq: number;
  ply: number;
  side: Side;
  kind: Kind;
  uci: string | null;
  end_game: number | null;
  hash: string;
  v: string;
  rematch_game: string | null;
  rematch_token: string | null;
  server_time: number;
  // Undefined at runtime in the tables of Games created before major 2.
  result: Result | null;
  /** A contactOffer's value, of the field `contact_field` names, until it is forgotten. */
  contact: string | null;
  /** Which field `contact` holds; null on rows from before 3.2, which hold `contact`. */
  contact_field: ContactField | null;
  contact_forgotten: number | null;
  [key: string]: SqlStorageValue;
}

/** The two fields a contactOffer may carry: v2's half, or from 3.2 a Contact key. */
type ContactField = "contact" | "contactKey";

/**
 * Which watermark forgets each field once both Seats pass it. A half goes once both have received it
 * (PV20); a Contact key only once both have said so in a read's `since`, since the answer that carries
 * it can be lost on the way (PV70).
 */
const FORGOTTEN_PAST: Record<ContactField, "readSeq" | "heldSeq"> = { contact: "readSeq", contactKey: "heldSeq" };

const contactOf = (e: Pick<Entry, "contact" | "contactKey">): { field: ContactField; value: string } | null =>
  e.contactKey !== undefined ? { field: "contactKey", value: e.contactKey } : e.contact !== undefined ? { field: "contact", value: e.contact } : null;

interface SocketAttachment {
  side: Side;
  /** When the Relay last heard from this socket (open or ping). */
  lastSeen: number;
  /** The request major and client word of the upgrade, for the refusals the socket counts. */
  major: RequestMajor;
  client: ClientWord;
}

/**
 * The most Moves the referee replays in one append to build the state of a Game that has none (one
 * created before the referee) or a stale one (left behind by a rollback to a Relay without it).
 */
const REBUILD_MAX_PLY = 150;
/** The seq of a rules row the next append must rebuild (no entry has it). */
const STALE_SEQ = -1;

/** The `rules` row: the Game's kind, the seq its state follows, and the state; null when not judged. */
interface RulesRow {
  kind: string;
  seq: number;
  state: string | null;
  [key: string]: SqlStorageValue;
}

/** Closes a socket because another socket of the same Seat replaced it. */
const CLOSE_REPLACED = 4001;
/** Closes a socket because its Game was deleted. */
const CLOSE_DELETED = 4004;

export class CorrespondenceGame extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A v2 Game from before 3.2 gets the column that says which field a contactOffer holds.
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(entries)").toArray().map((c) => c.name);
    if (columns.includes("contact") && !columns.includes("contact_field")) this.sql.exec("ALTER TABLE entries ADD COLUMN contact_field TEXT");
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private get ledger(): SeatLedger {
    return new SeatLedger(this.sql);
  }

  // Tables are created by create(), never by a read: a guessed Invite Code must leave nothing behind.
  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
  }

  private readMeta(): Meta | null {
    if (!this.exists()) return null;
    const row = this.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").toArray()[0];
    return row ? (JSON.parse(row.json) as Meta) : null;
  }

  private writeMeta(meta: Meta): void {
    this.sql.exec("INSERT OR REPLACE INTO meta (id, json) VALUES (1, ?)", JSON.stringify(meta));
  }

  /**
   * The Game, or null if it doesn't exist. An invite past its expiry deletes its Game on sight.
   * Synchronous on purpose: an `await` here would let a concurrent cancel or redeem run between an
   * operation's read of the Game and its write, and both could win.
   */
  private live(now: number): Meta | null {
    const meta = this.readMeta();
    if (meta?.invite && now >= meta.invite.expiresAt) {
      void this.wipe();
      return null;
    }
    return meta;
  }

  /**
   * Deletes the Game. The tables are dropped before the first `await`, so from the moment wipe() is
   * called no other operation can see the Game; the alarm and the rest of storage follow.
   */
  private async wipe(): Promise<void> {
    this.ctx.storage.transactionSync(() => this.dropTables());
    this.closeSockets("game deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private dropTables(): void {
    for (const table of GAME_TABLES) this.sql.exec(`DROP TABLE IF EXISTS ${table}`);
  }

  private closeSockets(reason: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_DELETED, reason);
      } catch {
        // Already closed.
      }
    }
  }

  private readTombstone(): Tombstone | null {
    const table = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tombstone'").toArray().length > 0;
    const row = table ? this.sql.exec<{ json: string }>("SELECT json FROM tombstone WHERE id = 1").toArray()[0] : undefined;
    return row ? (JSON.parse(row.json) as Tombstone) : null;
  }

  private writeTombstone(t: Tombstone): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS tombstone (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)");
    this.sql.exec("INSERT OR REPLACE INTO tombstone (id, json) VALUES (1, ?)", JSON.stringify(t));
  }

  /** The answer for a Game this object does not hold: [code], with `cancelled: true` while a cancel's tombstone lasts. */
  private gone(code: "game_not_found" | "invite_not_found", now: number): Reply {
    const tomb = this.readTombstone();
    if (tomb && now < tomb.deleteAt) return fail(code, "This Game was cancelled before its first Move", { cancelled: true });
    return code === "game_not_found" ? fail(code, "No such Game") : fail(code, "No such invite, or it expired or was cancelled");
  }

  /**
   * The Seat whose secret hashes to [secretHash], or null. With [major], the request's, it also notes
   * the major the Seat was heard on, before any later check refuses the request.
   */
  private seatOf(meta: Meta, secretHash: string, major?: number): Side | null {
    const side = meta.seats.white === secretHash ? "white" : meta.seats.black === secretHash ? "black" : null;
    if (side && PINS.includes(major as Major)) this.ledger.note(side, major as Major);
    return side;
  }

  /** Creates the tables and stores [meta]. The v2 columns are there in every Game created since major 2. */
  private store(meta: Meta): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)");
      this.sql.exec(`CREATE TABLE entries (
        seq INTEGER PRIMARY KEY,
        ply INTEGER NOT NULL,
        side TEXT NOT NULL,
        kind TEXT NOT NULL,
        uci TEXT,
        end_game INTEGER,
        hash TEXT NOT NULL,
        v TEXT NOT NULL,
        rematch_game TEXT,
        rematch_token TEXT,
        server_time INTEGER NOT NULL,
        result TEXT,
        contact TEXT,
        contact_field TEXT,
        contact_forgotten INTEGER
      )`);
      this.writeRules({ kind: DEFAULT_KIND, seq: 0, state: RULES[DEFAULT_KIND].start() });
      this.writeMeta(meta);
    });
  }

  private writeRules(row: RulesRow): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY CHECK (id = 1), kind TEXT NOT NULL, seq INTEGER NOT NULL, state TEXT)");
    this.sql.exec("INSERT OR REPLACE INTO rules (id, kind, seq, state) VALUES (1, ?, ?, ?)", row.kind, row.seq, row.state);
  }

  private readRules(): RulesRow | null {
    const table = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rules'").toArray().length > 0;
    return table ? (this.sql.exec<RulesRow>("SELECT kind, seq, state FROM rules WHERE id = 1").toArray()[0] ?? null) : null;
  }

  /**
   * The referee (protocol.md "v3.1"): [e] judged by the rules module of the Game's kind. A refusal, or
   * the `rules` row to store with the entry. Only a row at the Game's latest seq is trusted: its state,
   * or null for a Game marked not judged. Any other (no row: a Game from before the referee; a stale
   * one: after a rollback, or after the module failed) is rebuilt from the stored entries when the Game
   * has at most REBUILD_MAX_PLY Moves; otherwise, or when the stored entries themselves are refused,
   * the Game is marked not judged and keeps 3.0's checks. A state rebuilt for an entry that is then
   * refused is kept, so a retry does not replay the Game again. A module that throws is not allowed to
   * refuse: the entry gets 3.0's checks, and the row is left stale so the next append rebuilds.
   */
  private judge(meta: Meta, side: Side, e: Append): { refused: Reply } | { row: RulesRow } {
    const stored = this.readRules();
    const kind = stored?.kind ?? DEFAULT_KIND;
    try {
      if (!isGameKind(kind)) throw new Error(`no rules module for ${kind}`);
      const module = RULES[kind];
      const current = stored !== null && stored.seq === meta.latestSeq;
      let state = current ? stored.state : this.rebuild(meta, module);
      if (state === null) {
        if (!current) recordEvent(this.env, "referee_unjudged");
        return { row: { kind, seq: e.seq, state: null } };
      }
      const verdict = module.judge(state, judgedOf(e, side));
      if (!verdict.ok) {
        if (!current) this.writeRules({ kind, seq: meta.latestSeq, state });
        recordEvent(this.env, `referee_refused:${verdict.code}`);
        return { refused: fail(verdict.code, REFUSALS[verdict.code], verdict.extra) };
      }
      state = verdict.state;
      return { row: { kind, seq: e.seq, state } };
    } catch {
      recordEvent(this.env, "referee_failed");
      return { row: { kind, seq: STALE_SEQ, state: null } };
    }
  }

  /**
   * The time rule's Result for a Game closed by time with no `timeResult` (PV68, PV86), from the rules state
   * at the Game's latest entry, rebuilt as the referee would when the row is missing or stale. A state
   * rebuilt is kept as the row at the latest entry, as judge() keeps one, so an append in the same
   * request (a `timeResult` past the Deadline) doesn't replay the Game again. Null for a Game marked
   * not judged, one too long to rebuild, or a module that fails: the side that ran out loses, as before.
   */
  private projectedTimeResult(meta: Meta): Result | null {
    const stored = this.readRules();
    const kind = stored?.kind ?? DEFAULT_KIND;
    if (!isGameKind(kind)) return null;
    try {
      const module = RULES[kind];
      const current = stored !== null && stored.seq === meta.latestSeq;
      const state = current ? stored.state : this.rebuild(meta, module);
      if (state === null) return null;
      if (!current) this.writeRules({ kind, seq: meta.latestSeq, state });
      const result = module.timeResult(state);
      return result === "1-0" || result === "0-1" || result === "1/2-1/2" ? result : null;
    } catch {
      return null;
    }
  }

  /** The state after the Game's stored entries, or null when it has too many Moves or the rules refuse one. */
  private rebuild(meta: Meta, module: (typeof RULES)[keyof typeof RULES]): string | null {
    if (meta.latestPly > REBUILD_MAX_PLY) return null;
    let state = module.start();
    for (const row of this.sql.exec<EntryRow>("SELECT * FROM entries ORDER BY seq")) {
      const verdict = module.judge(state, judgedOf(this.toEntry(meta, row), row.side));
      if (!verdict.ok) return null;
      state = verdict.state;
    }
    return state;
  }

  private newMeta(v: string, daysPerMove: number, timeControl: TimeControl | undefined, creatorSide: Side, now: number): Meta {
    const meta: Meta = {
      v,
      gameId: this.ctx.id.toString(),
      createdAt: now,
      daysPerMove,
      creatorSide,
      seats: { white: null, black: null },
      invite: null,
      startedAt: null,
      deleteAt: now + INVITE_TTL_MS,
      latestSeq: 0,
      latestPly: 0,
      lastMoveAt: null,
      closed: false,
      openDrawBy: null,
      rematch: null,
      usedInviteHash: null,
    };
    if (timeControl) {
      Object.assign(meta, {
        timeControl,
        ended: null,
        endedAt: null,
        timeUpDeadline: null,
        timeCheckAt: null,
        readSeq: { white: 0, black: 0 },
        heldSeq: { white: 0, black: 0 },
        published: true,
      } satisfies Partial<Meta>);
    }
    return meta;
  }

  /** `daysPerMove` on a v1 Game, `timeControl` on a v2 one, where a response carries the timing. */
  private timing(meta: Meta): { daysPerMove: number } | { timeControl: TimeControl } {
    return meta.timeControl ? { timeControl: meta.timeControl } : { daysPerMove: meta.daysPerMove };
  }

  // ---- RPC, called by the Worker ----------------------------------------------------------

  /**
   * Creates the Game, pinned `req.v`, for a request on [major] (a v3 create may pin another major).
   * Returns null if this Durable Object already holds one (an Invite Code collision).
   */
  async create(req: CreateRequest, seatHash: string, inviteHash: string, major: number = majorOf(req.v)): Promise<Reply | null> {
    if (this.exists() || this.readTombstone()) return null;
    const now = Date.now();
    const meta = this.newMeta(req.v, req.daysPerMove, req.timeControl, req.side, now);
    meta.invite = { kind: req.invite, hash: inviteHash, expiresAt: now + INVITE_TTL_MS };
    meta.seats[req.side] = seatHash;
    this.store(meta);
    this.ledger.note(req.side, major as Major);
    await this.arm(meta);
    recordEvent(this.env, "game_created");
    return ok(this.created(meta, now), 201);
  }

  private created(meta: Meta, now: number) {
    return {
      v: meta.v,
      gameId: meta.gameId,
      side: meta.creatorSide,
      ...this.timing(meta),
      // A Contact Invite retry after the redeem answers the same body (PV22): the expiry it was opened with.
      inviteExpiresAt: meta.invite?.expiresAt ?? meta.createdAt + INVITE_TTL_MS,
      serverTime: now,
    };
  }

  /**
   * Creates the Game behind a Contact Invite, whose creator chose its own seat secret: a retry with
   * that secret answers the same Game (`200`), and another secret gets `invite_used` while the
   * Game lasts. An expired invite's Game is gone, so its id can be used again.
   */
  async createContact(req: CreateRequest, seatHash: string, inviteHash: string, major: number = majorOf(req.v)): Promise<Reply> {
    const now = Date.now();
    if (this.readTombstone()) return this.gone("invite_not_found", now);
    const expired = this.readMeta();
    // Wiped in full before the id is used again: live() leaves the rest of a wipe running.
    if (expired?.invite && now >= expired.invite.expiresAt) await this.ctx.blockConcurrencyWhile(() => this.wipe());
    const meta = this.live(now);
    if (!meta) return (await this.create(req, seatHash, inviteHash, major))!;
    if (this.seatOf(meta, seatHash, major) === meta.creatorSide) return ok(this.created(meta, now));
    return fail("invite_used", "This Contact Invite is already in use");
  }

  /** What a phone needs before redeeming an open Contact Invite: the Time Control and its own side. */
  async inviteInfo(inviteHash: string): Promise<Reply> {
    const now = Date.now();
    const meta = this.live(now);
    if (!meta) return this.gone("invite_not_found", now);
    if (!meta.invite || meta.invite.hash !== inviteHash || !meta.timeControl) {
      return fail("invite_not_found", "No such invite, or it expired or was cancelled");
    }
    return ok({ timeControl: meta.timeControl, side: opponentOf(meta.creatorSide), inviteExpiresAt: meta.invite.expiresAt });
  }

  /**
   * Creates a Game the Matchmaker paired, already started, each Seat heard on its Ticket's [majors].
   * Idempotent: the Matchmaker retries it.
   */
  async createMatched(
    v: string,
    timeControl: TimeControl,
    seats: Record<Side, string>,
    startedAt: number,
    majors: Record<Side, number> = { white: majorOf(v), black: majorOf(v) },
    notes: Record<Side, string | null> = { white: null, black: null },
  ): Promise<void> {
    // A retry after a cancel must not bring the Game back.
    if (this.exists() || this.readTombstone()) return;
    const meta = this.newMeta(v, timeControl.days, timeControl, "white", startedAt);
    meta.seats = { ...seats };
    if (notes.white !== null || notes.black !== null) {
      Object.assign(meta, { notes, sentMove: { white: 0, black: 0 }, refusedAt: { white: -1, black: -1 } } satisfies Partial<Meta>);
    }
    meta.startedAt = startedAt;
    meta.deleteAt = startedAt + RETENTION_MS;
    this.store(meta);
    for (const side of ["white", "black"] as const) this.ledger.note(side, majors[side] as Major);
    await this.arm(meta);
    recordEvent(this.env, "game_created");
  }

  /**
   * Takes the open Seat with the invite whose SHA-256 is [inviteHash], for the phone whose chosen seat
   * secret hashes to [seatHash] (W9). A repeat with the same invite and the same secret, after a lost
   * response, answers the same Seat again; the same invite with another secret is `invite_used`.
   */
  async redeem(v: string, inviteHash: string, seatHash: string): Promise<Reply> {
    const now = Date.now();
    const meta = this.live(now);
    if (!meta) return this.gone("invite_not_found", now);
    const notFound = fail("invite_not_found", "No such invite, or it expired or was cancelled");
    const side = opponentOf(meta.creatorSide);
    const seated = () =>
      ok({ v: meta.v, gameId: meta.gameId, side, ...this.timing(meta), startedAt: meta.startedAt, serverTime: now });
    if (!meta.invite) {
      if (meta.usedInviteHash !== inviteHash) return notFound;
      return this.seatOf(meta, seatHash, majorOf(v)) === side ? seated() : fail("invite_used", "This invite was already used");
    }
    if (meta.invite.hash !== inviteHash) return notFound;
    const mismatch = gatePin(majorOf(v), meta.v);
    if (mismatch) return mismatch;
    // The two Seats hold different secrets, or one bearer could act as either.
    if (meta.seats[meta.creatorSide] === seatHash) return fail("bad_request", "Choose a fresh seat secret");
    meta.seats[side] = seatHash;
    meta.usedInviteHash = meta.invite.hash;
    meta.invite = null;
    meta.startedAt = now;
    meta.deleteAt = now + RETENTION_MS;
    this.writeMeta(meta);
    this.ledger.note(side, majorOf(v) as Major);
    await this.arm(meta);
    recordEvent(this.env, "invite_redeemed");
    return seated();
  }

  /** Cancels the open invite and deletes the Game (G2). Only the creator's Seat can. */
  async cancel(secretHash: string, major?: number): Promise<Reply> {
    const now = Date.now();
    const meta = this.live(now);
    if (!meta) return this.gone("game_not_found", now);
    if (this.seatOf(meta, secretHash, major) !== meta.creatorSide) return fail("bad_seat_secret", "Only the creator can cancel");
    const mismatch = major === undefined ? null : gatePin(major, meta.v);
    if (mismatch) return mismatch;
    if (!meta.invite) return fail("invite_redeemed", "The invite was already redeemed; the Game has started");
    await this.wipe();
    return ok({ cancelled: true, gameId: meta.gameId });
  }

  /**
   * Cancels the started Game before White's first Move (protocol.md "Cancelling a Game", PV81): no
   * Result, no Public Log, each token `unrated`. The checks and the tombstone run with no await between
   * them, so a first Move is stored either before them (`move_played`) or never.
   */
  async cancelGame(secretHash: string): Promise<Reply> {
    const now = Date.now();
    const deadline = await this.settleTime(now);
    const meta = this.live(now);
    if (!meta) return this.gone("game_not_found", now);
    const side = this.seatOf(meta, secretHash, 3);
    if (!side) return fail("bad_seat_secret", "This seat secret belongs to neither Seat of this Game");
    if (meta.invite) return fail("game_not_started", "Nobody has redeemed the invite yet");
    if (majorOf(meta.v) === 1) return fail("version_mismatch", `This Game uses protocol ${meta.v}, which has no cancel`, { gameV: meta.v });
    if (meta.closed && meta.ended?.reason !== "time") return fail("game_closed", "The log is closed");
    if (meta.ended?.reason === "time") {
      return fail("time_up", `${meta.ended.side}'s time ran out`, { deadline: meta.timeUpDeadline, side: meta.ended.side });
    }
    if (deadline !== null && now >= deadline) {
      const toMove = sideOfPly(meta.latestPly + 1);
      return fail("time_up", `${toMove}'s time ran out`, { deadline, side: toMove });
    }
    if (meta.latestPly > 0) return fail("move_played", "White's first Move is in the log, so the Game goes on");
    // A rated Game: only Black, and only once White has gone min(24 h, half the first-move time) without moving (PV81).
    if (meta.notes?.white && meta.notes.black) {
      if (side === "white") return fail("cancel_not_allowed", "Only Black can cancel a rated Game");
      const opensAt = meta.startedAt! + Math.min(DAY_MS, (meta.daysPerMove * DAY_MS) / 2);
      if (now < opensAt) return fail("cancel_too_early", "Black can cancel this rated Game once White has waited this long without moving", { opensAt });
    }

    const tomb: Tombstone = {
      cancelledAt: now,
      deleteAt: now + TOMBSTONE_MS,
      unwritten: SIDES.map((s) => meta.notes?.[s] ?? null).filter((sealed) => sealed !== null),
      retryAt: null,
    };
    this.ctx.storage.transactionSync(() => {
      this.dropTables();
      this.writeTombstone(tomb);
    });
    // Called before any await, so the alarm commits with the tombstone.
    const armed = this.ctx.storage.setAlarm(tombstoneAlarm(tomb));
    this.closeSockets("game cancelled");
    await armed;
    recordEvent(this.env, "game_cancelled");
    await this.writeUnrated();
    return ok({ cancelled: true, gameId: meta.gameId });
  }

  /** Writes `unrated` for each token the tombstone still holds; the alarm retries what fails. */
  private async writeUnrated(): Promise<void> {
    const tomb = this.readTombstone();
    if (!tomb?.unwritten.length) return;
    const left: string[] = [];
    for (const sealed of tomb.unwritten) {
      try {
        const seat = await unsealText<NoteSeat>(this.env, SEAL_TICKET, sealed);
        await notesOf(this.env).writeResult(seat.token, { outcome: "unrated" });
      } catch {
        left.push(sealed);
      }
    }
    const fresh = this.readTombstone();
    if (!fresh) return;
    fresh.unwritten = left;
    fresh.retryAt = left.length ? Date.now() + PUBLISH_RETRY_MS : null;
    this.writeTombstone(fresh);
    await this.ctx.storage.setAlarm(tombstoneAlarm(fresh));
  }

  /** The Game as its Seat [secretHash] sees it, with the entries after [since]. */
  async read(secretHash: string, since: number, major: number): Promise<Reply> {
    const now = Date.now();
    const deadline = await this.settleTime(now);
    const meta = this.live(now);
    if (!meta) return this.gone("game_not_found", now);
    const side = this.seatOf(meta, secretHash, major);
    if (!side) return fail("bad_seat_secret", "This seat secret belongs to neither Seat of this Game");
    const mismatch = gatePin(major, meta.v);
    if (mismatch) return mismatch;
    const entries = this.sql
      .exec<EntryRow>("SELECT * FROM entries WHERE seq > ? ORDER BY seq", since)
      .toArray()
      .map((row) => this.toEntry(meta, row));
    // A read with `since = s` says the phone holds every entry up to s, its own appends included (PV20).
    if (meta.timeControl) this.received(meta, side, Math.min(since, meta.latestSeq), entries.at(-1)?.seq);
    if (meta.notes) this.sentMoves(meta, side, entries);
    const rating = major === 3 ? await this.ratingOf(meta) : null;
    return ok({
      v: meta.v,
      gameId: meta.gameId,
      status: meta.invite ? "waiting" : meta.closed ? "closed" : "active",
      side,
      ...this.timing(meta),
      createdAt: meta.createdAt,
      startedAt: meta.startedAt,
      inviteExpiresAt: meta.invite?.expiresAt ?? null,
      latestSeq: meta.latestSeq,
      latestPly: meta.latestPly,
      openDrawBy: meta.openDrawBy ?? null,
      deadline: meta.invite || meta.closed ? null : (deadline ?? deadlineOf(meta)),
      ...(meta.timeControl ? { ended: meta.ended ?? null } : {}),
      rematch: meta.rematch,
      serverTime: now,
      entries,
      ...(rating ? { rating } : {}),
    });
  }

  /**
   * Records that [side] holds the log up to [held] (its read's `since`) and has received it up to
   * [returned] (the last entry of the answer), and forgets every contactOffer value both Seats have
   * passed by its field's watermark: from then on reads say `contactForgotten`.
   */
  private received(meta: Meta, side: Side, held: number, returned: number = held): void {
    const marks = { readSeq: meta.readSeq!, heldSeq: (meta.heldSeq ??= { white: 0, black: 0 }) };
    const next = { readSeq: Math.max(held, returned), heldSeq: held };
    let moved = false;
    for (const name of ["readSeq", "heldSeq"] as const) {
      if (next[name] > marks[name][side]) {
        marks[name][side] = next[name];
        moved = true;
      }
    }
    if (!moved) return;
    this.writeMeta(meta);
    for (const [field, name] of Object.entries(FORGOTTEN_PAST)) {
      this.sql.exec(
        "UPDATE entries SET contact = NULL, contact_forgotten = 1 WHERE contact IS NOT NULL AND coalesce(contact_field, 'contact') = ? AND seq <= ?",
        field,
        Math.min(marks[name].white, marks[name].black),
      );
    }
  }

  /** Appends one Game Event (protocol/protocol.md "Appending"). [major] is the request's; v1 and v2 omit it, their `v` says it. */
  async append(secretHash: string, e: Append, major: number = majorOf(e.v)): Promise<Reply> {
    const now = Date.now();
    await this.settleTime(now);
    const meta = this.live(now);
    if (!meta) return this.gone("game_not_found", now);
    const side = this.seatOf(meta, secretHash, major);
    if (!side) return fail("bad_seat_secret", "This seat secret belongs to neither Seat of this Game");
    if (meta.invite) return fail("game_not_started", "Nobody has redeemed the invite yet");
    const mismatch = gatePin(major, meta.v, e.v);
    if (mismatch) return mismatch;

    // Compare-and-swap on seq, with an identical retry answered from the log.
    if (e.seq <= meta.latestSeq) {
      const row = this.sql.exec<EntryRow>("SELECT * FROM entries WHERE seq = ?", e.seq).toArray()[0];
      const stored = row && this.toEntry(meta, row);
      if (stored && sameEvent(stored, row.contact_field ?? "contact", e, side)) return ok({ entry: stored });
    }
    // v2 (PV16): a closed log refuses before seq is looked at, so a retry sees the same answer.
    if (e.kind === "timeResult") {
      const refused = timeResultRefusal(meta, e);
      if (refused) return refused;
    } else if (meta.ended && !TIMELESS_KINDS.has(e.kind)) {
      if (meta.ended.reason === "time") {
        return fail("time_up", `${meta.ended.side}'s time ran out`, { deadline: meta.timeUpDeadline, side: meta.ended.side });
      }
      return fail("game_closed", "The log is closed; only the rematch kinds and contactOffer are accepted");
    }
    if (e.seq <= meta.latestSeq) return seqConflict(e.seq, meta.latestSeq);
    if (e.seq !== meta.latestSeq + 1) return seqConflict(e.seq, meta.latestSeq);
    if (meta.latestSeq >= MAX_ENTRIES && CAPPED_KINDS.has(e.kind)) {
      return fail("log_full", `A Game holds at most ${MAX_ENTRIES} entries before it ends`);
    }

    const expectedPly = e.kind === "move" ? meta.latestPly + 1 : meta.latestPly;
    if (e.ply !== expectedPly) {
      return fail("bad_request", `Entry ${e.seq} (${e.kind}) must have ply ${expectedPly}`);
    }

    const refusal = this.refusal(meta, side, e, now);
    if (refusal) return refusal;
    const judged = this.judge(meta, side, e);
    if ("refused" in judged) {
      if (meta.refusedAt) {
        meta.refusedAt[side] = meta.latestSeq;
        this.writeMeta(meta);
      }
      return judged.refused;
    }
    if (meta.notes && judged.row.state === null) meta.unjudged = true;

    const entry: Entry = { ...e, gameId: meta.gameId, side, serverTime: now };
    meta.latestSeq = e.seq;
    meta.latestPly = e.ply;
    if (e.kind === "move") meta.lastMoveAt = now;
    if (e.kind === "drawOffer") meta.openDrawBy = side;
    if (e.kind === "move" || e.kind === "drawDecline") meta.openDrawBy = null;
    const closes = TERMINAL_KINDS.has(e.kind) || e.end === true;
    if (closes) {
      meta.closed = true;
      meta.openDrawBy = null;
    }
    if (e.kind === "rematchOffer") meta.rematch = { offeredBy: side, gameId: e.rematch!.gameId, answer: null };
    if (e.kind === "rematchAccept") meta.rematch!.answer = "accept";
    if (e.kind === "rematchDecline") meta.rematch!.answer = "decline";
    meta.deleteAt = Math.max(meta.deleteAt, now + RETENTION_MS);
    if (meta.timeControl) {
      if (e.kind === "move") meta.timeCheckAt = null;
      if (closes) this.end(meta, endedBy(entry), now);
      if (e.kind === "timeResult") {
        meta.ended = { ...meta.ended!, result: e.result! };
        if (meta.published === false) meta.publishAt = now;
      }
    }
    const contact = contactOf(entry);
    if (meta.sentMove && e.kind === "move" && this.ctx.getWebSockets(opponentOf(side)).some((ws) => ws.readyState === WebSocket.OPEN)) {
      meta.sentMove[opponentOf(side)] = e.seq;
    }
    this.ctx.storage.transactionSync(() => {
      if (meta.timeControl) {
        this.sql.exec(
          "INSERT INTO entries (seq, ply, side, kind, uci, end_game, hash, v, rematch_game, rematch_token, server_time, result, contact, contact_field) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          entry.seq,
          entry.ply,
          entry.side,
          entry.kind,
          entry.uci ?? null,
          entry.end ? 1 : null,
          entry.hash,
          entry.v,
          entry.rematch?.gameId ?? null,
          entry.rematch?.joinToken ?? null,
          entry.serverTime,
          entry.result ?? null,
          contact?.value ?? null,
          contact?.field ?? null,
        );
      } else {
        this.sql.exec(
          "INSERT INTO entries (seq, ply, side, kind, uci, end_game, hash, v, rematch_game, rematch_token, server_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          entry.seq,
          entry.ply,
          entry.side,
          entry.kind,
          entry.uci ?? null,
          entry.end ? 1 : null,
          entry.hash,
          entry.v,
          entry.rematch?.gameId ?? null,
          entry.rematch?.joinToken ?? null,
          entry.serverTime,
        );
      }
      this.writeRules(judged.row);
      this.writeMeta(meta);
    });
    await this.arm(meta);
    this.broadcast({ type: "entry", entry });
    if (closes) await this.writeResults();
    return ok({ entry }, 201);
  }

  /** Why [side] may not append [e] now, from kind, ply parity and bookkeeping alone; null if it may. */
  private refusal(meta: Meta, side: Side, e: Append, now: number): Reply | null {
    switch (e.kind) {
      case "rematchOffer":
        if (!meta.closed) return fail("game_not_over", "A rematch can be offered only once the log is closed");
        if (meta.rematch) return fail("rematch_already_offered", "A Game gets one rematch offer");
        return null;
      case "rematchAccept":
      case "rematchDecline":
        if (!meta.rematch) return fail("no_rematch_offer", "There is no rematch offer to answer");
        if (meta.rematch.answer) return fail("rematch_answered", "The rematch offer was already answered");
        if (meta.rematch.offeredBy === side) return fail("not_your_turn", "Only the other Seat can answer a rematch offer");
        return null;
      case "contactOffer": {
        const sent = this.sql.exec("SELECT 1 FROM entries WHERE kind = 'contactOffer' AND side = ?", side).toArray().length > 0;
        if (sent) return fail("contact_already_offered", "Each Seat offers a contact once per Game");
        return null;
      }
      case "timeResult":
        return null;
      default: {
        if (meta.closed) return fail("game_closed", "The log is closed; only the rematch kinds are accepted");
        const toMove = sideOfPly(meta.latestPly + 1);
        switch (e.kind) {
          case "move":
            if (side !== toMove) return fail("not_your_turn", `Ply ${e.ply} is ${toMove}'s Move`);
            return null;
          case "claim": {
            if (side === toMove) return fail("not_your_turn", "Only the side not to move can claim a timeout");
            const deadline = deadlineOf(meta);
            if (now < deadline) return fail("claim_too_early", "The time for this Move has not run out", { deadline });
            return null;
          }
          // R1: a draw is offered by the side that has just moved, and answered by the side to move.
          case "drawOffer":
            if (side === toMove || meta.latestPly < 1) {
              return fail("not_your_turn", "A draw is offered with your own Move, by the side not to move");
            }
            if (meta.openDrawBy) return fail("draw_already_offered", "Your draw offer is still open");
            return null;
          case "drawAccept":
          case "drawDecline":
            if (side !== toMove || meta.openDrawBy !== opponentOf(side)) {
              return fail("no_draw_offer", "There is no open draw offer from the other Seat to answer");
            }
            return null;
          default:
            return null;
        }
      }
    }
  }

  private toEntry(meta: Meta, row: EntryRow): Entry {
    const entry: Entry = {
      v: row.v,
      gameId: meta.gameId,
      seq: row.seq,
      ply: row.ply,
      side: row.side,
      kind: row.kind,
      hash: row.hash,
      serverTime: row.server_time,
    };
    if (row.uci !== null) entry.uci = row.uci;
    if (row.end_game) entry.end = true;
    if (row.rematch_game !== null) entry.rematch = { gameId: row.rematch_game, joinToken: row.rematch_token! };
    if (row.result) entry.result = row.result;
    if (row.contact) entry[row.contact_field ?? "contact"] = row.contact;
    if (row.contact_forgotten) entry.contactForgotten = true;
    return entry;
  }

  // ---- Retention ---------------------------------------------------------------------------

  /**
   * Deletes the Game when its time is up; on a v2 Game it also decides time and sends the finished
   * Game to the Public Log. A Game not yet sent is kept until the log acknowledges it (PV24).
   */
  async alarm(): Promise<void> {
    const tomb = this.readTombstone();
    if (tomb) {
      await this.writeUnrated();
      const after = this.readTombstone()!;
      if (Date.now() >= after.deleteAt && after.unwritten.length === 0) await this.ctx.storage.deleteAll();
      else await this.ctx.storage.setAlarm(tombstoneAlarm(after));
      return;
    }
    const woken = this.readMeta();
    if (!woken) return;
    const now = Date.now();
    this.countIfDue(woken, now);
    await this.settleTime(now);
    await this.publish();
    await this.writeResults();
    const meta = this.readMeta();
    if (!meta) return;
    if (now >= meta.deleteAt && meta.published !== false && meta.resultsWritten !== false) {
      await this.wipe();
      return;
    }
    if (now >= meta.deleteAt) {
      meta.deleteAt = meta.publishAt ?? now + PUBLISH_RETRY_MS;
      this.writeMeta(meta);
    }
    await this.arm(meta);
  }

  private async arm(meta: Meta): Promise<void> {
    await this.ctx.storage.setAlarm(alarmAt(meta, Date.now(), servedOf(this.env).countsSeatMajors));
  }

  /**
   * Writes the open Game's `seat_major` data point once per UTC day, from its alarm, which every open
   * Game holds no later than the next UTC midnight while the Relay counts (alarmAt).
   */
  private countIfDue(meta: Meta, now: number): void {
    if (!servedOf(this.env).countsSeatMajors || meta.closed) return;
    const day = utcDay(now);
    const ledger = this.ledger;
    if (ledger.countedDay() === day) return;
    recordSeatMajor(this.env, ledger.tally(meta.seats, majorOf(meta.v)));
    ledger.markCounted(day);
  }

  // ---- Time and the end of a v2 Game -------------------------------------------------------

  /**
   * Closes a started v2 Game by time if the side to move's Deadline has passed by [now], the moment
   * the request arrived. Returns the Deadline (extended by Outage Grace once [now] is past the
   * unextended one), or null when there is none to show. A stale Heartbeat never closes a Game:
   * the alarm tries again 15 minutes later.
   */
  private async settleTime(now: number): Promise<number | null> {
    const before = this.readMeta();
    if (!before?.timeControl || before.startedAt === null || before.closed) return null;
    const base = deadlineOf(before);
    if (now < base) return base;
    const turnStart = before.lastMoveAt ?? before.startedAt;
    let grace: Grace;
    try {
      grace = await this.env.HEARTBEAT.getByName("heartbeat").grace(turnStart, base, now);
    } catch {
      grace = { deadline: base, stale: true };
    }
    const meta = this.readMeta();
    // A Move or a close that landed during the await has already moved on from this turn.
    if (!meta || meta.closed || (meta.lastMoveAt ?? meta.startedAt) !== turnStart) return meta && !meta.closed ? deadlineOf(meta) : null;
    if (now < grace.deadline || grace.stale) {
      meta.timeCheckAt = now < grace.deadline ? grace.deadline : now + GAP_MS;
      this.writeMeta(meta);
      await this.arm(meta);
      return grace.deadline;
    }
    meta.closed = true;
    meta.openDrawBy = null;
    meta.timeUpDeadline = grace.deadline;
    meta.deleteAt = Math.max(meta.deleteAt, now + RETENTION_MS);
    this.end(meta, { reason: "time", side: sideOfPly(meta.latestPly + 1) }, now);
    this.writeMeta(meta);
    await this.arm(meta);
    await this.writeResults();
    return null;
  }

  /**
   * Marks a v2 Game ended; the caller writes [meta] and arms the alarm, which sends the Game to the
   * Public Log. Only a Game with a Move goes there. A Game closed by time that the referee judges is
   * sent at once with the time rule's Result (PV86); one it does not judge waits for a `timeResult`,
   * or TIME_RESULT_WAIT_MS without one (PV37).
   */
  private end(meta: Meta, ended: Ended, now: number): void {
    meta.ended = ended;
    meta.endedAt = now;
    meta.timeCheckAt = null;
    meta.published = meta.latestPly === 0;
    meta.timeRule = ended.reason === "time" && !meta.published ? this.projectedTimeResult(meta) : null;
    meta.publishAt = meta.published ? null : ended.reason === "time" && !meta.timeRule ? now + TIME_RESULT_WAIT_MS : now;
    recordEvent(this.env, `game_ended:${ended.reason}`);
    if (meta.notes) {
      meta.rating = this.rated(meta, ended);
      meta.resultsWritten = false;
      meta.resultsRetryAt = null;
    }
  }

  // ---- Ratings (protocol 3.4) ----------------------------------------------------------------

  /**
   * Whether the closing Game is rated, and each Seat's score and conduct point: decided once, here.
   * Rated when both Tickets had a note, it has a Move, and the referee judged every entry. The score
   * is the Game's Result; a Game closed by time takes the time rule's, as the Public Log does (PV68).
   */
  private rated(meta: Meta, ended: Ended): NonNullable<Meta["rating"]> {
    const rated = meta.notes!.white !== null && meta.notes!.black !== null && meta.latestPly >= 1 && !meta.unjudged;
    // end() has just taken the time rule's Result (PV86): no second rebuild for a rated Game.
    const result = resultOf(ended, () => meta.timeRule ?? null);
    const white = result === "1-0" ? 2 : result === "0-1" ? 0 : 1;
    const conduct = { white: 0, black: 0 } as Record<Side, 0 | 1>;
    if (ended.reason === "time" && ended.side) {
      const out = ended.side;
      const latest = this.sql
        .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM entries WHERE kind = 'move' AND side = ?", opponentOf(out))
        .one().seq;
      // Abandoned: never sent the Opponent's latest Move; or refused by the referee after it, then out of time.
      if (latest !== null && (meta.sentMove![out] < latest || meta.refusedAt![out] >= latest)) conduct[out] = 1;
    }
    return { rated, score: { white, black: (2 - white) as 0 | 1 | 2 }, conduct };
  }

  /** Records the Opponent's latest Move among [entries], sent to [side] in a read. */
  private sentMoves(meta: Meta, side: Side, entries: Entry[]): void {
    const latest = entries.filter((e) => e.kind === "move" && e.side !== side).at(-1)?.seq;
    if (latest === undefined || latest <= meta.sentMove![side]) return;
    meta.sentMove![side] = latest;
    this.writeMeta(meta);
  }

  private async seatsOf(meta: Meta): Promise<Record<Side, NoteSeat | null>> {
    const open = (sealed: string | null) => (sealed === null ? null : unsealText<NoteSeat>(this.env, SEAL_TICKET, sealed));
    const [white, black] = await Promise.all([open(meta.notes!.white), open(meta.notes!.black)]);
    return { white, black };
  }

  /** The `rating` of a v3 read: what each side's note showed, when both Tickets had one. */
  private async ratingOf(meta: Meta): Promise<Record<Side, Shown> | null> {
    if (!meta.notes || meta.notes.white === null || meta.notes.black === null) return null;
    const seats = await this.seatsOf(meta);
    return { white: seats.white!.shown, black: seats.black!.shown };
  }

  /**
   * Writes each noted Seat's result to the store of notes, once the Game has closed; the store keeps
   * the first write for a token, so a retry is harmless. A failure leaves the alarm to retry.
   */
  private async writeResults(): Promise<void> {
    const meta = this.readMeta();
    if (!meta?.notes || meta.resultsWritten !== false || !meta.rating) return;
    const { rated, score, conduct } = meta.rating;
    let written = true;
    try {
      const seats = await this.seatsOf(meta);
      for (const side of SIDES) {
        const seat = seats[side];
        const opponent = seats[opponentOf(side)];
        if (!seat) continue;
        const result: NoteResult =
          rated && opponent
            ? { outcome: "rated", score: score[side], conduct: conduct[side], opponent: { rating: opponent.shown.rating, deviation: opponent.shown.deviation } }
            : { outcome: "unrated" };
        await notesOf(this.env).writeResult(seat.token, result);
      }
    } catch {
      written = false;
    }
    const fresh = this.readMeta();
    if (!fresh) return;
    fresh.resultsWritten = written;
    fresh.resultsRetryAt = written ? null : Date.now() + PUBLISH_RETRY_MS;
    this.writeMeta(fresh);
    if (!written) await this.arm(fresh);
  }

  /**
   * Sends a finished v2 Game to the Public Log if it is still to be sent. Called from the alarm only,
   * so no answer to a phone waits on the log. Idempotent at the log, so a retry after a lost answer
   * adds nothing; any failure, a hang included, leaves the alarm to try again.
   */
  private async publish(): Promise<void> {
    const meta = this.readMeta();
    if (meta?.published !== false || !meta.ended || meta.endedAt == null) return;
    if (!meta.timeRule && awaitingTimeResult(meta.ended, meta.endedAt, Date.now())) return;
    let acknowledged = false;
    try {
      const moves = this.sql
        .exec<{ uci: string; server_time: number }>("SELECT uci, server_time FROM entries WHERE kind = 'move' ORDER BY seq")
        .toArray();
      const entry: LogEntry = {
        game: await sha256Hex(meta.gameId),
        timeControl: meta.timeControl!,
        moves: moves.map((m) => m.uci),
        ...dayNumbers(
          moves.map((m) => m.server_time),
          meta.endedAt,
        ),
        ending: meta.ended.reason,
        result: resultOf(meta.ended, () => meta.timeRule ?? this.projectedTimeResult(meta)),
      };
      // Every Game is in the Commons today (src/community.ts); a Game in a tenant would keep its
      // community in its meta and publish to that community's log.
      acknowledged = await withTimeout(publicLogOf(this.env, COMMONS).add(entry, meta.endedAt), PUBLISH_TIMEOUT_MS);
    } catch {
      // Not acknowledged: retried from the alarm.
    }
    const fresh = this.readMeta();
    if (!fresh) return;
    if (acknowledged) {
      fresh.published = true;
      fresh.publishAt = null;
    } else {
      fresh.publishAt = Date.now() + PUBLISH_RETRY_MS;
    }
    this.writeMeta(fresh);
  }

  // ---- Presence over WebSocket Hibernation (G3) --------------------------------------------

  /** The checks of /live for a /v3/live/ticket, which the Seat [seatHash] asks for on major 3. */
  async liveSeat(seatHash: string): Promise<Reply> {
    const now = Date.now();
    await this.settleTime(now);
    const meta = this.live(now);
    if (!meta) return this.gone("game_not_found", now);
    if (!this.seatOf(meta, seatHash, 3)) return fail("bad_seat_secret", "This seat secret belongs to neither Seat of this Game");
    if (meta.invite) return fail("game_not_started", "Nobody has redeemed the invite yet");
    return ok({});
  }

  /**
   * A live socket the Worker forwards. Under major 3 the Worker has opened a ticket and names the Seat by
   * its hash; under 1 and 2 the bearer does. The Worker deletes both headers from what a client sends.
   */
  async fetch(request: Request): Promise<Response> {
    const major = Number(request.headers.get(MAJOR_HEADER));
    const secret = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    const secretHash = major === 3 ? request.headers.get(SEAT_HASH_HEADER) : secret ? await sha256Hex(secret) : null;
    const now = Date.now();
    await this.settleTime(now);
    const meta = this.live(now);
    if (!meta) return respond(this.gone("game_not_found", now));
    const side = secretHash ? this.seatOf(meta, secretHash, major) : null;
    if (!side) return respond(fail("bad_seat_secret", "This seat secret belongs to neither Seat of this Game"));
    const mismatch = gatePin(major, meta.v);
    if (mismatch) return respond(mismatch);
    if (meta.invite) return respond(fail("game_not_started", "Nobody has redeemed the invite yet"));

    for (const old of this.ctx.getWebSockets(side)) {
      try {
        old.close(CLOSE_REPLACED, "replaced by a newer socket");
      } catch {
        // Already closed.
      }
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [side]);
    const attachment: SocketAttachment = { side, lastSeen: now, major: `v${major}` as RequestMajor, client: clientWord(request.headers.get("User-Agent")) };
    server.serializeAttachment(attachment);
    this.broadcastPresence();
    // A browser fails a socket whose server selects no subprotocol it offered ("The live socket (v3)").
    const headers: HeadersInit = major === 3 ? { "Sec-WebSocket-Protocol": "chessfax.v3" } : {};
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let type: unknown;
    try {
      const small = typeof message === "string" && new TextEncoder().encode(message).length <= MAX_WS_MESSAGE_BYTES;
      type = small ? (JSON.parse(message) as { type?: unknown }).type : undefined;
    } catch {
      type = undefined;
    }
    const attachment = ws.deserializeAttachment() as SocketAttachment;
    if (type !== "ping") {
      ws.send(JSON.stringify({ type: "error", code: "bad_request" }));
      recordRefusal(this.env, attachment.major, "live", "frame", "bad_request", attachment.client);
      return;
    }
    attachment.lastSeen = Date.now();
    ws.serializeAttachment(attachment);
    ws.send(JSON.stringify(this.presenceFor(attachment.side)));
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      // The runtime already completed the close.
    }
    this.broadcastPresence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
  }

  private openSockets(except?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  private isHere(side: Side, except?: WebSocket): boolean {
    const now = Date.now();
    return this.openSockets(except).some((ws) => {
      const a = ws.deserializeAttachment() as SocketAttachment;
      return a.side === side && now - a.lastSeen < PRESENCE_TIMEOUT_MS;
    });
  }

  private presenceFor(side: Side, except?: WebSocket) {
    const opponentHere = this.isHere(opponentOf(side), except);
    return {
      type: "presence",
      live: opponentHere && this.isHere(side, except),
      opponent: opponentHere ? "here" : "gone",
      serverTime: Date.now(),
    };
  }

  private broadcastPresence(except?: WebSocket): void {
    for (const ws of this.openSockets(except)) {
      const { side } = ws.deserializeAttachment() as SocketAttachment;
      ws.send(JSON.stringify(this.presenceFor(side, except)));
    }
  }

  private broadcast(message: unknown): void {
    const text = JSON.stringify(message);
    for (const ws of this.openSockets()) ws.send(text);
  }
}

/**
 * When the Game's one alarm fires: the soonest of retention, the v2 time decision, a pending publish,
 * and, while the Relay counts Seat majors, the next UTC midnight for an open Game (its daily
 * `seat_major` point). Nothing else sets the alarm, so no one of these can replace another.
 */
export function alarmAt(
  meta: Pick<
    Meta,
    "deleteAt" | "timeControl" | "startedAt" | "closed" | "timeCheckAt" | "published" | "publishAt" | "lastMoveAt" | "daysPerMove" | "resultsWritten" | "resultsRetryAt"
  >,
  now: number,
  countsSeatMajors: boolean,
): number {
  let at = meta.deleteAt;
  if (meta.timeControl && meta.startedAt !== null && !meta.closed) at = Math.min(at, meta.timeCheckAt ?? deadlineOf(meta));
  if (meta.published === false) at = Math.min(at, meta.publishAt ?? now);
  if (meta.resultsWritten === false) at = Math.min(at, meta.resultsRetryAt ?? now);
  if (countsSeatMajors && !meta.closed) at = Math.min(at, nextUtcMidnight(now));
  return at;
}


const REFUSALS = {
  illegal_move: "This Move is not legal in the Game's Position",
  wrong_result: "The Result this entry states is not the one the rules give",
  wrong_hash: "This hash is not the digest of the Game's Position",
} as const;

/** What the rules module sees of an entry. */
function judgedOf(e: Pick<Entry, "kind" | "uci" | "end" | "result" | "hash">, side: Side): Judged {
  const judged: Judged = { kind: e.kind, side, hash: e.hash };
  if (e.uci !== undefined) judged.uci = e.uci;
  if (e.end !== undefined) judged.end = e.end;
  if (e.result !== undefined) judged.result = e.result;
  return judged;
}

/** Whether [e] repeats [stored], whose contactOffer value, if any, is of [storedField]. */
function sameEvent(stored: Entry, storedField: ContactField, e: Append, side: Side): boolean {
  return (
    stored.result === e.result &&
    // A forgotten value can't be compared, only its field; the rest of the entry still must match.
    (stored.contactForgotten === true ? contactOf(e)?.field === storedField : stored.contact === e.contact && stored.contactKey === e.contactKey) &&
    stored.side === side &&
    stored.kind === e.kind &&
    stored.ply === e.ply &&
    stored.hash === e.hash &&
    stored.uci === e.uci &&
    stored.end === e.end &&
    stored.rematch?.gameId === e.rematch?.gameId &&
    stored.rematch?.joinToken === e.rematch?.joinToken
  );
}

/** [promise]'s value, or false once [ms] pass without one. */
async function withTimeout(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: number | null = null;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** When the side to move's time runs out: daysPerMove after the latest Move, or after the start (C2). */
function deadlineOf(meta: Pick<Meta, "lastMoveAt" | "startedAt" | "daysPerMove">): number {
  return (meta.lastMoveAt ?? meta.startedAt!) + meta.daysPerMove * DAY_MS;
}

/** How a closing entry ended a v2 Game. */
function endedBy(entry: Entry): Ended {
  if (entry.kind === "resign") return { reason: "resignation", side: entry.side };
  if (entry.kind === "drawAccept") return { reason: "agreement" };
  return { reason: "final-move", result: entry.result! };
}

/**
 * The Result of an ending: the one stored with it (the final Move's, or the `timeResult`'s), else a
 * draw for an agreement, else, for a close by time, the time rule's Result when the referee knows
 * the Position [projected] (protocol 3.1, PV68), else the side that resigned or ran out loses (PV8).
 */
function resultOf(ended: Ended, projected: () => Result | null): Result {
  if (ended.result) return ended.result;
  if (ended.reason === "agreement") return "1/2-1/2";
  if (ended.reason === "time") {
    const result = projected();
    if (result) return result;
  }
  return ended.side === "white" ? "0-1" : "1-0";
}

/** Whether a Game closed by time at [endedAt] still waits, at [now], for a `timeResult` before it is published. */
function awaitingTimeResult(ended: Ended, endedAt: number, now: number): boolean {
  return ended.reason === "time" && !ended.result && now < endedAt + TIME_RESULT_WAIT_MS;
}

/**
 * Why a `timeResult` may not be appended, or null if it may (V4, PV36): only once a Game is closed
 * by time, once, with a win for the side that still had time or a draw.
 */
function timeResultRefusal(meta: Meta, e: Append): Reply | null {
  if (!meta.closed) return fail("game_not_over", "A timeResult is accepted only once the Game is closed by time");
  if (meta.ended?.reason !== "time" || meta.ended.result) {
    return fail("game_closed", "The log is closed; this Game takes no timeResult");
  }
  const win: Result = meta.ended.side === "white" ? "0-1" : "1-0";
  if (e.result !== win && e.result !== "1/2-1/2") {
    return fail("bad_request", `${meta.ended.side} ran out of time: a "timeResult" carries "${win}" or "1/2-1/2"`);
  }
  return null;
}

function seqConflict(seq: number, latestSeq: number): Reply {
  return fail("seq_conflict", `Entry ${seq} can't be appended; the latest is ${latestSeq}. Fetch events since your last seq`, {
    latestSeq,
  });
}

export function respond(reply: Reply, headers: Record<string, string> = {}): Response {
  return Response.json(reply.body, { status: reply.status, headers });
}
