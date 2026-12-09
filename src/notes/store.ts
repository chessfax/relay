// The store of notes (protocol v3.4, "Using a note once", "Results"): one Durable Object that records
// each use and hold of a note, and each result a token's Game or Ticket left. It keeps no record per
// player: every row is keyed by a keyed hash (HMAC-SHA256 under the token key), its contents sealed,
// in `WITHOUT ROWID` tables that keep no order of insertion ("What the Relay stores (v3.4)").
//
// Every operation runs alone (serial below): signing and sealing await WebCrypto, and a check and its
// write must not be split by another request for the same note, so two tries at once get one answer.
// Every operation takes the moment it runs as [now], so the tests can replay the vectors' days.

import { DurableObject } from "cloudflare:workers";
import { START, update } from "../../protocol/rating/glicko2.js";
import { b64u, dayDate, decode, sign, token as tokenOf, unb64u, verify } from "../../protocol/rating/note.js";
import { recordEvent } from "../analytics";
import type { Community } from "../community";
import { DAY_MS, fail, ok, type ErrorCode, type Reply, type TimeControl } from "../protocol";
import { isAccepted, keyed, noteSecrets, seal, unseal, type Keyring, type NoteSecrets } from "./keys";

/** A note is accepted through its `day` + 180. */
export const EXPIRY_DAYS = 180;
/** A use or hold is kept through the used note's `day` + 181. */
export const USE_DAYS = EXPIRY_DAYS + 1;
/** A note holding a token whose result was written more than 30 days ago is overdue. */
export const OVERDUE_DAYS = 30;
/** A result is kept until 211 days after it was written. */
export const RESULT_DAYS = OVERDUE_DAYS + EXPIRY_DAYS + 1;
export const MAX_OPEN = 5;
const MAX_GAMES = 4294967295;
const MAX_CONDUCT = 65535;

/** The numbers a Ticket shows its Opponent ("rating" in a matched answer), in the note's units. */
export interface Shown {
  rating: number;
  deviation: number;
  games: number;
  conduct: number;
  open: number;
}

/** What a noted Ticket keeps sealed, and its Game after it: its token and the numbers its note showed. */
export interface NoteSeat {
  token: string;
  shown: Shown;
}

/** The label a Ticket's NoteSeat is sealed under; the Game keeps the same sealed value. */
export const SEAL_TICKET = "matchmaker/ticket";

/** What a token's Game or Ticket left for the note that holds it. */
export type Result =
  | { outcome: "rated"; score: 0 | 1 | 2; conduct: 0 | 1; opponent: { rating: number; deviation: number } }
  | { outcome: "unrated" };

/** A request's answer as the store keeps it: its status and its JSON text, sent byte for byte. */
export interface Answer {
  status: number;
  text: string;
}

/** What the Matchmaker's step reads again on a retry: the `POST /v3/match` body's part, and the community. */
export interface MatchBody {
  v: string;
  timeControl: TimeControl;
  /** The community whose Matchmaker the hold's token is taken to, and only that one. */
  community: Community;
}

/** A held note: what the Matchmaker's step needs to open (or find) the Ticket. */
export interface Hold {
  body: MatchBody;
  /** The Ticket's token, unpadded base64url. */
  token: string;
  /** The keyed hash the Matchmaker remembers the token by, opened or refused, hex. */
  openedKey: string;
  /** The keyed hash the Ticket is kept under, hex: another label, so it never equals openedKey. */
  ticketKey: string;
  /** The last day the Matchmaker remembers the token: the hold's day + 181, past the hold's own. */
  untilDay: number;
  shown: Shown;
}

export type Held = { kind: "answer"; answer: Answer } | { kind: "held"; hold: Hold };

/** A use or hold's sealed contents. */
type UseRow =
  | { kind: "hold"; day: number; token: string; openedAt: number; body: MatchBody }
  | { kind: "use"; status: number; text: string };

type Sealed<T> = T & { at: number };

interface Fields {
  rating: number;
  deviation: number;
  volatility: number;
  games: number;
  conduct: number;
  open: Uint8Array[];
}

type Decoded = { body: Uint8Array; signature: Uint8Array; note: Fields & { kid: number; day: string; id: Uint8Array } };

const dayOf = (now: number): number => Math.floor(now / DAY_MS);
const hex = (b: ArrayBuffer | Uint8Array): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const compare = (a: Uint8Array, b: Uint8Array): number => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
};
const answerOf = (reply: Reply): Answer => ({ status: reply.status, text: JSON.stringify(reply.body) });

/** A refusal of the order of checks of "Errors (v3.4)". */
class Refused extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

const SEAL_USE = "notes/use";
const SEAL_RESULT = "notes/result";

export class NoteStore extends DurableObject<Env> {
  /** Set only by tests, to replay a vector's keys; otherwise the Worker secrets' keyring. */
  private keyring: Keyring | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS uses (
      key BLOB PRIMARY KEY,
      request BLOB NOT NULL,
      sealed BLOB NOT NULL,
      until_day INTEGER NOT NULL
    ) WITHOUT ROWID`);
    // sealed is NULL once the result is settled: emptied, and kept so it is never written again.
    sql.exec(`CREATE TABLE IF NOT EXISTS results (
      key BLOB PRIMARY KEY,
      sealed BLOB,
      day INTEGER NOT NULL
    ) WITHOUT ROWID`);
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** Runs [fn] after every operation before it has finished. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async secrets(): Promise<NoteSecrets> {
    const secrets = await noteSecrets(this.env);
    return this.keyring ? { ...secrets, keyring: this.keyring } : secrets;
  }

  // ---- The order of checks ------------------------------------------------------------------

  /**
   * Steps 1 to 3 of "Errors (v3.4)" for [text]: the key and signature, a stored use or hold of the
   * note, the expiry. A use for [request] is its stored answer; a hold for it comes back to be finished.
   */
  private async read(s: NoteSecrets, text: string, request: string, today: number) {
    const d = decode(text) as Decoded | { error: string };
    if ("error" in d) throw new Refused("bad_request", `Not a note: ${d.error}`);
    const key = s.keyring.accepted.get(d.note.kid);
    if (!key || !isAccepted(key, today) || !(await verify(d, key.publicKey))) {
      throw new Refused("bad_note", "The note's key is not accepted, or its signature does not verify");
    }
    const useKey = await keyed(s, "use", d.note.id);
    const found = await this.use(s, useKey, request, today);
    if (found?.kind === "use") return { decoded: d, useKey, stored: found };
    if (!found && today > dayNumberOf(d.note.day) + EXPIRY_DAYS) {
      throw new Refused("note_expired", `The note was issued ${d.note.day} and has expired`);
    }
    return { decoded: d, useKey, held: found };
  }

  /** The use or hold kept under [useKey] on [today], or null; note_spent when it is for another request. */
  private async use(s: NoteSecrets, useKey: ArrayBuffer, request: string, today: number): Promise<UseRow | null> {
    const row = this.sql
      .exec<{ request: ArrayBuffer; sealed: ArrayBuffer }>("SELECT request, sealed FROM uses WHERE key = ? AND until_day >= ?", useKey, today)
      .toArray()[0];
    if (!row) return null;
    if (hex(row.request) !== hex(await keyed(s, "request", new TextEncoder().encode(request)))) {
      throw new Refused("note_spent", "The note was already used, or is held, for another request");
    }
    return unseal<UseRow>(this.env, SEAL_USE, row.sealed);
  }

  private async writeUse(s: NoteSecrets, useKey: ArrayBuffer, request: string, untilDay: number, row: UseRow): Promise<() => void> {
    const requestKey = await keyed(s, "request", new TextEncoder().encode(request));
    const sealed = await seal(this.env, SEAL_USE, row);
    return () => this.sql.exec("INSERT OR REPLACE INTO uses (key, request, sealed, until_day) VALUES (?, ?, ?, ?)", useKey, requestKey, sealed, untilDay);
  }

  /** The written, unsettled result of each of [tokens] that is still kept on [today]. */
  private async results(s: NoteSecrets, tokens: Uint8Array[], today: number) {
    const found: { token: Uint8Array; key: ArrayBuffer; day: number; result: Sealed<Result> | null }[] = [];
    for (const token of tokens) {
      const key = await keyed(s, "result", token);
      const row = this.sql
        .exec<{ sealed: ArrayBuffer | null; day: number }>("SELECT sealed, day FROM results WHERE key = ? AND day + ? >= ?", key, RESULT_DAYS, today)
        .toArray()[0];
      if (row) found.push({ token, key, day: row.day, result: row.sealed ? await unseal<Sealed<Result>>(this.env, SEAL_RESULT, row.sealed) : null });
    }
    return found;
  }

  private async overdue(s: NoteSecrets, tokens: Uint8Array[], today: number): Promise<boolean> {
    return (await this.results(s, tokens, today)).some((r) => r.result && today > r.day + OVERDUE_DAYS);
  }

  /** The next note: [fields] under the signing key, with a fresh id, issued on [day]. */
  private async issue(s: NoteSecrets, fields: Fields, day: number): Promise<string> {
    const id = crypto.getRandomValues(new Uint8Array(16));
    return sign({ ...fields, kid: s.keyring.signing.kid, day: dayDate(day), id }, s.keyring.signing.privateKey);
  }

  /** Runs [fn], answering a refusal as its error and counting it. */
  private async checked<T>(fn: () => Promise<T>, refused: (r: Answer) => T): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (e.code !== "bad_request") recordEvent(this.env, `note_refused:${e.code as NoteRefusal}`);
      return refused(answerOf(fail(e.code, e.message)));
    }
  }

  private retried(stored: Extract<UseRow, { kind: "use" }>): Answer {
    recordEvent(this.env, "note_retry");
    return { status: stored.status, text: stored.text };
  }

  // ---- POST /v3/match: hold, then (after the Matchmaker) finish or release --------------------

  /**
   * The first step of opening a Ticket with [note] (a note, or "new") for the seat hash [seatHash]
   * (hex): the stored answer of a retry, a refusal, or the hold to take to the Matchmaker. A hold
   * found for the same request comes back as it was recorded, its body included.
   */
  hold(note: string, seatHash: string, body: MatchBody, now: number = Date.now()): Promise<Held | { kind: "refused"; answer: Answer }> {
    return this.serial(() =>
      this.checked<Held | { kind: "refused"; answer: Answer }>(
        async () => {
          const s = await this.secrets();
          const today = dayOf(now);
          const request = `match ${seatHash}`;
          let fields: Fields;
          let useKey: ArrayBuffer;
          let held: UseRow | null;
          let untilDay: number;
          if (note === "new") {
            useKey = await keyed(s, "new", fromHex(seatHash));
            held = await this.use(s, useKey, request, today);
            fields = { ...START, games: 0, conduct: 0, open: [] };
            untilDay = today + USE_DAYS;
          } else {
            const r = await this.read(s, note, request, today);
            ({ useKey } = r);
            held = r.stored ?? r.held ?? null;
            fields = r.decoded.note;
            untilDay = dayNumberOf(r.decoded.note.day) + USE_DAYS;
          }
          if (held?.kind === "use") return { kind: "answer", answer: this.retried(held) };
          if (held) {
            recordEvent(this.env, "note_held");
          } else {
            if (fields.open.length >= MAX_OPEN) throw new Refused("note_full", `The note already holds ${MAX_OPEN} open Games`);
            if (await this.overdue(s, fields.open, today)) throw new Refused("note_overdue", "The note holds a result written more than 30 days ago; settle it first");
            const token = b64u(await tokenOf(s.tokenKey, fromHex(seatHash), now));
            held = { kind: "hold", day: today, token, openedAt: now, body };
            (await this.writeUse(s, useKey, request, untilDay, held))();
          }
          const token = unb64u(held.token)!;
          return {
            kind: "held",
            hold: {
              body: held.body,
              token: held.token,
              openedKey: hex(await keyed(s, "opened", token)),
              ticketKey: hex(await keyed(s, "ticket", token)),
              untilDay: held.day + USE_DAYS,
              shown: { rating: fields.rating, deviation: fields.deviation, games: fields.games, conduct: fields.conduct, open: fields.open.length + 1 },
            },
          };
        },
        (answer) => ({ kind: "refused", answer }),
      ),
    );
  }

  /**
   * The last step: the Matchmaker opened the Ticket (now or on an earlier try) and answered
   * [matchmaker]. Records the use with the answer, whose note holds the token and carries the hold's day.
   */
  finish(note: string, seatHash: string, matchmaker: Record<string, unknown>): Promise<Answer> {
    return this.serial(() =>
      this.checked(
        async () => {
          const s = await this.secrets();
          const request = `match ${seatHash}`;
          const decoded = note === "new" ? null : (decode(note) as Decoded);
          const useKey = decoded ? await keyed(s, "use", decoded.note.id) : await keyed(s, "new", fromHex(seatHash));
          const untilRow = this.sql.exec<{ u: number }>("SELECT until_day AS u FROM uses WHERE key = ?", useKey).toArray()[0];
          const held = untilRow ? await this.use(s, useKey, request, 0) : null;
          if (held?.kind === "use") return this.retried(held);
          if (!held) throw new Refused("note_spent", "The note is no longer held for this request");
          const fields: Fields = decoded ? decoded.note : { ...START, games: 0, conduct: 0, open: [] };
          const next = await this.issue(s, { ...fields, open: [...fields.open, unb64u(held.token)!] }, held.day);
          const answer = answerOf(ok({ ...matchmaker, note: next, token: held.token }));
          (await this.writeUse(s, useKey, request, untilRow!.u, { kind: "use", ...answer }))();
          recordEvent(this.env, "note_used:match");
          if (!decoded) recordEvent(this.env, "note_new");
          return answer;
        },
        (answer) => answer,
      ),
    );
  }

  /**
   * The Matchmaker refused [token], for good: lets the note go, unused, if it is still held for this
   * request with that token. A hold taken after the release has another token and stays.
   */
  release(note: string, seatHash: string, token: string): Promise<void> {
    return this.serial(async () => {
      const s = await this.secrets();
      const decoded = note === "new" ? null : (decode(note) as Decoded);
      const useKey = decoded ? await keyed(s, "use", decoded.note.id) : await keyed(s, "new", fromHex(seatHash));
      const requestKey = await keyed(s, "request", new TextEncoder().encode(`match ${seatHash}`));
      const row = this.sql.exec<{ request: ArrayBuffer; sealed: ArrayBuffer }>("SELECT request, sealed FROM uses WHERE key = ?", useKey).toArray()[0];
      if (!row || hex(row.request) !== hex(requestKey)) return;
      const held = await unseal<UseRow>(this.env, SEAL_USE, row.sealed);
      if (held.kind === "hold" && held.token === token) this.sql.exec("DELETE FROM uses WHERE key = ?", useKey);
    });
  }

  // ---- POST /v3/note/settle and /v3/note/renew -----------------------------------------------

  /** Takes in every result written for a token [note] holds, in the order written ("Settling"). */
  settle(note: string, now: number = Date.now()): Promise<Answer> {
    return this.serial(() =>
      this.checked(
        async () => {
          const s = await this.secrets();
          const today = dayOf(now);
          const r = await this.read(s, note, "settle", today);
          if (r.stored) return this.retried(r.stored);
          const fields = r.decoded.note;
          const written = (await this.results(s, fields.open, today))
            .filter((x) => x.result !== null)
            .sort((a, b) => a.result!.at - b.result!.at || compare(a.token, b.token));
          if (!written.length) throw new Refused("game_not_over", "No Game or Ticket of this note has ended yet");
          const taken = new Set(written.map((w) => hex(w.token)));
          let next: Fields = { ...fields, open: fields.open.filter((t) => !taken.has(hex(t))) };
          const settled: Record<string, unknown>[] = [];
          for (const { token, result } of written) {
            if (result!.outcome === "rated") {
              const { score, conduct, opponent } = result!;
              next = { ...next, ...update(next, opponent, score), games: Math.min(MAX_GAMES, next.games + 1), conduct: Math.min(MAX_CONDUCT, next.conduct + conduct) };
              settled.push({ token: b64u(token), outcome: "rated", score, conduct });
            } else {
              settled.push({ token: b64u(token), outcome: "unrated" });
            }
          }
          const answer = answerOf(ok({ note: await this.issue(s, next, today), settled }));
          const write = await this.writeUse(s, r.useKey, "settle", dayNumberOf(fields.day) + USE_DAYS, { kind: "use", ...answer });
          this.ctx.storage.transactionSync(() => {
            for (const w of written) this.sql.exec("UPDATE results SET sealed = NULL WHERE key = ?", w.key);
            write();
          });
          recordEvent(this.env, "note_used:settle");
          for (const w of written) recordEvent(this.env, `note_settled:${w.result!.outcome}`);
          return answer;
        },
        (answer) => answer,
      ),
    );
  }

  /** The same numbers and open Games under a new id, today's day and the current key ("Renewing a note"). */
  renew(note: string, now: number = Date.now()): Promise<Answer> {
    return this.serial(() =>
      this.checked(
        async () => {
          const s = await this.secrets();
          const today = dayOf(now);
          const r = await this.read(s, note, "renew", today);
          if (r.stored) return this.retried(r.stored);
          if (await this.overdue(s, r.decoded.note.open, today)) {
            throw new Refused("note_overdue", "The note holds a result written more than 30 days ago; settle it first");
          }
          const answer = answerOf(ok({ note: await this.issue(s, r.decoded.note, today) }));
          (await this.writeUse(s, r.useKey, "renew", dayNumberOf(r.decoded.note.day) + USE_DAYS, { kind: "use", ...answer }))();
          recordEvent(this.env, "note_used:renew");
          return answer;
        },
        (answer) => answer,
      ),
    );
  }

  // ---- Results and retention -----------------------------------------------------------------

  /**
   * Writes [result] for [token] (unpadded base64url), unless a result was already written for it,
   * settled or not: a write never replaces one, so a retry of the write is harmless.
   */
  writeResult(token: string, result: Result, now: number = Date.now()): Promise<void> {
    return this.serial(async () => {
      const s = await this.secrets();
      const key = await keyed(s, "result", unb64u(token)!);
      if (this.sql.exec("SELECT 1 FROM results WHERE key = ?", key).toArray().length) return;
      const sealed = await seal(this.env, SEAL_RESULT, { ...result, at: now } satisfies Sealed<Result>);
      this.sql.exec("INSERT OR IGNORE INTO results (key, sealed, day) VALUES (?, ?, ?)", key, sealed, dayOf(now));
    });
  }

  /** Deletes the uses and holds past their day + 181 and the results past 211 days (the daily cron). */
  sweep(now: number = Date.now()): void {
    const today = dayOf(now);
    this.sql.exec("DELETE FROM uses WHERE until_day < ?", today);
    this.sql.exec("DELETE FROM results WHERE day + ? < ?", RESULT_DAYS, today);
  }
}

/** The refusals the store counts as `note_refused:<code>`. */
export type NoteRefusal = "bad_note" | "note_spent" | "note_expired" | "note_full" | "note_overdue" | "game_not_over";

const dayNumberOf = (date: string): number => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/** The one store of notes. Notes are not per community: a note's rating is the player's everywhere. */
export const notesOf = (env: Env) => env.NOTES.getByName("notes");
