// protocol/vectors/requests-v3.json against the Worker. The same file runs in every vitest project:
// it reads the served request majors from GET /health and runs the cases whose relayMajors are that
// set, so each case runs in exactly one project.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { ORIGIN, freshIp, oneWindow } from "../helpers";
import { resetMatchmaker } from "../v2/helpers";
import {
  P,
  V,
  appendTo,
  at,
  freshContactInviteId,
  liveTicket,
  makeGame,
  newToken,
  openContactInvite,
  openLive,
  post,
  prelude,
  sameSet,
  sealVectorDay,
  send,
  servedMajors,
  shapeDiff,
  substitute,
  type CaseVector,
  type Subst,
  type VGame,
} from "./vectors-fixtures";

let served: number[] = [];
beforeAll(async () => {
  served = await servedMajors();
});
beforeEach(resetMatchmaker);

/** A Game pinned "2.0" made through /v3/, as a v3 client makes one in either served set. */
const v3Game = (opts: { invite?: "code" | "token"; started?: boolean; black?: string } = {}) => makeGame([1, 3], "2.0", opts);

/** A started 2.0 Game at latestSeq 3, latestPly 2, as the sync example reads it with since 3. */
async function gameAtSeq3(): Promise<VGame> {
  const game = await v3Game();
  await prelude([1, 3], game, { kind: "move", seq: 3, ply: 2 });
  await appendTo([1, 3], game, game.black!, { seq: 3, ply: 2, kind: "move", uci: "e7e5" });
  return game;
}

async function matchedTicket(): Promise<void> {
  expect((await post("/v3/match", { v: "3.0", timeControl: { kind: "correspondence", days: 3 }, seatSecret: newToken() })).status).toBe(200);
  const matched = await post("/v3/match", { v: "3.0", timeControl: { kind: "correspondence", days: 3 }, seatSecret: P.ticketSecret });
  expect(matched.json?.status, "the vectors' Ticket is matched").toBe("matched");
}

// What each request needs before it is sent: it returns the placeholders to replace.
const REQUEST_SETUP: Record<string, () => Promise<Subst>> = {
  health: async () => new Map(),
  games_create: async () => new Map(),
  invite_redeem: async () => {
    const game = await v3Game({ started: false });
    return new Map([[P.inviteCode, game.inviteCode!]]);
  },
  game_join: async () => {
    const game = await v3Game({ invite: "token" });
    return new Map([[P.rematchGameId, game.gameId], [P.joinToken, game.joinToken!]]);
  },
  invite_cancel: async () => {
    const game = await v3Game({ started: false });
    return new Map([[P.gameId, game.gameId], [P.creatorSecret, game.white]]);
  },
  game_cancel: async () => {
    const game = await v3Game();
    return new Map([[P.gameId, game.gameId], [P.creatorSecret, game.white]]);
  },
  sync: async () => new Map([[P.gameId, (await gameAtSeq3()).gameId]]),
  events_append: async () => {
    const game = await v3Game();
    await prelude([1, 3], game, { kind: "move", seq: 3, ply: 2 });
    return new Map([[P.gameId, game.gameId]]);
  },
  live_ticket: async () => new Map([[P.gameId, (await v3Game()).gameId]]),
  live: async () => {
    const game = await v3Game();
    return new Map([[P.ticket, (await liveTicket(game.gameId, game.black!)).ticket]]);
  },
  match_open: async () => new Map(),
  match_read: async () => {
    await matchedTicket();
    return new Map();
  },
  match_cancel: async () => {
    await matchedTicket();
    return new Map();
  },
  match_switch: async () => {
    // The example's bearer is a Ticket at 3 days, opened after one that waits at 7 days.
    const auth = V.requests.find((r) => r.name === "match_switch")!.example.headers!.Authorization!;
    const days = (n: number) => ({ kind: "correspondence", days: n });
    expect((await post("/v3/match", { v: "3.0", timeControl: days(7), seatSecret: newToken() })).json?.status).toBe("waiting");
    const own = await post("/v3/match", { v: "3.0", timeControl: days(3), seatSecret: auth.slice("Bearer ".length) });
    expect(own.json?.status, "the vectors' switching Ticket waits").toBe("waiting");
    return new Map();
  },
  contact_invite_open: async () => new Map([[P.contactInviteId, freshContactInviteId()], [P.creatorSecret, newToken()]]),
  contact_invite_read: async () => {
    const id = freshContactInviteId();
    await openContactInvite(id, newToken());
    return new Map([[P.contactInviteId, id]]);
  },
  contact_invite_redeem: async () => {
    const id = freshContactInviteId();
    await openContactInvite(id, newToken());
    return new Map([[P.contactInviteId, id]]);
  },
  contact_invite_cancel: async () => {
    const [id, secret] = [freshContactInviteId(), newToken()];
    await openContactInvite(id, secret);
    return new Map([[P.contactInviteId, id], [P.creatorSecret, secret]]);
  },
  log_index: async () => (await sealVectorDay(), new Map()),
  log_day: async () => (await sealVectorDay(), new Map()),
  log_entry: async () => (await sealVectorDay(), new Map()),
  find: async () => (await sealVectorDay(), new Map()),
};

/** The log reads whose example answer is deterministic once the vectors' day is sealed. */
const EXACT = new Set(["log_index", "log_day", "log_entry"]);

describe("requests", () => {
  it("has a setup for every request in the file, and none for a request it lacks", () => {
    expect(Object.keys(REQUEST_SETUP).sort()).toEqual(V.requests.map((r) => r.name).sort());
  });

  for (const r of V.requests) {
    const exact = EXACT.has(r.name);
    it(`${r.name}: ${r.method} ${r.path} answers ${r.response.status}${exact ? " equal to the example" : " in the example's shape"}`, async () => {
      const setup = REQUEST_SETUP[r.name];
      if (!setup) throw new Error(`no setup for request ${r.name}`);
      const subst = await setup();
      const res = await send({
        method: r.method,
        path: r.path,
        headers: substitute(r.example.headers, subst),
        body: substitute(r.example.body, subst),
      });
      expect(res.status, JSON.stringify(res.json)).toBe(r.response.status);
      if (r.response.status === 101) {
        expect(res.headers.get("Sec-WebSocket-Protocol")).toBe(V.live.selected);
      } else if (exact) {
        expect(res.json).toEqual(r.response.body);
      } else {
        expect(shapeDiff(r.response.body, res.json)).toEqual([]);
      }
    });
  }
});

/**
 * Each case's setup beyond the generic rules. Every case in the file has an entry, so a new case
 * fails here until someone says what it needs. The generic rules: a case with a `game` gets a Game
 * with that pin, started by the phone's secret redeeming its Invite Code; an append is preceded by
 * the entries its seq and ply need; a body naming the rematch Game or a Contact Invite gets one.
 */
interface CaseSetup {
  /** The case Game keeps its invite open. */
  notStarted?: true;
  /** The case Game is made with a join token, which the request's `joinToken` names. */
  joinToken?: true;
  /** The vectors' Public Log day is sealed first. */
  sealLog?: true;
}

const CASES: Record<string, CaseSetup> = {
  malformed_game_id: {},
  malformed_contact_invite_id: {},
  malformed_invite_code: {},
  missing_id: {},
  unsealed_day: { sealLog: true },
  malformed_day: { sealLog: true },
  malformed_h: { sealLog: true },
  entry_not_in_day: { sealLog: true },
  append_v3_on_v2_game: {},
  append_unserved_v: {},
  body_v_of_another_major: {},
  body_v_unserved: {},
  v3_append_on_v1_game: {},
  v3_append_on_v2_game: {},
  v3_sync_on_v1_game: {},
  v3_create_gamev_1: {},
  v3_rematch_of_v1_game: {},
  v3_create_gamev_2: {},
  v3_create_gamev_3: {},
  v3_create_default_after_flip: {},
  v3_rematch_of_v2_game_after_flip: {},
  v3_create_bad_gamev: {},
  v2_on_v2_game: {},
  v2_on_v1_game: {},
  v2_after_retirement: {},
  query_string: {},
  empty_query_string: {},
  missing_body: {},
  unknown_field_ignored: {},
  rematch_offer: {},
  order_size_before_bearer: {},
  order_v_before_id: {},
  order_id_before_bearer: {},
  bearer_missing: {},
  live_ticket_not_started: { notStarted: true },
  find_both_keys: {},
  v1_join_on_v2_game: { notStarted: true, joinToken: true },
  v3_append_on_v3_game: {},
  cross_major_pairing: {},
  switch_pairing_default_pin: {},
  switch_pairing_default_pin_after_flip: {},
  switch_no_ticket_waiting: {},
  switch_missing_bearer: {},
  switch_bad_time_control: {},
  switch_ticket_matched: {},
  switch_ticket_not_found: {},
  waiting_time_controls_v3: {},
  not_found: {},
  method_not_allowed: {},
  rate_limited_find: {},
  rate_limited_create: {},
  v2_log_index_after_retirement: { sealLog: true },
  v2_log_day_after_retirement: { sealLog: true },
  v2_log_entry_after_retirement: { sealLog: true },
  seat_hash_header_ignored_v3: {},
  seat_hash_header_ignored_v2: {},
};

const mentions = (c: CaseVector, placeholder: string) => JSON.stringify([c.request, c.before ?? []]).includes(placeholder);

/** Builds the state [c] needs and returns its placeholders. */
async function arrange(c: CaseVector): Promise<Subst> {
  const setup = CASES[c.name];
  if (!setup) throw new Error(`case ${c.name} has no entry in CASES: say what it needs`);
  const subst: Subst = new Map([["{h}", P.h]]);
  if (setup.sealLog) await sealVectorDay();
  if (c.game) {
    const game = await makeGame(served, c.game.v, { invite: setup.joinToken ? "token" : "code", started: !setup.notStarted });
    subst.set(P.gameId, game.gameId).set("{gameId}", game.gameId).set(P.creatorSecret, game.white);
    if (setup.joinToken) subst.set(P.joinToken, game.joinToken!);
    const body = c.request.body as Record<string, unknown> | null | undefined;
    if (game.black && c.request.path.endsWith("/events") && c.request.method === "POST" && body && typeof body.seq === "number") {
      await prelude(served, game, body as never);
    }
  }
  if (mentions(c, P.rematchGameId)) {
    const rematch = await makeGame(served, "2.0", { invite: "token" });
    subst.set(P.rematchGameId, rematch.gameId).set(P.joinToken, rematch.joinToken!);
  }
  if (mentions(c, P.contactInviteId)) {
    const id = freshContactInviteId();
    await openContactInvite(id, newToken());
    subst.set(P.contactInviteId, id);
  }
  return subst;
}

const ran = new Set<string>();

describe("cases", () => {
  it("has an entry in CASES for every case in the file, and none for a case it lacks", () => {
    expect(Object.keys(CASES).sort()).toEqual(V.cases.map((c) => c.name).sort());
  });

  it("names only the served sets the vitest projects run, [1, 2, 3] and [1, 3]", () => {
    for (const c of V.cases) expect(sameSet(c.relayMajors, [1, 2, 3]) || sameSet(c.relayMajors, [1, 3]), c.name).toBe(true);
  });

  for (const c of V.cases) {
    const rest = c.code ? ` ${c.code}` : "";
    it(`${c.name} [${c.relayMajors.join(",")}]: ${c.request.method} ${c.request.path} answers ${c.status}${rest}`, async (ctx: TestContext) => {
      if (!sameSet(c.relayMajors, served)) return ctx.skip(`this project serves [${served.join(",")}]`);
      ran.add(c.name);
      if (c.rateLimit) await oneWindow();
      const subst = await arrange(c);
      for (const before of c.before ?? []) {
        const res = await send(substitute(before, subst));
        expect(res.status, `before ${before.method} ${before.path}: ${JSON.stringify(res.json)}`).toBeLessThan(300);
      }
      const req = { ...c.request, path: substitute(c.request.path, subst), headers: substitute(c.request.headers ?? {}, subst), body: substitute(c.request.body, subst) };
      const url = c.rawUrl ? ORIGIN + c.rawUrl.slice(new URL(c.rawUrl).origin.length) : undefined;
      const ip = freshIp();
      let res = await send(req, { ip, url });
      if (c.rateLimit) {
        // The vector allows the refusal anywhere up to request `by`; workerd counts exactly, so this
        // Relay's own expectation is the first refusal on request limit + 1.
        let sent = 1;
        while (res.status !== 429 && sent < c.rateLimit.by) (res = await send(req, { ip, url })), sent++;
        expect(sent, "the first refusal, counted exactly in workerd").toBe(c.rateLimit.limit + 1);
        expect(res.headers.get("Retry-After")).toBe(String(c.rateLimit.retryAfter));
      }
      expect(res.status, JSON.stringify(res.json)).toBe(c.status);
      if (c.code) expect(res.json?.error?.code).toBe(c.code);
      const extraIn = c.code ? res.json?.error : res.json;
      for (const [path, value] of Object.entries(c.extra ?? {})) expect(at(extraIn, path), path).toEqual(value);
    });
  }

  it("ran every case whose relayMajors are this project's served set", () => {
    expect(sameSet(served, [1, 2, 3]) || sameSet(served, [1, 3]), `served [${served.join(",")}]`).toBe(true);
    expect([...ran].sort()).toEqual(V.cases.filter((c) => sameSet(c.relayMajors, served)).map((c) => c.name).sort());
  });
});

describe("sync", () => {
  it("answers each Game's result inside a 200, in request order", async () => {
    const game = await gameAtSeq3();
    const other = await v3Game({ invite: "token" });
    const subst: Subst = new Map([[P.gameId, game.gameId], [P.rematchGameId, other.gameId]]);
    const res = await send({ method: "POST", path: "/v3/sync", body: substitute(V.sync.request, subst) });
    expect(res.status, JSON.stringify(res.json)).toBe(V.sync.response.status);
    const expected = substitute(V.sync.response.body.results, subst) as Record<string, any>[];
    expect(res.json.results.map((r: any) => r.gameId)).toEqual(expected.map((r) => r.gameId));
    for (const [i, want] of expected.entries()) {
      const got = res.json.results[i];
      expect(got.ok, `result ${i}`).toBe(want.ok);
      if (want.ok === false) expect(got.error.code, `result ${i}`).toBe(want.error.code);
      expect(shapeDiff(want, got), `result ${i}`).toEqual([]);
    }
  });

  // The whole-batch cases name only why; this builds the body each describes.
  const WHOLE_BATCH: Record<string, () => unknown> = {
    "six Games": () => ({ ...V.sync.request, games: Array.from({ length: 6 }, () => V.sync.request.games[0]) }),
    "a seatSecret that isn't 43 base64url characters": () => ({ ...V.sync.request, games: [{ ...V.sync.request.games[0], seatSecret: "Th8x" }] }),
  };

  it("has a body for every whole-batch case", () => {
    expect(Object.keys(WHOLE_BATCH).sort()).toEqual(V.sync.wholeBatch.map((w) => w.why).sort());
  });

  for (const w of V.sync.wholeBatch) {
    it(`fails the whole batch for ${w.why}: ${w.status} ${w.code}`, async () => {
      const build = WHOLE_BATCH[w.why];
      if (!build) throw new Error(`no body for whole-batch case "${w.why}"`);
      const res = await send({ method: "POST", path: "/v3/sync", body: build() as never });
      expect(res.status, JSON.stringify(res.json)).toBe(w.status);
      expect(res.json?.error?.code).toBe(w.code);
    });
  }
});

describe("live", () => {
  const freshTicket = async () => {
    const game = await v3Game();
    return (await liveTicket(game.gameId, game.black!)).ticket;
  };

  for (const [i, valid] of V.live.valid.entries()) {
    it(`opens with valid list ${i} (${JSON.stringify(valid.header.slice(0, 24))}…) holding a fresh ticket`, async () => {
      const res = await openLive(valid.header.replace(valid.ticket, await freshTicket()));
      expect(res.status, JSON.stringify(res.json)).toBe(101);
      expect(res.headers.get("Sec-WebSocket-Protocol")).toBe(V.live.selected);
    });
  }

  for (const invalid of V.live.invalid) {
    it(`refuses ${invalid.why} with 400 bad_request, even around a fresh ticket`, async () => {
      const res = await openLive(invalid.header.replace(P.ticket, await freshTicket()));
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(res.json?.error?.code).toBe("bad_request");
    });
  }

  const header = (ticket: string) => `${V.live.selected}, ticket.${ticket}`;

  // The refused cases name only why; this sends what each describes and returns the answer.
  const REFUSED: Record<string, { timeout?: number; run: (vectorHeader?: string) => Promise<Awaited<ReturnType<typeof openLive>>> }> = {
    "a forged ticket: well formed, not made by the Relay": { run: async (h) => openLive(h!) },
    "a stale ticket: past its expiresAt (at most 60 seconds)": {
      timeout: 90_000,
      run: async () => {
        const game = await v3Game();
        const { ticket, expiresAt } = await liveTicket(game.gameId, game.black!);
        expect(expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 1_000));
        return openLive(header(ticket));
      },
    },
    "a ticket used once already": {
      run: async () => {
        const ticket = await freshTicket();
        expect((await openLive(header(ticket))).status, "first use").toBe(101);
        return openLive(header(ticket));
      },
    },
    "a ticket made under a key replaced since (the AddressKey object was evicted)": {
      run: async () => {
        const ticket = await freshTicket();
        const instance = env.ADDRESS_KEY.getByName("live-ticket");
        await expect(runInDurableObject(instance, (_i, state) => state.abort("evicted by the test"))).rejects.toThrow();
        return openLive(header(ticket));
      },
    },
    "no Upgrade: websocket": { run: async () => openLive(header(await freshTicket()), false) },
  };

  it("has a request for every refused case", () => {
    expect(Object.keys(REFUSED).sort()).toEqual(V.live.refused.map((r) => r.why).sort());
  });

  for (const refused of V.live.refused) {
    const entry = REFUSED[refused.why];
    it(
      `refuses ${refused.why} with ${refused.status} ${refused.code}`,
      async () => {
        if (!entry) throw new Error(`no request for refused case "${refused.why}"`);
        const res = await entry.run(refused.header);
        expect(res.status, JSON.stringify(res.json)).toBe(refused.status);
        expect(res.json?.error?.code).toBe(refused.code);
      },
      entry?.timeout,
    );
  }
});

describe("page", () => {
  // The page itself is tested elsewhere; this keeps the vectors' page section read here.
  it("puts no run of 7+ digits or 8+ hex characters outside the fragment of any link", () => {
    expect(V.page.links.length).toBeGreaterThan(0);
    for (const link of V.page.links) {
      const outside = link.split("#")[0]!;
      expect(outside, link).not.toMatch(/\d{7,}|[0-9a-f]{8,}/i);
    }
  });
});
