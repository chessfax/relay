// The daily wake that counts Seat majors (protocol.md "Retiring a major"): it writes one seat_major point
// per open Game per UTC day and re-arms, and changes nothing a player can see.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextUtcMidnight, utcDay } from "../../src/log";
import { create, patchMeta, stub, tableCount } from "../helpers";
import { post3 } from "./helpers";
import { DAY, HOUR, MINUTE, age, append2, events2, meta, play2, publicLog, publishNow, setBeats, start2, steadyBeats } from "../v2/helpers";

const alarmOf = (gameId: string) => runInDurableObject(stub(gameId), (_i, state) => state.storage.getAlarm());
const countedDay = (gameId: string) =>
  runInDurableObject(stub(gameId), (_i, state) =>
    state.storage.sql.exec<{ value: string }>("SELECT value FROM seat_ledger WHERE key = 'countedDay'").toArray()[0]?.value ?? null,
  );
const seatMajorPoints = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(([p]) => p as AnalyticsEngineDataPoint).filter((p) => p.blobs?.[0] === "seat_major");

beforeEach(() => setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now())));
afterEach(() => vi.restoreAllMocks());

describe("the midnight wake", () => {
  it("writes one point for an open Game, then re-arms; a second wake the same day writes nothing and changes nothing", async () => {
    const game = await start2(3);
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    const before = await meta(game.gameId);
    expect(await alarmOf(game.gameId)).toBe(nextUtcMidnight(Date.now()));

    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    expect(seatMajorPoints(spy)).toEqual([{ blobs: ["seat_major"], doubles: [0, 2, 0], indexes: ["seat_major"] }]);
    expect(await countedDay(game.gameId)).toBe(utcDay(Date.now()));
    expect(await meta(game.gameId)).toEqual(before);
    expect(await alarmOf(game.gameId)).toBe(nextUtcMidnight(Date.now()));

    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    expect(seatMajorPoints(spy)).toHaveLength(1);
    expect(await meta(game.gameId)).toEqual(before);
    expect((await events2(game.gameId, game.white)).json).toMatchObject({ status: "active", ended: null, deadline: before.startedAt + 3 * DAY });
  });

  it("counts a waiting invite and a v1 Game, each Seat on the major it was heard on", async () => {
    const v1 = await create("white");
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    expect(await alarmOf(v1.gameId)).toBe(Math.min(v1.inviteExpiresAt, nextUtcMidnight(Date.now())));
    await runDurableObjectAlarm(stub(v1.gameId));
    expect(seatMajorPoints(spy).map((p) => p.doubles)).toEqual([[1, 0, 0]]);
  });

  it("counts each Seat on the major it last spoke, the positive control included", async () => {
    const game = await start2(3);
    await post3("/sync", { games: [{ gameId: game.gameId, seatSecret: game.black }] });
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await runDurableObjectAlarm(stub(game.gameId));
    expect(seatMajorPoints(spy).map((p) => p.doubles)).toEqual([[0, 1, 1]]);
  });

  it("counts a Seat with no record, from before recording began, on its Game's pin", async () => {
    const game = await start2(3);
    await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.sql.exec("DROP TABLE seat_ledger"));
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await runDurableObjectAlarm(stub(game.gameId));
    expect(seatMajorPoints(spy).map((p) => p.doubles)).toEqual([[0, 2, 0]]);
  });

  it("is late or early harmlessly: a wake on a day already counted writes nothing, one on a new day writes once", async () => {
    const game = await start2(3);
    await runDurableObjectAlarm(stub(game.gameId));
    await runInDurableObject(stub(game.gameId), (_i, state) =>
      state.storage.sql.exec("UPDATE seat_ledger SET value = ? WHERE key = 'countedDay'", utcDay(Date.now() - DAY)),
    );
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await runDurableObjectAlarm(stub(game.gameId));
    await runDurableObjectAlarm(stub(game.gameId));
    expect(seatMajorPoints(spy)).toHaveLength(1);
  });

  it("does not count a closed Game, and gives it no midnight wake", async () => {
    const game = await start2(3);
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" });
    await publicLog().open(Date.now());
    await publishNow(game.gameId);
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await runDurableObjectAlarm(stub(game.gameId));
    expect(seatMajorPoints(spy)).toEqual([]);
    expect(await alarmOf(game.gameId)).toBe((await meta(game.gameId)).deleteAt);
  });

  it("does not delete a Game due after midnight, and deletes it at its time", async () => {
    const created = await create("white");
    const deleteAt = nextUtcMidnight(Date.now()) + 5 * DAY;
    await patchMeta(created.gameId, (m) => {
      m.deleteAt = deleteAt;
      m.invite.expiresAt = deleteAt;
    });
    await runDurableObjectAlarm(stub(created.gameId));
    expect(await tableCount(created.gameId)).toBe(2);
    expect(await alarmOf(created.gameId)).toBe(nextUtcMidnight(Date.now()));

    const soon = Date.now() + 1_000;
    await patchMeta(created.gameId, (m) => (m.deleteAt = soon));
    await runDurableObjectAlarm(stub(created.gameId));
    expect(await tableCount(created.gameId)).toBe(2);
    expect(await alarmOf(created.gameId)).toBe(soon);

    await patchMeta(created.gameId, (m) => {
      m.deleteAt = Date.now() - 1;
      m.invite.expiresAt = Date.now() - 1;
    });
    await runDurableObjectAlarm(stub(created.gameId));
    expect(await tableCount(created.gameId)).toBe(0);
  });

  it("leaves a Deadline after midnight alone, and the Deadline wake closes the Game at the Deadline, not before", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    const midnight = nextUtcMidnight(Date.now());
    const deadline = midnight + HOUR;
    await patchMeta(game.gameId, (m) => (m.lastMoveAt = deadline - DAY));
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await alarmOf(game.gameId)).toBe(midnight);
    expect(await meta(game.gameId)).toMatchObject({ closed: false, ended: null });

    await age(game.gameId, HOUR + 2 * MINUTE);
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await alarmOf(game.gameId)).toBe(midnight - 2 * MINUTE);
    expect((await meta(game.gameId)).closed).toBe(false);

    await age(game.gameId, midnight - 2 * MINUTE - Date.now() + MINUTE);
    const due = (await meta(game.gameId)).lastMoveAt + DAY;
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await meta(game.gameId)).toMatchObject({ closed: true, ended: { reason: "time", side: "black" }, timeUpDeadline: due });
  });
});
