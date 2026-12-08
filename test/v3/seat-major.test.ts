// The per-Seat last request major (protocol.md "Retiring a major") and the alarm's choice of time.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { alarmAt } from "../../src/game";
import { nextUtcMidnight } from "../../src/log";
import { newToken } from "../../src/secrets";
import { call, create, freshV6, stub } from "../helpers";
import { DAY, HOUR, create2, events2, matchmaker, resetMatchmaker, start2, tc } from "../v2/helpers";

const ledgerOf = (gameId: string) =>
  runInDurableObject(stub(gameId), (_i, state) => {
    const has = state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'seat_ledger'").toArray().length > 0;
    if (!has) return null;
    const rows = state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM seat_ledger").toArray();
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });

describe("the Seat-major record", () => {
  it("notes each Seat's request major as it creates, redeems and reads", async () => {
    const game = await start2();
    expect(await ledgerOf(game.gameId)).toEqual({ white: "2", black: "2" });
    const v1 = await create("white");
    expect(await ledgerOf(v1.gameId)).toEqual({ white: "1" });
  });

  it("notes a Seat before a later check refuses it", async () => {
    const v1 = await create("white");
    const read = await events2(v1.gameId, v1.seatSecret);
    expect(read.json.error).toMatchObject({ code: "version_mismatch", gameV: "1.0" });
    expect(await ledgerOf(v1.gameId)).toEqual({ white: "2" });
  });

  it("is never made by a request that names no Seat", async () => {
    const created = await create2();
    const stranger = await events2(created.gameId, newToken());
    expect(stranger.json.error.code).toBe("bad_seat_secret");
    expect(await ledgerOf(created.gameId)).toEqual({ white: "2" });
  });

  it("gives a matched Game's Seats the major their Tickets were opened on", async () => {
    await resetMatchmaker();
    const [a, b] = [newToken(), newToken()];
    await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: tc(3), seatSecret: a } });
    const matched = await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: tc(3), seatSecret: b } });
    expect(await ledgerOf(matched.json.gameId)).toEqual({ white: "2", black: "2" });
    const majors = await runInDurableObject(matchmaker(), (_i, state) =>
      state.storage.sql.exec<{ major: number }>("SELECT major FROM tickets").toArray().map((t) => t.major),
    );
    expect(majors).toEqual([2, 2]);
  });
});

describe("the alarm's time", () => {
  const now = Date.parse("2026-12-07T15:00:00Z");
  const midnight = Date.parse("2026-12-08T00:00:00Z");
  const waiting = { deleteAt: now + 48 * HOUR, startedAt: null, closed: false, lastMoveAt: null, daysPerMove: 3 };
  const playing = { ...waiting, deleteAt: now + 30 * DAY, timeControl: tc(3) as never, startedAt: now - DAY, timeCheckAt: null, published: true };

  it("is the next UTC midnight", () => expect(nextUtcMidnight(now)).toBe(midnight));

  it("keeps exactly its old choice while the Relay does not count", () => {
    expect(alarmAt(waiting, now, false)).toBe(now + 48 * HOUR);
    expect(alarmAt(playing, now, false)).toBe(now + 2 * DAY);
    expect(alarmAt({ ...playing, published: false, publishAt: now + HOUR }, now, false)).toBe(now + HOUR);
  });

  it("adds the next UTC midnight for every open Game, a waiting invite included, while it counts", () => {
    expect(alarmAt(waiting, now, true)).toBe(midnight);
    expect(alarmAt(playing, now, true)).toBe(midnight);
    expect(alarmAt({ ...playing, timeCheckAt: now + HOUR }, now, true)).toBe(now + HOUR);
    expect(alarmAt({ ...playing, closed: true }, now, true)).toBe(now + 30 * DAY);
  });
});
