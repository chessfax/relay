// v2 section 5: Find an opponent. Pairing first in first out on an identical Time Control,
// idempotency per seat secret, the cancel race, expiry and the cap.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { newToken, sha256Hex } from "../../src/secrets";
import { call, freshIp, freshV6, oneWindow, positionDigest } from "../helpers";
import { DAY, append2, events2, matchmaker, resetMatchmaker, tc } from "./helpers";

const enter = (seatSecret: string, timeControl: unknown = tc(3), ip: string = freshV6()) =>
  call("POST", "/v2/match", { ip, body: { v: "2.0", timeControl, seatSecret } });
const status = (seatSecret: string) => call("GET", "/v2/match", { secret: seatSecret });
const cancel = (seatSecret: string) => call("DELETE", "/v2/match", { secret: seatSecret });

beforeEach(resetMatchmaker);

describe("POST /v2/match", () => {
  it("waits alone, then pairs the next Ticket with the same Time Control into a started Game", async () => {
    const a = newToken();
    const b = newToken();
    const waiting = await enter(a);
    expect(waiting.status).toBe(200);
    expect(waiting.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    expect(waiting.json.ticketExpiresAt - Date.now()).toBeGreaterThan(7 * DAY - 60_000);

    const matched = await enter(b);
    expect(matched.json).toMatchObject({ status: "matched", timeControl: tc(3) });
    expect(Object.keys(matched.json)).toEqual(["status", "v", "gameId", "side", "timeControl", "startedAt", "serverTime"]);
    const other = await status(a);
    expect(other.json).toMatchObject({ status: "matched", gameId: matched.json.gameId, startedAt: matched.json.startedAt });
    expect([other.json.side, matched.json.side].sort()).toEqual(["black", "white"]);

    // Both secrets are Seats of the Game, which has started and has no invite.
    const secrets = { [matched.json.side]: b, [other.json.side]: a } as Record<"white" | "black", string>;
    const read = await events2(matched.json.gameId, secrets.white);
    expect(read.json).toMatchObject({ v: "2.0", status: "active", side: "white", timeControl: tc(3), inviteExpiresAt: null, ended: null });
    expect(read.json.createdAt).toBe(read.json.startedAt);
    expect(read.json.deadline).toBe(read.json.startedAt + 3 * DAY);
    expect((await append2(matched.json.gameId, secrets.white, { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status).toBe(201);
    expect((await append2(matched.json.gameId, secrets.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
  });

  it("pairs first in, first out, and only on an identical Time Control", async () => {
    const [one, three, oneLater, threeLater, oneLast] = Array.from({ length: 5 }, newToken) as [string, string, string, string, string];
    expect((await enter(one, tc(1))).json.status).toBe("waiting");
    expect((await enter(three, tc(3))).json.status).toBe("waiting");
    expect((await enter(oneLater, tc(1))).json.status).toBe("matched");
    const firstPair = (await status(one)).json.gameId;
    expect((await status(oneLater)).json.gameId).toBe(firstPair);
    expect((await status(three)).json.status).toBe("waiting");
    expect((await enter(oneLast, tc(1))).json.status).toBe("waiting");
    expect((await enter(threeLater, tc(3))).json.gameId).toBe((await status(three)).json.gameId);
  });

  it("is idempotent per seat secret, and a repeat ignores the body's Time Control (PV23)", async () => {
    const a = newToken();
    const first = await enter(a, tc(3));
    const again = await enter(a, tc(7));
    expect(again.json).toEqual(first.json);
    // The repeat opened no second Ticket: a 7-day Ticket finds no partner.
    expect((await enter(newToken(), tc(7))).json.status).toBe("waiting");
    const partner = await enter(newToken(), tc(3));
    expect(partner.json.status).toBe("matched");
    const repeat = await enter(a, tc(1));
    expect(repeat.json).toMatchObject({ status: "matched", gameId: partner.json.gameId, timeControl: tc(3) });
  });

  it("pins the Game to the default pin, and each phone plays it with the v of its own Ticket", async () => {
    const [a, b] = [newToken(), newToken()];
    await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.3", timeControl: tc(3), seatSecret: a } });
    const matched = await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: tc(3), seatSecret: b } });
    expect(matched.json).toMatchObject({ status: "matched", v: "2.0" });
    const secrets = { [matched.json.side]: { secret: b, v: "2.0" }, [matched.json.side === "white" ? "black" : "white"]: { secret: a, v: "2.3" } };
    for (const [ply, side, uci] of [[1, "white", "e2e4"], [2, "black", "e7e5"]] as const) {
      const { secret, v } = secrets[side]!;
      const res = await call("POST", `/v2/games/${matched.json.gameId}/events`, { secret, body: { v, seq: ply, ply, kind: "move", uci, hash: positionDigest(["e2e4", "e7e5"].slice(0, ply)) } });
      expect(res.status).toBe(201);
      expect(res.json.entry.v).toBe(v);
    }
    for (const { secret } of Object.values(secrets)) expect((await events2(matched.json.gameId, secret)).json).toMatchObject({ v: "2.0", latestSeq: 2 });
  });

  it("refuses a malformed body", async () => {
    expect((await enter("short")).json.error.code).toBe("bad_request");
    expect((await enter(newToken(), { kind: "live", base: 60, increment: 0 })).json.error.code).toBe("unsupported_time_control");
    expect((await enter(newToken(), tc(2))).json.error.code).toBe("bad_request");
    expect((await call("POST", "/v2/match", { ip: freshV6(), body: { v: "1.0", timeControl: tc(3), seatSecret: newToken() } })).json.error.code).toBe(
      "unsupported_version",
    );
  });

  it("is rate-limited per address, and GET and DELETE are not", async () => {
    await oneWindow();
    const ip = freshIp();
    for (let i = 0; i < 10; i++) expect((await enter(newToken(), tc(7), ip)).status).toBe(200);
    const limited = await enter(newToken(), tc(7), ip);
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("rate_limited");
    expect(limited.headers.get("Retry-After")).toBe("60");
    const mine = newToken();
    await enter(mine, tc(1));
    for (let i = 0; i < 15; i++) expect((await call("GET", "/v2/match", { secret: mine, ip })).status).toBe(200);
  });
});

describe("GET and DELETE /v2/match", () => {
  it("answer ticket_not_found for an unknown secret, and need one", async () => {
    expect((await status(newToken())).json.error.code).toBe("ticket_not_found");
    expect((await status(newToken())).status).toBe(404);
    expect((await cancel(newToken())).json.error.code).toBe("ticket_not_found");
    expect((await call("GET", "/v2/match")).json.error.code).toBe("bad_seat_secret");
    for (const secret of ["short", "x".repeat(44)]) {
      const res = await call("DELETE", "/v2/match", { secret });
      expect([res.status, res.json.error.code]).toEqual([401, "bad_seat_secret"]);
    }
  });

  it("cancel a waiting Ticket, which then never pairs", async () => {
    const a = newToken();
    await enter(a);
    expect(await cancel(a).then((r) => [r.status, r.json])).toEqual([200, { cancelled: true }]);
    expect((await status(a)).json.error.code).toBe("ticket_not_found");
    expect((await enter(newToken())).json.status).toBe("waiting");
  });

  it("lose the race to a pairing: a matched Ticket answers ticket_matched with its Game", async () => {
    const a = newToken();
    await enter(a);
    const b = await enter(newToken());
    const late = await cancel(a);
    expect(late.status).toBe(409);
    expect(late.json.error).toMatchObject({ code: "ticket_matched", status: "matched", gameId: b.json.gameId, timeControl: tc(3) });
  });

  it("serialise a cancel and a pairing that arrive together: exactly one wins", async () => {
    for (let round = 0; round < 5; round++) {
      const a = newToken();
      await enter(a);
      const [cancelled, paired] = await Promise.all([cancel(a), enter(newToken())]);
      if (cancelled.status === 200) expect(paired.json.status).toBe("waiting");
      else expect([cancelled.json.error.code, paired.json.status]).toEqual(["ticket_matched", "matched"]);
      await resetMatchmaker();
    }
  });
});

describe("expiry and the cap", () => {
  const expire = (seatSecret: string) =>
    sha256Hex(seatSecret).then((hash) =>
      runInDurableObject(matchmaker(), (_i, state) => state.storage.sql.exec("UPDATE tickets SET expires_at = ? WHERE seat_hash = ?", Date.now() - 1, hash)),
    );

  it("forgets a waiting Ticket after 7 days, and the same secret may open a new one", async () => {
    const a = newToken();
    await enter(a);
    await expire(a);
    expect((await status(a)).json.error.code).toBe("ticket_not_found");
    expect((await enter(newToken())).json.status).toBe("waiting");
    expect((await enter(a)).json.status).toBe("matched");
  });

  it("keeps a matched Ticket 7 days from the pairing, then forgets it", async () => {
    const a = newToken();
    await enter(a);
    await enter(newToken());
    const hash = await sha256Hex(a);
    const kept = await runInDurableObject(matchmaker(), (_i, state) =>
      state.storage.sql.exec<{ expires_at: number; started_at: number }>("SELECT expires_at, started_at FROM tickets WHERE seat_hash = ?", hash).one(),
    );
    expect(kept.expires_at).toBe(kept.started_at + 7 * DAY);
    await expire(a);
    expect((await status(a)).json.error.code).toBe("ticket_not_found");
  });

  it("refuses a Ticket once 1,000 are waiting, with Retry-After", async () => {
    await runInDurableObject(matchmaker(), (_i, state) => {
      for (let i = 0; i < 1_000; i++) {
        state.storage.sql.exec(
          "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at) VALUES (?, '2.0', ?, ?, ?)",
          i.toString(16).padStart(64, "0"),
          '{"kind":"correspondence","days":1}',
          Date.now(),
          Date.now() + 7 * DAY,
        );
      }
    });
    const full = await enter(newToken(), tc(7));
    expect(full.status).toBe(429);
    expect(full.json.error.code).toBe("matchmaker_full");
    expect(full.headers.get("Retry-After")).toBe("60");
    // A Ticket that pairs is refused too: the cap counts before pairing.
    expect((await enter(newToken(), tc(1))).json.error.code).toBe("matchmaker_full");
  });
});
