// The web client's side of ChessFax protocol v2 (docs/protocol.md): creating and joining Games by
// Invite Code, reading and checking their logs, and sending its own Game Events. It does what the
// protocol asks of a phone ("What the phone does with this"): every Seat secret it chooses is saved
// before the request that uses it (W9), each Game has one queue of pending entries saved before they
// are sent and resent until stored (C8), every entry is checked by the browser's rules (GameLog) and
// any disagreement stops the Game as "Out of sync" (C5), and the Result of a Game lost on time is
// derived here and sent as a `timeResult` (PV36).
//
// No DOM: fetch, storage (a localStorage-like object) and the clock are passed in, so Node tests it
// against a fake Relay and a real local one (scripts/relay-play-test.mjs, scripts/play-games.mjs
// --web). The page's UI is play.js.

import { GameLog, opponent } from "./game-log.js";

export const V = "2.0";
export const DAYS = [1, 3, 7];
/** The most Games one browser holds at once, open invites included, as a phone (E7, F9). */
export const MAX_GAMES = 5;
export const STORE_KEY = "chessfax-play";

/** 32 random bytes in unpadded base64url: a Seat secret (docs/protocol.md "Conventions"). */
export function freshSecret(random = globalThis.crypto) {
  const bytes = random.getRandomValues(new Uint8Array(32));
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256hex(text) {
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The saved state: { games: {gameId: record}, seats: [pending Seat] }. */
class Store {
  constructor(storage) {
    this.storage = storage;
  }

  load() {
    try {
      const data = JSON.parse(this.storage.getItem(STORE_KEY) ?? "null");
      if (data && data.v === 1) return data;
    } catch {
      // A store this page can't read is left alone, and a fresh one is used.
    }
    return { v: 1, games: {}, seats: [] };
  }

  save(data) {
    this.storage.setItem(STORE_KEY, JSON.stringify(data));
  }
}

/**
 * One browser's Games. [base] is the Relay's origin ("" for the page's own), [fetch] and [storage]
 * as the browser's, [now] the local clock in ms.
 */
export class Client {
  constructor({ base = "", fetch = globalThis.fetch.bind(globalThis), storage, now = () => Date.now(), random = globalThis.crypto } = {}) {
    this.base = base;
    this.fetch = fetch;
    this.store = new Store(storage);
    this.now = now;
    this.random = random;
    this.data = this.store.load();
    /** gameId -> the latest read: { log, read, offset }, kept in memory only. */
    this.views = new Map();
    this.queue_ = Promise.resolve();
  }

  /**
   * Runs [f] after every call run() was given before it has finished, as the Tool's `locked`: a read
   * that started before a Move was sent must not finish after it and put back the log without it.
   * The page sends every action and every poll through here.
   */
  run(f) {
    const next = this.queue_.then(() => f());
    this.queue_ = next.catch(() => {});
    return next;
  }

  save() {
    this.store.save(this.data);
  }

  reload() {
    this.data = this.store.load();
  }

  // ---- The Relay --------------------------------------------------------------------------------

  /** One request. Resolves to { status, json }, or { offline: true } when the Relay can't be reached. */
  async api(method, path, { body, secret } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (secret) headers.Authorization = `Bearer ${secret}`;
    let res;
    try {
      res = await this.fetch(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      return { offline: true };
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      // A body that isn't JSON (a platform error page) is read as no answer.
      return { offline: true };
    }
    return { status: res.status, json };
  }

  // ---- The list -----------------------------------------------------------------------------------

  games() {
    return Object.values(this.data.games).sort((a, b) => b.createdAt - a.createdAt);
  }

  game(gameId) {
    return this.data.games[gameId] ?? null;
  }

  /** Games that count toward the cap: open invites and Games still being played, plus Seats being taken. */
  slotsUsed() {
    return this.games().filter((g) => g.status !== "closed" && !g.halt).length + this.data.seats.length;
  }

  /** Forgets a Game in this browser. Its Seat secret is gone with it: nothing can bring it back (E6). */
  forget(gameId) {
    delete this.data.games[gameId];
    this.views.delete(gameId);
    this.save();
  }

  // ---- Starting a Game ----------------------------------------------------------------------------

  /** Share a code: creates a Game where this browser plays [side] at [days] per Move. */
  async create(side, days) {
    if (this.slotsUsed() >= MAX_GAMES) return { refused: "cap" };
    const res = await this.api("POST", "/v2/games", { body: { v: V, side, timeControl: { kind: "correspondence", days }, invite: "code" } });
    if (res.offline) return { refused: "offline" };
    if (res.status !== 201) return { refused: res.json?.error?.code ?? "error" };
    const g = res.json;
    if (g.v?.split(".")[0] !== "2" || g.timeControl?.kind !== "correspondence") return { refused: "update" };
    const record = {
      gameId: g.gameId, secret: g.seatSecret, side: g.side, timeControl: g.timeControl, createdAt: this.now(),
      inviteCode: g.inviteCode, inviteExpiresAt: g.inviteExpiresAt, status: "waiting", pending: [], halt: null,
    };
    this.data.games[g.gameId] = record;
    this.save();
    return { game: record };
  }

  /**
   * Enter a code: takes the other Seat of the Game behind [code]. The secret is saved first and sent
   * again until the Relay answers, so a lost answer never loses the Seat (W9).
   */
  async redeem(code) {
    const clean = code.trim();
    if (!clean) return { refused: "invite_not_found" };
    let seat = this.data.seats.find((s) => s.code === clean);
    if (!seat) {
      if (this.slotsUsed() >= MAX_GAMES) return { refused: "cap" };
      seat = { secret: freshSecret(this.random), code: clean, createdAt: this.now() };
      this.data.seats.push(seat);
      this.save();
    }
    return this.takeSeat(seat);
  }

  /** Sends a pending Seat's redeem or join again; every one is retried by [syncSeats]. */
  async takeSeat(seat) {
    const path = seat.code ? `/v2/invites/${encodeURIComponent(seat.code)}/redeem` : `/v2/games/${seat.gameId}/join`;
    const body = seat.code ? { v: V, seatSecret: seat.secret } : { v: V, seatSecret: seat.secret, joinToken: seat.joinToken };
    const res = await this.api("POST", path, { body });
    if (res.offline) return { refused: "offline" };
    const drop = () => {
      this.data.seats = this.data.seats.filter((s) => s.secret !== seat.secret);
      this.save();
    };
    if (res.status !== 200) {
      // 429 keeps the Seat to try again; every other refusal is final for this secret.
      if (res.status !== 429) drop();
      return { refused: res.json?.error?.code ?? "error" };
    }
    const g = res.json;
    if (g.v?.split(".")[0] !== "2" || g.timeControl?.kind !== "correspondence") {
      drop();
      return { refused: "update" };
    }
    const record = this.data.games[g.gameId] ?? {
      gameId: g.gameId, secret: seat.secret, side: g.side, timeControl: g.timeControl, createdAt: this.now(),
      startedAt: g.startedAt, status: "active", pending: [], halt: null, rematchOf: seat.rematchOf ?? null,
    };
    this.data.games[g.gameId] = record;
    drop();
    if (seat.rematchOf) await this.answerRematch(seat.rematchOf, "rematchAccept");
    return { game: record };
  }

  /** Every Seat still waiting for an answer, sent again. */
  async syncSeats() {
    for (const seat of [...this.data.seats]) await this.takeSeat(seat);
  }

  /** Cancels this browser's open invite. Exactly one of cancel and redeem wins (G2). */
  async cancelInvite(gameId) {
    const g = this.game(gameId);
    if (!g || g.status !== "waiting") return { refused: "not_allowed" };
    const res = await this.api("DELETE", `/v2/games/${gameId}/invite`, { secret: g.secret });
    if (res.offline) return { refused: "offline" };
    if (res.status === 200 || res.json?.error?.code === "game_not_found") {
      this.forget(gameId);
      return { cancelled: true };
    }
    if (res.json?.error?.code === "invite_redeemed") {
      await this.refresh(gameId);
      return { refused: "invite_redeemed" };
    }
    return { refused: res.json?.error?.code ?? "error" };
  }

  // ---- Reading a Game -----------------------------------------------------------------------------

  /**
   * Reads [gameId] from the Relay, checks the new entries, closes it on time where the Relay says so,
   * sends a `timeResult` when this page owes one, then sends any pending entry. Resolves to the view
   * (see view()).
   */
  async refresh(gameId) {
    const g = this.game(gameId);
    if (!g) return null;
    if (g.halt) return this.view(gameId);
    const known = this.views.get(gameId);
    const since = known?.log?.latestSeq ?? 0;
    const res = await this.api("GET", `/v2/games/${gameId}/events?since=${since}`, { secret: g.secret });
    if (res.offline) {
      this.views.set(gameId, { ...(known ?? {}), offline: true });
      return this.view(gameId);
    }
    if (res.status !== 200) {
      const code = res.json?.error?.code;
      if (code === "game_not_found" || code === "bad_seat_secret") this.halt(g, "gone", code);
      else if (code === "version_mismatch" || code === "unsupported_version") this.halt(g, "update", code);
      return this.view(gameId);
    }
    const read = res.json;
    const offset = read.serverTime - this.now();
    if (read.v?.split(".")[0] !== "2" || read.timeControl?.kind !== "correspondence") {
      this.halt(g, "update", `protocol ${read.v}, Time Control ${read.timeControl?.kind}`);
      return this.view(gameId);
    }
    g.status = read.status;
    if (read.startedAt && !g.startedAt) g.startedAt = read.startedAt;
    if (read.status === "waiting") {
      this.save();
      this.views.set(gameId, { log: null, read, offset });
      return this.view(gameId);
    }
    const ranOut = read.ended?.reason === "time" ? read.ended.side : null;
    const base = known?.log ?? GameLog.start(gameId);
    const verdict = await base.extend(read.entries, ranOut);
    if (verdict.unknownKind) this.halt(g, "update", `kind ${verdict.unknownKind}`);
    else if (verdict.why) this.halt(g, "out-of-sync", verdict.why);
    const log = verdict.log;
    // The stored timeResult (the other side's, or this page's) must be the Result this page derives.
    if (!g.halt && read.ended?.reason === "time" && read.ended.result && log.result && read.ended.result !== log.result.text) {
      this.halt(g, "out-of-sync", `the stored Result on time is ${read.ended.result}, this page derives ${log.result.text}`);
    }
    if (!g.halt && read.ended && !log.closed) this.halt(g, "out-of-sync", `the Relay closed the Game (${read.ended.reason}) but it goes on here`);
    this.views.set(gameId, { log, read, offset, offline: false });
    this.save();
    if (g.halt) return this.view(gameId);
    // Pending entries the log has overtaken are re-drafted or dropped (C8).
    await this.settlePending(g, log);
    if (log.result?.reason === "time" && log.storedTimeResult === null && !read.ended?.result && !g.pending.some((p) => p.kind === "timeResult")) {
      const body = await log.draft(g.side, "timeResult");
      if (body) {
        g.pending.push({ kind: "timeResult", body });
        this.save();
      }
    }
    if (g.pending.length) return this.flush(gameId);
    return this.view(gameId);
  }

  halt(g, reason, why) {
    g.halt = { reason, why };
    this.save();
  }

  /** The Game as the page draws it. */
  view(gameId) {
    const g = this.game(gameId);
    if (!g) return null;
    const v = this.views.get(gameId) ?? {};
    const log = v.log ?? null;
    const read = v.read ?? null;
    const deadline = read?.deadline ?? null;
    return {
      game: g,
      log,
      offline: Boolean(v.offline),
      status: g.status,
      halt: g.halt,
      side: g.side,
      yourMove: Boolean(log && !log.closed && log.toMove === g.side && !g.pending.some((p) => p.kind === "move")),
      deadline,
      /** ms left before the side to move's Deadline, by the Relay's clock. */
      timeLeft: deadline === null || v.offset === undefined ? null : deadline - (this.now() + v.offset),
      ended: read?.ended ?? null,
      openDraw: log?.openDraw ?? null,
      rematch: log?.rematch ?? null,
      pending: g.pending,
    };
  }

  // ---- Own Game Events ----------------------------------------------------------------------------

  /** Plays [uci]; with [offerDraw], offers a draw with it ("Send and offer draw"). */
  async move(gameId, uci, { offerDraw = false } = {}) {
    const added = await this.queue(gameId, "move", { uci });
    if (added.refused) return added;
    if (offerDraw) await this.queueAfter(gameId, "drawOffer");
    return this.flush(gameId);
  }

  /** Offers a draw after this side's own Move (R1: only the side that has just moved). */
  offerDraw(gameId) {
    return this.send(gameId, "drawOffer");
  }

  acceptDraw(gameId) {
    return this.send(gameId, "drawAccept");
  }

  declineDraw(gameId) {
    return this.send(gameId, "drawDecline");
  }

  resign(gameId) {
    return this.send(gameId, "resign");
  }

  async send(gameId, kind, extra) {
    const added = await this.queue(gameId, kind, extra);
    if (added.refused) return added;
    return this.flush(gameId);
  }

  /** Drafts [kind] on the current log and saves it as pending, or refuses. */
  async queue(gameId, kind, extra = {}) {
    const g = this.game(gameId);
    const log = this.views.get(gameId)?.log;
    if (!g || !log) return { refused: "not_loaded" };
    if (g.halt) return { refused: g.halt.reason };
    if (g.pending.length) return { refused: "pending" };
    const body = await log.draft(g.side, kind, extra);
    if (!body) return { refused: "not_allowed" };
    g.pending.push({ kind, body, extra });
    this.save();
    return { queued: body };
  }

  /** Drafts [kind] as it will stand once every pending entry is stored (a draw offer after this Move). */
  async queueAfter(gameId, kind) {
    const g = this.game(gameId);
    let log = this.views.get(gameId)?.log;
    for (const p of g.pending) {
      const verdict = await log.check({ ...p.body, gameId, side: g.side, serverTime: Number.MAX_SAFE_INTEGER });
      if (!verdict.log) return { refused: "not_allowed" };
      log = verdict.log;
    }
    const body = await log.draft(g.side, kind);
    if (!body) return { refused: "not_allowed" };
    g.pending.push({ kind, body, extra: {} });
    this.save();
    return { queued: body };
  }

  /**
   * Re-drafts each pending entry on [log] when the log has moved past it (the other side's entry
   * took its seq), keeping its kind and Move; drops it when it no longer makes sense there.
   */
  async settlePending(g, log) {
    if (!g.pending.length) return;
    const first = g.pending[0];
    if (first.body.seq > log.latestSeq) return;
    // Our own entry may already be in the log (an answer lost on the way): then it is done.
    const stored = log.entries[first.body.seq - 1];
    if (stored && stored.side === g.side && stored.kind === first.body.kind && (stored.uci ?? null) === (first.body.uci ?? null)) {
      g.pending.shift();
      this.save();
      return this.settlePending(g, log);
    }
    const kept = [];
    let at = log;
    for (const p of g.pending) {
      const body = await at.draft(g.side, p.kind, p.extra ?? {});
      if (!body) break;
      const verdict = await at.check({ ...body, gameId: g.gameId, side: g.side, serverTime: Number.MAX_SAFE_INTEGER });
      kept.push({ ...p, body });
      at = verdict.log;
    }
    g.rolledBack = kept.length < g.pending.length ? g.pending.slice(kept.length).map((p) => p.kind) : null;
    g.pending = kept;
    this.save();
  }

  /** Sends the pending entries in order. Each is resent until the Relay stores or refuses it. */
  async flush(gameId) {
    const g = this.game(gameId);
    let stored = false;
    while (g && g.pending.length && !g.halt) {
      const p = g.pending[0];
      const res = await this.api("POST", `/v2/games/${gameId}/events`, { body: p.body, secret: g.secret });
      if (res.offline) {
        this.views.set(gameId, { ...(this.views.get(gameId) ?? {}), offline: true });
        return this.view(gameId);
      }
      if (res.status === 200 || res.status === 201) {
        g.pending.shift();
        this.save();
        const known = this.views.get(gameId);
        const verdict = await known.log.check(res.json.entry);
        if (!verdict.log) {
          this.halt(g, "out-of-sync", verdict.why ?? `kind ${verdict.unknownKind}`);
          return this.view(gameId);
        }
        this.views.set(gameId, { ...known, log: verdict.log });
        stored = true;
        continue;
      }
      const code = res.json?.error?.code;
      if (code === "seq_conflict") {
        // Read what came first, re-draft or drop, then go on sending.
        return this.refresh(gameId);
      }
      if (code === "version_mismatch" || code === "unsupported_version") {
        this.halt(g, "update", code);
        return this.view(gameId);
      }
      if (code === "rate_limited") return this.view(gameId);
      // time_up, game_closed and every other refusal: the entry can't be stored. Drop it and read
      // the Game, which shows why (a Game lost on time, resigned, or answered first).
      g.rolledBack = g.pending.map((q) => q.kind);
      g.pending = [];
      this.save();
      return this.refresh(gameId);
    }
    // Read once more after storing: the Relay's `ended` and Deadline follow from what was stored.
    if (stored && g && !g.halt) return this.refresh(gameId);
    return this.view(gameId);
  }

  // ---- Rematch --------------------------------------------------------------------------------------

  /** Offers a rematch, Sides swapped and the same days per Move: a new Game with a join token, then the offer. */
  async offerRematch(gameId) {
    const g = this.game(gameId);
    const log = this.views.get(gameId)?.log;
    if (!g || !log || !log.closed || log.rematch || g.pending.length || g.halt) return { refused: "not_allowed" };
    if (this.slotsUsed() >= MAX_GAMES) return { refused: "cap" };
    const side = opponent(g.side);
    const res = await this.api("POST", "/v2/games", { body: { v: V, side, timeControl: g.timeControl, invite: "token" } });
    if (res.offline) return { refused: "offline" };
    if (res.status !== 201) return { refused: res.json?.error?.code ?? "error" };
    const c = res.json;
    this.data.games[c.gameId] = {
      gameId: c.gameId, secret: c.seatSecret, side: c.side, timeControl: c.timeControl, createdAt: this.now(),
      inviteExpiresAt: c.inviteExpiresAt, status: "waiting", pending: [], halt: null, rematchOf: gameId,
    };
    this.save();
    const sent = await this.send(gameId, "rematchOffer", { rematch: { gameId: c.gameId, joinToken: c.joinToken } });
    if (this.game(gameId)?.rolledBack?.includes("rematchOffer")) await this.cancelInvite(c.gameId);
    return sent;
  }

  /** Accepts the other Seat's rematch offer: takes the new Game's Seat (saved first), then answers. */
  async acceptRematch(gameId) {
    const g = this.game(gameId);
    const rematch = this.views.get(gameId)?.log?.rematch;
    if (!g || !rematch || rematch.offeredBy === g.side || rematch.answer || g.pending.length || g.halt) return { refused: "not_allowed" };
    let seat = this.data.seats.find((s) => s.gameId === rematch.gameId);
    if (!seat) {
      if (this.slotsUsed() >= MAX_GAMES) return { refused: "cap" };
      seat = { secret: freshSecret(this.random), gameId: rematch.gameId, joinToken: rematch.joinToken, rematchOf: gameId, createdAt: this.now() };
      this.data.seats.push(seat);
      this.save();
    }
    return this.takeSeat(seat);
  }

  declineRematch(gameId) {
    return this.send(gameId, "rematchDecline");
  }

  async answerRematch(gameId, kind) {
    if (!this.views.get(gameId)?.log) await this.refresh(gameId);
    return this.send(gameId, kind);
  }

  // ---- The Log code -----------------------------------------------------------------------------

  /** The Game's `game` in the Public Log: SHA-256 of its gameId (docs/protocol.md "Log Entry"). */
  logGame(gameId) {
    return sha256hex(gameId);
  }
}
