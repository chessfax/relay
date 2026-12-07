// A Relay that has retired major 2 (protocol.md "When a major is retired"): this project runs with
// SERVED_MAJORS "1,3".
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { nextUtcMidnight } from "../../../src/log";
import { newToken, sha256Hex } from "../../../src/secrets";
import { call, create, freshV6, redeem, stub } from "../../helpers";
import { matchmaker, resetMatchmaker, tc } from "../../v2/helpers";
import { append3, create3, post3, read3, redeem3 } from "../helpers";

describe("with major 2 retired", () => {
  it("lists majors 1 and 3", async () => {
    expect((await call("GET", "/health")).json).toMatchObject({ protocol: "3.0", majors: [1, 3] });
  });

  it("refuses every /v2/ request on any Game (v2_after_retirement)", async () => {
    const created = await create3({ gameV: "2.0" });
    const res = await call("GET", `/v2/games/${created.gameId}/events?since=0`, { secret: created.seatSecret });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatchObject({ code: "unsupported_version", majors: [1, 3] });
    expect((await call("POST", "/v2/games", { body: {} })).json.error.code).toBe("unsupported_version");
  });

  it("pins a new Game 3.0, and a rematch of a 2.0 Game stays 2.0 (v3_create_default_after_flip, v3_rematch_of_v2_game_after_flip)", async () => {
    expect(await create3({ side: "black", invite: "token" })).toMatchObject({ v: "3.0" });
    expect(await create3({ gameV: "2.0", side: "black", invite: "token" })).toMatchObject({ v: "2.0" });
  });

  it("goes on with a 2.0 Game through /v3/ with the same Seats and pin", async () => {
    const created = await create3({ gameV: "2.0" });
    const black = newToken();
    expect((await redeem3(created.inviteCode, black)).json).toMatchObject({ v: "2.0" });
    expect((await append3(created.gameId, created.seatSecret, "2.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status).toBe(201);
    expect((await read3(created.gameId, black)).game).toMatchObject({ v: "2.0", latestSeq: 1 });
  });

  it("still serves major 1, and still counts Seat majors while it does", async () => {
    const created = await create("white");
    expect((await redeem(created.inviteCode!)).status).toBe(200);
    const alarm = await runInDurableObject(stub(created.gameId), (_i, state) => state.storage.getAlarm());
    expect(alarm).toBe(nextUtcMidnight(Date.now()));
  });

  describe("Find an opponent", () => {
    beforeEach(resetMatchmaker);

    it("pairs on the default pin, 3.0", async () => {
      await post3("/match", { timeControl: tc(3), seatSecret: newToken() });
      expect((await post3("/match", { timeControl: tc(3), seatSecret: newToken() })).json).toMatchObject({ status: "matched", v: "3.0" });
    });

    it("cancels a Ticket still waiting from major 2: it holds no Game", async () => {
      const old = newToken();
      const now = Date.now();
      await runInDurableObject(matchmaker(), async (_i, state) =>
        state.storage.sql.exec(
          "INSERT INTO tickets (seat_hash, v, major, tc, created_at, expires_at) VALUES (?, '2.0', 2, ?, ?, ?)",
          await sha256Hex(old),
          JSON.stringify(tc(3)),
          now,
          now + 86_400_000,
        ),
      );
      expect((await post3("/match", { timeControl: tc(3), seatSecret: newToken() }, { ip: freshV6() })).json.status).toBe("waiting");
      expect((await call("GET", "/v3/match", { secret: old })).json.error.code).toBe("ticket_not_found");
    });
  });
});
