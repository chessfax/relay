// v2 section 2: losing on time with no claim. time_up at the Deadline, the close on read and by
// alarm, and Outage Grace from the Heartbeat (gaps, the fixed point, the stale-Heartbeat fail-safe).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { GAP_MS, GRACE_TAIL_MS, extensionOf } from "../../src/heartbeat";
import { nextUtcMidnight } from "../../src/log";
import { sha256Hex } from "../../src/secrets";
import { call, stub } from "../helpers";
import { DAY, HOUR, MINUTE, age, append2, events2, heartbeat, meta, play2, publicLog, publishNow, setBeats, start2, steadyBeats } from "./helpers";

/** Beats every 5 minutes over the last 10 days up to now: no gap, not stale. */
const healthy = () => setBeats(steadyBeats(Date.now() - 10 * DAY, Date.now()));

beforeEach(async () => {
  await healthy();
  await publicLog().open(Date.now());
});

describe("extensionOf", () => {
  const t0 = 1_000 * DAY;
  const base = t0 + 3 * DAY;

  it("is 0 with no gap, and ignores holes of 15 minutes or less", () => {
    expect(extensionOf(steadyBeats(t0 - HOUR, base + DAY), t0, base)).toBe(0);
    expect(extensionOf([t0, t0 + GAP_MS, t0 + 2 * GAP_MS], t0, base)).toBe(0);
    expect(extensionOf([t0, t0 + GAP_MS + 1], t0, base)).toBe(GAP_MS + 1);
  });

  it("counts a gap spanning the turn's start, and one ending near the Deadline", () => {
    expect(extensionOf([t0 - HOUR, t0 + HOUR], t0, base)).toBe(2 * HOUR);
    expect(extensionOf([base - 2 * HOUR, base - MINUTE], t0, base)).toBe(2 * HOUR - MINUTE);
  });

  it("ignores gaps before the turn or from 6 h after the Deadline", () => {
    expect(extensionOf([t0 - 3 * HOUR, t0 - HOUR], t0, base)).toBe(0);
    expect(extensionOf([base + GRACE_TAIL_MS, base + GRACE_TAIL_MS + HOUR], t0, base)).toBe(0);
    expect(extensionOf([base + GRACE_TAIL_MS - 1, base + GRACE_TAIL_MS + HOUR], t0, base)).toBe(HOUR + 1);
  });

  it("reaches a fixed point: a first gap brings a second one into range", () => {
    // The first gap (2 h, inside the turn) moves the window's end from base + 6 h to base + 8 h, which
    // brings in the second gap (1 h, starting at base + 7 h).
    const gap1 = [...steadyBeats(t0 - HOUR, t0 + DAY), ...steadyBeats(t0 + DAY + 2 * HOUR, base + 7 * HOUR)];
    const gap2 = steadyBeats(base + 8 * HOUR, base + DAY);
    expect(extensionOf([...gap1, ...gap2], t0, base)).toBe(3 * HOUR);
    // Without the first gap, the second is out of range.
    expect(extensionOf([...steadyBeats(t0 - HOUR, base + 7 * HOUR), ...gap2], t0, base)).toBe(0);
  });
});

describe("time_up", () => {
  it("answers an append at or after the Deadline with deadline and side, and closes the Game", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY + MINUTE);
    const lastMove = (await meta(game.gameId)).lastMoveAt;
    const res = await append2(game.gameId, game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: "time_up", deadline: lastMove + DAY, side: "black" });
    const read = await events2(game.gameId, game.white);
    expect(read.json).toMatchObject({ status: "closed", deadline: null, latestSeq: 1, ended: { reason: "time", side: "black" } });
    // Every later append of a timed kind gets the same answer, whoever sends it.
    for (const [secret, body] of [
      [game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" }],
      [game.white, { seq: 2, ply: 1, kind: "resign" }],
      [game.black, { seq: 2, ply: 1, kind: "drawOffer" }],
    ] as const) {
      const again = await append2(game.gameId, secret, body);
      expect(again.json.error).toEqual(res.json.error);
    }
  });

  it("is decided at the Deadline itself, not a millisecond later", async () => {
    const game = await start2(3);
    await play2(game, ["e2e4"]);
    await age(game.gameId, 3 * DAY);
    const deadline = (await meta(game.gameId)).lastMoveAt + 3 * DAY;
    await setBeats(steadyBeats(deadline - 4 * DAY, deadline));
    const game$: DurableObjectStub = stub(game.gameId);
    const settle = (now: number): Promise<number | null> =>
      runInDurableObject(game$, (instance) => (instance as unknown as { settleTime(now: number): Promise<number | null> }).settleTime(now));
    expect(await settle(deadline - 1)).toBe(deadline);
    expect((await meta(game.gameId)).closed).toBe(false);
    expect(await settle(deadline)).toBeNull();
    expect((await meta(game.gameId)).ended).toEqual({ reason: "time", side: "black", result: "1-0" });
    expect((await meta(game.gameId)).timeUpDeadline).toBe(deadline);
  });

  it("answers an identical re-append of a Move stored in time with 200, even after the Deadline (PV16)", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4", "e7e5"]);
    await age(game.gameId, 2 * DAY);
    const retry = await append2(game.gameId, game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" });
    expect(retry.status).toBe(200);
    expect(retry.json.entry.uci).toBe("e7e5");
    expect((await events2(game.gameId, game.black)).json.ended).toEqual({ reason: "time", side: "white", result: "0-1" });
  });

  it("spares the rematch kinds and contactOffer", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, 2 * DAY);
    const contact = await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "contactOffer", contact: "c".repeat(43) });
    expect(contact.status).toBe(201);
    expect((await events2(game.gameId, game.white)).json.ended).toEqual({ reason: "time", side: "black", result: "1-0" });
    const offer = await append2(game.gameId, game.white, { seq: 3, ply: 1, kind: "rematchOffer", rematch: { gameId: "f".repeat(64), joinToken: "t".repeat(43) } });
    expect(offer.status).toBe(201);
  });

  it("runs White's first Move from startedAt, and a Game lost before any Move stays out of the Public Log", async () => {
    const game = await start2(1);
    await age(game.gameId, DAY);
    const res = await append2(game.gameId, game.white, { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    expect(res.json.error).toMatchObject({ code: "time_up", side: "white" });
    const h = await sha256Hex(game.gameId);
    const logged = await runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec("SELECT 1 FROM entries WHERE game = ?", h).toArray().length);
    expect(logged).toBe(0);
  });

  it("is not answered before the Deadline, and a draw offer or contactOffer doesn't move it", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY - HOUR);
    expect((await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "drawOffer" })).status).toBe(201);
    expect((await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "contactOffer", contact: "c".repeat(43) })).status).toBe(201);
    const read = await events2(game.gameId, game.black);
    expect(read.json.deadline).toBe(read.json.entries[0].serverTime + DAY);
    expect((await append2(game.gameId, game.black, { seq: 4, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
  });
});

describe("the close on read", () => {
  it("happens on GET events and on /sync once the Deadline has passed", async () => {
    for (const read of [
      (g: { gameId: string; white: string }) => events2(g.gameId, g.white).then((r) => r.json),
      (g: { gameId: string; white: string }) =>
        call("POST", "/v2/sync", { body: { v: "2.0", games: [{ gameId: g.gameId, seatSecret: g.white }] } }).then((r) => r.json.results[0].game),
    ]) {
      const game = await start2(3);
      await play2(game, ["e2e4", "e7e5"]);
      await age(game.gameId, 3 * DAY + 1);
      expect(await read(game)).toMatchObject({ status: "closed", deadline: null, ended: { reason: "time", side: "white" } });
    }
  });

  it("shows the unextended Deadline until it passes, then the extended one (PV18)", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY - HOUR);
    const turnStart = (await meta(game.gameId)).lastMoveAt;
    // A 3-hour gap during the turn: not applied while now is before the unextended Deadline.
    await setBeats([...steadyBeats(turnStart - DAY, turnStart + 2 * HOUR), ...steadyBeats(turnStart + 5 * HOUR, Date.now())]);
    expect((await events2(game.gameId, game.black)).json.deadline).toBe(turnStart + DAY);
    await age(game.gameId, 2 * HOUR);
    await setBeats([...steadyBeats(turnStart - 2 * HOUR - DAY, turnStart), ...steadyBeats(turnStart + 3 * HOUR, Date.now())]);
    const moved = (await meta(game.gameId)).lastMoveAt;
    const read = await events2(game.gameId, game.black);
    expect(read.json.status).toBe("active");
    expect(read.json.deadline).toBe(moved + DAY + 3 * HOUR);
  });
});

describe("Outage Grace", () => {
  it("extends the Deadline across a gap that ends near it, so a Move after it is accepted", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY + HOUR);
    const d0 = (await meta(game.gameId)).lastMoveAt + DAY;
    // The Relay was down for 4 hours, the outage ending 30 minutes before the Deadline.
    await setBeats([...steadyBeats(d0 - 2 * DAY, d0 - 270 * MINUTE), ...steadyBeats(d0 - 30 * MINUTE, Date.now())]);
    const read = await events2(game.gameId, game.black);
    expect(read.json.status).toBe("active");
    expect(read.json.deadline).toBe(d0 + 4 * HOUR);
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
  });

  it("applies the fixed point: a gap after the Deadline counts once an earlier gap has moved it", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, DAY + 8 * HOUR + 30 * MINUTE);
    const turnStart = (await meta(game.gameId)).lastMoveAt;
    const d0 = turnStart + DAY;
    // Gap 1: 8 h inside the turn. Gap 2: 1 h from d0 + 7 h, beyond d0 + 6 h but within d0 + 8 h + 6 h.
    // Now is d0 + 8.5 h: past the Deadline without Outage Grace, before d0 + 9 h with it.
    await setBeats([
      ...steadyBeats(turnStart - DAY, turnStart + HOUR),
      ...steadyBeats(turnStart + 9 * HOUR, d0 + 7 * HOUR),
      ...steadyBeats(d0 + 8 * HOUR, Date.now()),
    ]);
    const read = await events2(game.gameId, game.black);
    expect(read.json.status).toBe("active");
    expect(read.json.deadline).toBe(d0 + 9 * HOUR);
  });

  it("never closes a Game on a stale Heartbeat, and re-arms the alarm 15 minutes later", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    await age(game.gameId, 2 * DAY);
    // The latest beat is 20 minutes old: the scheduler itself may be down.
    await setBeats(steadyBeats(Date.now() - 3 * DAY, Date.now() - 20 * MINUTE));
    const before = Date.now();
    const read = await events2(game.gameId, game.black);
    expect(read.json.status).toBe("active");
    const alarm = await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + 15 * MINUTE);
    expect(alarm).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
  });

  it("treats an empty Heartbeat as stale", async () => {
    const game = await start2(1);
    await age(game.gameId, 2 * DAY);
    await setBeats([]);
    expect((await events2(game.gameId, game.white)).json.status).toBe("active");
  });
});

describe("the alarm", () => {
  it("is set at the unextended Deadline once the Game starts, and after each Move", async () => {
    const game = await start2(3);
    const alarmOf = () => runInDurableObject(stub(game.gameId), (_i, state) => state.storage.getAlarm());
    expect(await alarmOf()).toBe(Math.min((await meta(game.gameId)).startedAt + 3 * DAY, nextUtcMidnight(Date.now())));
    await play2(game, ["e2e4"]);
    expect(await alarmOf()).toBe(Math.min((await meta(game.gameId)).lastMoveAt + 3 * DAY, nextUtcMidnight(Date.now())));
  });

  it("closes an abandoned Game by time with no request, and the judged Game enters the Public Log at once (PV86)", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4", "e7e5", "g1f3"]);
    await age(game.gameId, DAY + MINUTE);
    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    const closed = await meta(game.gameId);
    // The same alarm that closes it sends it, with the time rule's Result: no wait for a timeResult.
    expect(closed).toMatchObject({ closed: true, ended: { reason: "time", side: "black", result: "1-0" }, published: true, publishAt: null });
    // Retention runs from the close by time (PV27).
    expect(closed.deleteAt).toBeGreaterThanOrEqual(closed.endedAt + 30 * DAY);
    const h = await sha256Hex(game.gameId);
    const json = await runInDurableObject(publicLog(), (_i, state) =>
      state.storage.sql.exec<{ json: string }>("SELECT json FROM entries WHERE game = ?", h).one().json,
    );
    expect(JSON.parse(json)).toEqual({
      game: h,
      timeControl: { kind: "correspondence", days: 1 },
      moves: ["e2e4", "e7e5", "g1f3"],
      days: [1, 1, 1],
      endDay: 2,
      ending: "time",
      result: "1-0",
    });
  });

  it("retries a publish the Public Log missed, and the log keeps one entry per Game (PV24)", async () => {
    const game = await start2(1);
    await play2(game, ["e2e4"]);
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" })).status).toBe(201);
    await publishNow(game.gameId);
    const h = await sha256Hex(game.gameId);
    const count = () => runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec("SELECT 1 FROM entries WHERE game = ?", h).toArray().length);
    expect(await count()).toBe(1);
    // As if the acknowledgement had been lost: the alarm sends again, and the log ignores the repeat.
    await runInDurableObject(stub(game.gameId), (_i, state) => {
      const row = state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one();
      const m = JSON.parse(row.json);
      m.published = false;
      state.storage.sql.exec("UPDATE meta SET json = ? WHERE id = 1", JSON.stringify(m));
    });
    await runInDurableObject(stub(game.gameId), (_i, state) => state.storage.setAlarm(Date.now() + DAY));
    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    expect((await meta(game.gameId)).published).toBe(true);
    expect(await count()).toBe(1);
  });
});

describe("the Heartbeat", () => {
  it("keeps 60 days of beats", async () => {
    const now = Date.now();
    await setBeats([now - 61 * DAY, now - 59 * DAY]);
    await heartbeat().beat(now);
    const beats = await runInDurableObject(heartbeat(), (_i, state) => state.storage.sql.exec<{ at: number }>("SELECT at FROM beats ORDER BY at").toArray().map((r) => r.at));
    expect(beats).toEqual([now - 59 * DAY, now]);
  });
});
