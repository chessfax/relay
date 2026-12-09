// A started Correspondence Game's log, every entry checked by the browser's rules (../chess.js and
// rules.js) and the protocol, as the Tool's GameLog does (C5; protocol.md "What the phone does with
// this"). The Relay's referee checks each entry too (v3.1), but the page trusts no one else's check:
// a Move is found legal here, a `hash` is compared with the digest, and an `end` flag and its
// `result` with the Result these rules derive. Any entry they refuse freezes the Game as "Out of
// sync": the page never lets one side decide alone.
//
// Games pinned "2.0" or "3.0" only (their entries are the same): the web client refuses a v1 Game.
// A Game lost on time is closed by the Relay (`ended.reason` "time"); the Result is derived here (the
// lone-king rule) and sent as a `timeResult`. A `contactOffer` changes nothing here, whichever of
// `contact`, `contactKey` or `contactForgotten` it carries (v3.2).
//
// Pure: no DOM, no network, no storage. Node runs it in scripts/relay-play-test.mjs.

import { positionKey, startPosition, timeResult } from "../chess.js";
import { digest, endAfter, endResult, playUci } from "./rules.js";

/** The pins whose entries this log reads. */
export const PINS = ["2.0", "3.0"];
export const KINDS = ["move", "resign", "drawOffer", "drawAccept", "drawDecline", "rematchOffer", "rematchAccept", "rematchDecline", "contactOffer", "timeResult"];
const REMATCH_KINDS = ["rematchOffer", "rematchAccept", "rematchDecline"];
const DIGEST = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const GAME_ID = /^[0-9a-f]{64}$/;

export const opponent = (side) => (side === "white" ? "black" : "white");

/** The side to move in [pos]. */
export const toMoveOf = (pos) => (pos.white ? "white" : "black");

/**
 * The state after zero or more checked entries. Never mutated: check() returns a new one.
 * - pos, keys: the current Position and the repetition keys of every Position so far.
 * - ply: Moves played. moves: [{uci, san, from, to}].
 * - openDraw: the side whose draw offer is open, or null.
 * - result: null while the Game goes on, else { text: "1-0" | "0-1" | "1/2-1/2", reason, side? },
 *   reason one of checkmate, stalemate, insufficient, repetition, fifty-move, resignation, agreement,
 *   time (side: the side that resigned or ran out).
 * - rematch: null or { offeredBy, gameId, joinToken, answer: null | "accept" | "decline" }.
 */
export class GameLog {
  constructor(fields) {
    Object.assign(this, fields);
    Object.freeze(this);
  }

  /** The log of Game [gameId], pinned [pin] (one of PINS), before any entry. */
  static start(gameId, pin) {
    const pos = startPosition();
    return new GameLog({ gameId, pin, entries: [], pos, keys: [positionKey(pos)], ply: 0, moves: [], openDraw: null, result: null, rematch: null });
  }

  get latestSeq() {
    return this.entries.length;
  }

  get closed() {
    return this.result !== null;
  }

  get toMove() {
    return toMoveOf(this.pos);
  }

  /** The Result a `timeResult` entry reported (PV36), or null while none is stored. */
  get storedTimeResult() {
    return this.entries.find((e) => e.kind === "timeResult")?.result ?? null;
  }

  with(fields) {
    return new GameLog({ ...this, ...fields });
  }

  /**
   * Checks [entry] (as the Relay serves it) as the next one. Resolves to { log } when accepted,
   * { why } when refused (Out of sync), or { unknownKind } for a kind from a later protocol minor.
   */
  async check(entry) {
    const invalid = (why) => ({ why: `entry ${entry.seq} (${entry.kind}): ${why}` });
    if (entry.gameId !== this.gameId) return invalid("belongs to another Game");
    if (entry.seq !== this.latestSeq + 1) return invalid(`expected entry ${this.latestSeq + 1}`);
    const kind = entry.kind;
    if (kind === "claim") return invalid("a v2 Game has no claim");
    if (!KINDS.includes(kind)) return { unknownKind: kind };
    if (entry.v !== this.pin) return invalid(`protocol ${entry.v} in a Game pinned ${this.pin}`);
    if (!DIGEST.test(entry.hash ?? "")) return invalid("the hash isn't a digest");
    if (kind !== "move" && (entry.uci != null || entry.end != null)) return invalid("only a move carries uci or end");
    if (kind !== "move" && kind !== "timeResult" && entry.result != null) return invalid("only a move or a timeResult carries result");
    if (kind !== "rematchOffer" && entry.rematch != null) return invalid("only a rematchOffer carries rematch");
    if (kind === "move" && entry.end === false) return invalid("end is true or absent");
    const side = entry.side;
    if (side !== "white" && side !== "black") return invalid("no side");

    if (kind === "contactOffer") return this.noChange(entry, invalid);
    if (kind === "timeResult") {
      if (this.result?.reason !== "time") return invalid("the Game wasn't lost on time");
      if (this.storedTimeResult !== null) return invalid("a Game gets one timeResult");
      if (entry.result !== this.result.text) return invalid(`result ${entry.result}, this page derives ${this.result.text}`);
      return this.noChange(entry, invalid);
    }
    const rematchKind = REMATCH_KINDS.includes(kind);
    if (this.closed !== rematchKind) return invalid(this.closed ? `the Game is over (${this.result.text})` : "the Game isn't over");
    if (rematchKind) return this.rematchEntry(entry, invalid);

    const toMove = this.toMove;
    let next;
    if (kind === "move") {
      if (side !== toMove) return invalid(`${side} moved on ${toMove}'s turn`);
      const step = typeof entry.uci === "string" ? playUci(this.pos, entry.uci) : null;
      if (!step) return invalid(`${entry.uci} is not a legal Move`);
      const pos = step.pos;
      const keys = [...this.keys, positionKey(pos)];
      const end = endAfter(pos, keys);
      next = this.with({
        pos,
        keys,
        ply: this.ply + 1,
        moves: [...this.moves, { uci: entry.uci, san: step.san, from: step.from, to: step.to, serverTime: entry.serverTime }],
        // A Move answers the other side's open offer with a refusal (FIDE style), as the Tool's Game.
        openDraw: this.openDraw === toMove ? toMove : null,
        result: end ? { text: endResult(end, pos), reason: end } : null,
      });
    } else if (kind === "resign") {
      next = this.with({ openDraw: null, result: { text: side === "white" ? "0-1" : "1-0", reason: "resignation", side } });
    } else if (kind === "drawOffer") {
      if (side === toMove || this.ply < 1) return invalid("a draw offer comes from the side that has just moved");
      if (this.openDraw !== null) return invalid("a draw offer is already open");
      next = this.with({ openDraw: side });
    } else {
      if (side !== toMove) return invalid("a draw offer is answered by the side to move");
      if (this.openDraw !== opponent(side)) return invalid("no draw offer from the other side to answer");
      next = this.with({ openDraw: null, result: kind === "drawAccept" ? { text: "1/2-1/2", reason: "agreement" } : null });
    }
    if (entry.ply !== next.ply) return invalid(`ply ${entry.ply}, expected ${next.ply}`);
    if (entry.hash !== (await digest(next.pos))) return invalid("the hash doesn't match this page's digest");
    if (kind === "move" && (entry.end === true) !== next.closed) {
      return invalid(next.closed ? `the Move ends the Game (${next.result.text}) but isn't marked end` : "marked end, but the Game goes on");
    }
    const result = kind === "move" && entry.end === true ? next.result.text : null;
    if ((entry.result ?? null) !== result) return invalid(`result ${entry.result}, this page derives ${result ?? "none"}`);
    return { log: next.with({ entries: [...this.entries, entry] }) };
  }

  /** The Relay ended this Game because [side], to move, let its Deadline pass. The Result is this page's (V4). */
  timeUp(side) {
    if (this.closed) return { why: `the Relay ended on time a Game that is over here (${this.result.text})` };
    if (side !== this.toMove) return { why: `the Relay says ${side} ran out, but ${this.toMove} is to move` };
    return { log: this.with({ openDraw: null, result: { text: timeResult(this.pos), reason: "time", side } }) };
  }

  /**
   * The time loss of [ranOut], when it falls before [next]: a log closed on time takes no more Game
   * Events, so it closed before the first rematch or `timeResult` entry, or after the last entry
   * ([next] null). Null when nothing is due here.
   */
  closeOnTime(ranOut, next) {
    if (!ranOut || this.closed) return null;
    if (next && (!KINDS.includes(next.kind) || (!REMATCH_KINDS.includes(next.kind) && next.kind !== "timeResult"))) return null;
    return this.timeUp(ranOut);
  }

  async noChange(entry, invalid) {
    if (entry.ply !== this.ply) return invalid(`ply ${entry.ply}, expected ${this.ply}`);
    if (entry.hash !== (await digest(this.pos))) return invalid("the hash doesn't match this page's digest");
    return { log: this.with({ entries: [...this.entries, entry] }) };
  }

  async rematchEntry(entry, invalid) {
    if (entry.ply !== this.ply) return invalid(`ply ${entry.ply}, expected ${this.ply}`);
    if (entry.hash !== (await digest(this.pos))) return invalid("the hash doesn't match this page's digest");
    let rematch;
    if (entry.kind === "rematchOffer") {
      if (this.rematch) return invalid("a Game gets one rematch offer");
      const ref = entry.rematch;
      if (!ref || !GAME_ID.test(ref.gameId ?? "") || !TOKEN.test(ref.joinToken ?? "")) return invalid("a malformed rematch Game");
      rematch = { offeredBy: entry.side, gameId: ref.gameId, joinToken: ref.joinToken, answer: null };
    } else {
      if (!this.rematch) return invalid("no rematch offer to answer");
      if (this.rematch.answer !== null) return invalid("the rematch offer was already answered");
      if (this.rematch.offeredBy === entry.side) return invalid("only the other Seat answers a rematch offer");
      rematch = { ...this.rematch, answer: entry.kind === "rematchAccept" ? "accept" : "decline" };
    }
    return { log: this.with({ rematch, entries: [...this.entries, entry] }) };
  }

  /**
   * This page's own next entry for [side], of [kind] ({uci} for a move, {rematch} for an offer), as
   * the append body the Relay takes, or null when the rules or the protocol don't allow it now. It is
   * checked exactly as an arriving entry would be, so the page never sends what the phone refuses.
   */
  async draft(side, kind, { uci, rematch } = {}) {
    let pos = this.pos;
    let ply = this.ply;
    let end = null;
    if (kind === "move") {
      const step = uci && !this.closed ? playUci(this.pos, uci) : null;
      if (!step) return null;
      pos = step.pos;
      ply++;
      end = endAfter(pos, [...this.keys, positionKey(pos)]);
    }
    const body = { v: this.pin, seq: this.latestSeq + 1, ply, kind, hash: await digest(pos) };
    if (kind === "move") body.uci = uci;
    if (end) {
      body.end = true;
      body.result = endResult(end, pos);
    }
    if (kind === "timeResult") body.result = this.result?.text;
    if (rematch) body.rematch = rematch;
    const verdict = await this.check({ ...body, gameId: this.gameId, side, serverTime: Number.MAX_SAFE_INTEGER });
    return verdict.log ? body : null;
  }

  /**
   * [entries] checked one by one from the start, with the time loss of [ranOut] where it falls; the
   * first refusal stops it. Resolves to { log } or { why } / { unknownKind } (with the log so far).
   */
  static replay(gameId, pin, entries, ranOut = null) {
    return GameLog.start(gameId, pin).extend(entries, ranOut);
  }

  /** This log with [entries] (those after latestSeq) checked and added, then the time loss of [ranOut]. */
  async extend(entries, ranOut = null) {
    let log = this;
    for (const entry of entries) {
      if (entry.seq <= log.latestSeq) continue;
      const timed = log.closeOnTime(ranOut, entry);
      if (timed) {
        if (!timed.log) return { ...timed, log };
        log = timed.log;
      }
      const verdict = await log.check(entry);
      if (!verdict.log) return { ...verdict, log };
      log = verdict.log;
    }
    const timed = log.closeOnTime(ranOut, null);
    if (timed && !timed.log) return { ...timed, log };
    return { log: timed?.log ?? log };
  }
}
