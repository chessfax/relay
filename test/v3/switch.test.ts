// Switching Time Control through v3 (protocol.md "Switching Time Control (v2.1)", carried into v3.0):
// POST /v3/match/switch, and waitingTimeControls on /v3/match's waiting answers.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newToken, sha256Hex } from "../../src/secrets";
import { ORIGIN, call, freshV6 } from "../helpers";
import { events2, matchmaker, resetMatchmaker, tc } from "../v2/helpers";
import { post3 } from "./helpers";

const open3 = (secret: string, days: number) => post3("/match", { timeControl: tc(days), seatSecret: secret });
const open2 = (secret: string, days: number) =>
  call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: tc(days), seatSecret: secret } });
const read3 = (secret: string) => call("GET", "/v3/match", { ip: freshV6(), secret });
const read2 = (secret: string) => call("GET", "/v2/match", { ip: freshV6(), secret });
const switch3 = (secret: string | undefined, timeControl: unknown) => post3("/match/switch", { timeControl }, { secret });

const MATCHED_KEYS = ["status", "v", "gameId", "side", "timeControl", "startedAt", "serverTime"];

beforeEach(resetMatchmaker);

describe("waitingTimeControls on /v3/match", () => {
  it("lists the older Tickets' Time Controls on POST and GET, and leaves the key out when there are none", async () => {
    const first = newToken();
    expect((await open3(first, 7)).json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number) });
    const arriving = newToken();
    const opened = await open3(arriving, 3);
    expect(opened.json).toEqual({ status: "waiting", ticketExpiresAt: expect.any(Number), waitingTimeControls: [tc(7)] });
    expect((await read3(arriving)).json.waitingTimeControls).toEqual([tc(7)]);
    expect((await read3(first)).json.waitingTimeControls).toBeUndefined();
  });

  it("counts a Ticket opened through /v2/ as older, since Tickets of both majors pair", async () => {
    await open2(newToken(), 1);
    const arriving = newToken();
    expect((await open3(arriving, 3)).json.waitingTimeControls).toEqual([tc(1)]);
  });
});

describe("a Ticket matched before the Relay served v3", () => {
  it("answers its Game's pin, not the v it was opened with", async () => {
    // An older build pinned a pairing to the older Ticket's v and left the newer Ticket's own v.
    const [older, newer] = [newToken(), newToken()];
    const now = Date.now();
    const gameId = env.GAME.newUniqueId().toString();
    await runInDurableObject(matchmaker(), async (_i, state) => {
      for (const [secret, v, side, at] of [[older, "2.0", "white", now - 2_000], [newer, "2.1", "black", now - 1_000]] as const) {
        state.storage.sql.exec(
          "INSERT INTO tickets (seat_hash, v, tc, created_at, expires_at, game_id, side, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          await sha256Hex(secret), v, JSON.stringify(tc(3)), at, at + 7 * 86_400_000, gameId, side, now - 1_000,
        );
      }
    });
    expect((await read3(newer)).json).toMatchObject({ status: "matched", v: "2.0", gameId });
    expect((await read2(older)).json).toMatchObject({ status: "matched", v: "2.0", gameId });
    expect((await events2(gameId, newer)).json.v).toBe("2.0");
  });
});

describe("POST /v3/match/switch", () => {
  it("pairs with a 0.7.x phone waiting through /v2/, which reads its own Time Control and the default pin", async () => {
    const waiting = newToken();
    await open2(waiting, 7);
    const arriving = newToken();
    await open3(arriving, 3);
    // The older /v2/ Ticket hears of nothing newer: its waiting answer is byte for byte the 2.0 one.
    const before = await SELF.fetch(`${ORIGIN}/v2/match`, { headers: { Authorization: `Bearer ${waiting}`, "CF-Connecting-IP": freshV6() } });
    expect(await before.text()).toMatch(/^\{"status":"waiting","ticketExpiresAt":\d+\}$/);

    const switched = await switch3(arriving, tc(7));
    expect(switched.status).toBe(200);
    expect(Object.keys(switched.json)).toEqual(MATCHED_KEYS);
    expect(switched.json).toMatchObject({ status: "matched", v: "2.0", timeControl: tc(7) });

    const theirs = await read2(waiting);
    expect(Object.keys(theirs.json)).toEqual(MATCHED_KEYS);
    expect(theirs.json).toMatchObject({ status: "matched", gameId: switched.json.gameId, timeControl: tc(7) });
    expect([theirs.json.side, switched.json.side].sort()).toEqual(["black", "white"]);
    expect((await events2(switched.json.gameId, waiting)).json).toMatchObject({ v: "2.0", status: "active", timeControl: tc(7) });
  });

  it("lets a 2.1 phone switch through /v2/ to an older Ticket opened through /v3/", async () => {
    const older = newToken();
    await open3(older, 7);
    const phone = newToken();
    expect((await open2(phone, 3)).json.waitingTimeControls).toEqual([tc(7)]);
    const switched = await call("POST", "/v2/match/switch", { ip: freshV6(), secret: phone, body: { v: "2.1", timeControl: tc(7) } });
    expect(switched.status).toBe(200);
    expect(Object.keys(switched.json)).toEqual(MATCHED_KEYS);
    expect(switched.json).toMatchObject({ v: "2.0", timeControl: tc(7) });
    expect((await read3(older)).json).toMatchObject({ status: "matched", gameId: switched.json.gameId, v: "2.0" });
    expect((await events2(switched.json.gameId, phone)).json).toMatchObject({ v: "2.0", status: "active" });
  });

  it("pairs an older Ticket once when a /v3/ switch and a /v2/ open race for it", async () => {
    for (let round = 0; round < 5; round++) {
      await resetMatchmaker();
      const older = newToken();
      await open2(older, 7);
      const switching = newToken();
      await open3(switching, 3);
      const opening = newToken();
      const [switched, opened] = await Promise.all([switch3(switching, tc(7)), open2(opening, 7)]);
      const game = (await read2(older)).json.gameId;
      if (switched.status === 200) {
        expect(switched.json.gameId).toBe(game);
        expect(opened.json.status).toBe("waiting");
      } else {
        expect(switched.json.error.code).toBe("no_ticket_waiting");
        expect(opened.json).toMatchObject({ status: "matched", gameId: game });
        expect((await read3(switching)).json.status).toBe("waiting");
      }
    }
  });

  it("records that the Ticket was heard on major 3", async () => {
    await open3(newToken(), 7);
    const arriving = newToken();
    await open2(arriving, 3);
    await switch3(arriving, tc(7));
    const hash = await sha256Hex(arriving);
    const major = await runInDurableObject(matchmaker(), (_i, state) =>
      state.storage.sql.exec<{ major: number }>("SELECT major FROM tickets WHERE seat_hash = ?", hash).one().major,
    );
    expect(major).toBe(3);
  });

  it("answers no_ticket_waiting when nothing older waits there, and the Ticket keeps waiting", async () => {
    const arriving = newToken();
    await open3(arriving, 3);
    const refused = await switch3(arriving, tc(7));
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("no_ticket_waiting");
    expect((await read3(arriving)).json.status).toBe("waiting");
    // A later Ticket at 7 days is not older, so the switch is still refused.
    await open3(newToken(), 7);
    expect((await switch3(arriving, tc(7))).json.error.code).toBe("no_ticket_waiting");
  });

  it("answers ticket_matched with the Game and its pin, and ticket_not_found for an unknown Ticket", async () => {
    const a = newToken();
    await open3(a, 3);
    await open3(newToken(), 3);
    const late = await switch3(a, tc(7));
    expect(late.status).toBe(409);
    expect(late.json.error).toMatchObject({ code: "ticket_matched", status: "matched", v: "2.0", timeControl: tc(3) });
    const unknown = await switch3(newToken(), tc(7));
    expect([unknown.status, unknown.json.error.code]).toEqual([404, "ticket_not_found"]);
  });

  it("reads the body before the bearer (Order of checks (v3))", async () => {
    const malformed = await switch3(undefined, { kind: "correspondence", days: 2 });
    expect(malformed.status).toBe(400);
    expect((await post3("/match/switch", {})).json.error.code).toBe("bad_request");
    const noBearer = await switch3(undefined, tc(7));
    expect([noBearer.status, noBearer.json.error.code]).toEqual([401, "bad_seat_secret"]);
    const wrongMajor = await call("POST", "/v3/match/switch", { ip: freshV6(), secret: newToken(), body: { v: "2.1", timeControl: tc(7) } });
    expect(wrongMajor.json.error.code).toBe("bad_request");
  });

  it("is counted as match_switch on major v3, with match_paired and match_switched", async () => {
    await open3(newToken(), 7);
    const a = newToken();
    await open3(a, 3);
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await switch3(a, tc(7));
    const points = spy.mock.calls.map(([p]) => p!);
    const events = points.filter((p) => p.indexes![0] === p.blobs![0]).map((p) => p.blobs![0]);
    expect(events).toEqual(expect.arrayContaining(["match_paired", "match_switched"]));
    expect(points.filter((p) => p.blobs!.length === 5 && p.indexes![0] === p.blobs![1]).map((p) => [p.blobs![0], p.blobs![1]])).toEqual([["v3", "match_switch"]]);
    spy.mockRestore();
  });

  it("takes POST only, and no query string", async () => {
    expect((await call("GET", "/v3/match/switch", { ip: freshV6(), secret: newToken() })).status).toBe(405);
    const query = await call("POST", "/v3/match/switch?", { ip: freshV6(), secret: newToken(), body: { v: "3.0", timeControl: tc(7) } });
    expect([query.status, query.json.error.code]).toEqual([400, "bad_request"]);
  });
});
