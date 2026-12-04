// v2 section 1: the typed Time Control, and the two majors kept apart (R6).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newToken } from "../../src/secrets";
import { ORIGIN, call, create, events, freshV6, start } from "../helpers";
import { append2, create2, events2, redeem2, start2, tc } from "./helpers";

const post = (timeControl: unknown) =>
  call("POST", "/v2/games", { ip: freshV6(), body: { v: "2.0", side: "white", timeControl } });

describe("a v2 create", () => {
  it("takes a correspondence Time Control and answers it in place of daysPerMove", async () => {
    for (const days of [1, 3, 7]) {
      const res = await post(tc(days));
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({ v: "2.0", side: "white", timeControl: { kind: "correspondence", days } });
      expect(res.json).not.toHaveProperty("daysPerMove");
      expect(Object.keys(res.json)).toEqual(["v", "gameId", "side", "timeControl", "inviteExpiresAt", "serverTime", "seatSecret", "inviteCode"]);
    }
  });

  it("refuses the reserved live kind and any unknown kind with unsupported_time_control", async () => {
    for (const timeControl of [{ kind: "live", base: 300, increment: 5 }, { kind: "blitz", days: 3 }, { kind: "", days: 3 }]) {
      const res = await post(timeControl);
      expect(res.status, JSON.stringify(timeControl)).toBe(400);
      expect(res.json.error.code).toBe("unsupported_time_control");
    }
  });

  it("refuses a missing or malformed Time Control, and daysPerMove alone, with bad_request", async () => {
    for (const timeControl of [undefined, null, 3, "correspondence", [], { days: 3 }, { kind: 1, days: 3 }, tc(2), { kind: "correspondence" }]) {
      const res = await post(timeControl);
      expect(res.status, JSON.stringify(timeControl)).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
    const old = await call("POST", "/v2/games", { ip: freshV6(), body: { v: "2.0", side: "white", daysPerMove: 3 } });
    expect(old.json.error.code).toBe("bad_request");
  });

  it("carries the Time Control through redeem and read, with ended null while open", async () => {
    const created = await create2("black", 7);
    const redeemed = await redeem2(created.inviteCode);
    expect(redeemed.status).toBe(200);
    expect(redeemed.json).toMatchObject({ v: "2.0", gameId: created.gameId, side: "white", timeControl: tc(7) });
    expect(redeemed.json).not.toHaveProperty("daysPerMove");
    const read = await events2(created.gameId, created.seatSecret);
    expect(read.json).toMatchObject({ status: "active", timeControl: tc(7), ended: null });
    expect(read.json.deadline).toBe(read.json.startedAt + 7 * 86_400_000);
    expect(Object.keys(read.json)).toEqual([
      "v", "gameId", "status", "side", "timeControl", "createdAt", "startedAt", "inviteExpiresAt", "latestSeq",
      "latestPly", "openDrawBy", "deadline", "ended", "rematch", "serverTime", "entries",
    ]);
  });
});

describe("v2 kinds", () => {
  it("have no claim", async () => {
    const game = await start2();
    const res = await append2(game.gameId, game.black, { seq: 1, ply: 0, kind: "claim" });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
  });

  it("are not taken on v1, where contactOffer is unknown and result is ignored as before", async () => {
    const game = await start();
    const res = await call("POST", `/v1/games/${game.gameId}/events`, {
      secret: game.white,
      body: { v: "1.0", seq: 1, ply: 0, kind: "contactOffer", contact: newToken(), hash: "0".repeat(64) },
    });
    expect(res.json.error.code).toBe("bad_request");
  });
});

describe("the two majors (R6)", () => {
  it("keep a v1 Game under /v1/ and a v2 Game under /v2/", async () => {
    const v1 = await start();
    const v2 = await start2();
    const cross = [
      await events2(v1.gameId, v1.white),
      await events(v2.gameId, v2.white),
      await append2(v1.gameId, v1.white, { seq: 1, ply: 1, kind: "move", uci: "e2e4" }),
    ];
    for (const res of cross) {
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe("version_mismatch");
    }
    const sync = await call("POST", "/v2/sync", { body: { v: "2.0", games: [{ gameId: v1.gameId, seatSecret: v1.white }, { gameId: v2.gameId, seatSecret: v2.white }] } });
    expect(sync.json.results[0]).toMatchObject({ ok: false, error: { code: "version_mismatch", gameV: "1.0" } });
    expect(sync.json.results[1]).toMatchObject({ ok: true, game: { v: "2.0" } });
    const v1Sync = await call("POST", "/v1/sync", { body: { v: "1.0", games: [{ gameId: v2.gameId, seatSecret: v2.white }] } });
    expect(v1Sync.json.results[0].error.code).toBe("version_mismatch");
  });

  it("refuse a v1 invite redeemed under /v2/, and a cross-major live socket or cancel", async () => {
    const v1 = await create();
    const res = await redeem2(v1.inviteCode!);
    expect(res.json.error).toMatchObject({ code: "version_mismatch", gameV: "1.0" });
    const cancel = await call("DELETE", `/v2/games/${v1.gameId}/invite`, { secret: v1.seatSecret });
    expect(cancel.json.error.code).toBe("version_mismatch");
    const v2 = await start2();
    const socket = await SELF.fetch(`${ORIGIN}/v1/games/${v2.gameId}/live`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${v2.white}` } });
    expect(socket.status).toBe(409);
    expect(((await socket.json()) as any).error.code).toBe("version_mismatch");
    const ok = await SELF.fetch(`${ORIGIN}/v2/games/${v2.gameId}/live`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${v2.white}` } });
    expect(ok.status).toBe(101);
    ok.webSocket!.accept();
    ok.webSocket!.close();
  });

  it("offer the v2-only endpoints under /v2/ alone", async () => {
    for (const path of ["/v1/match", "/v1/log", "/v1/contact-invites/" + "a".repeat(64)]) {
      expect((await call("GET", path)).json.error.code, path).toBe("not_found");
    }
  });
});
