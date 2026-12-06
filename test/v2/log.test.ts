// v2 section 4: the Public Log. Canonical entries and their hashes against the spec's test vector
// (checked with `shasum -a 256`), sealing every day in order with empty days, Merkle roots and the
// chain, the three GET endpoints, and which Games enter it. The Merkle algorithm itself is checked
// against RFC 6962's vectors in merkle.test.ts.
import { createScheduledController, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import vectorFile from "../../../protocol/vectors/log-entry.json?raw";
import worker from "../../src/index";
import { EMPTY_ROOT, merkleRoot, rootFromProof } from "../../public/merkle.js";
import { GENESIS, PublicLog, canonicalDay, canonicalEntry, dayNumbers, type LogEntry } from "../../src/log";
import { sha256Hex } from "../../src/secrets";
import { append, call, play, start, stub } from "../helpers";
import { append2, events2, meta, play2, publicLog, publishNow, resetLog, start2, utc } from "./helpers";

// The spec's test vector, from protocol/vectors/log-entry.json (PV42): gameId "a" x 64, three Moves on
// days 1, 1 and 2, Black resigns on day 3; then the day that holds it and an empty day after it.
const SPEC = JSON.parse(vectorFile) as {
  gameId: string;
  entry: LogEntry;
  canonical: string;
  h: string;
  days: { day: string; prev: string; entries: string[]; count: number; root: string; canonical: string; fingerprint: string }[];
};
const VECTOR_GAME = SPEC.entry.game;
const VECTOR: LogEntry = SPEC.entry;
const VECTOR_JSON = SPEC.canonical;
const VECTOR_H = SPEC.h;
const DAY_1_FINGERPRINT = SPEC.days[0]!.fingerprint;
/** sha256 of {"day":"2026-12-06","prev":"b355…1307","count":0,"root":"e3b0…b855"}. */
const DAY_2_FINGERPRINT = SPEC.days[1]!.fingerprint;

const setFirst = (day: string) =>
  runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec("INSERT OR REPLACE INTO log_meta (key, value) VALUES ('first', ?)", day));

const cron = (cronText: string, scheduledTime: number) =>
  worker.scheduled(createScheduledController({ cron: cronText, scheduledTime }), env);

const loggedJson = async (gameId: string): Promise<string | null> => {
  const game = await sha256Hex(gameId);
  return runInDurableObject(publicLog(), (_i, state) =>
    state.storage.sql.exec<{ json: string }>("SELECT json FROM entries WHERE game = ?", game).toArray()[0]?.json ?? null,
  );
};

beforeEach(resetLog);
afterEach(() => vi.restoreAllMocks());

describe("canonical JSON", () => {
  it("matches the spec's test vector, byte for byte and hash for hash", async () => {
    expect(SPEC.gameId).toBe("a".repeat(64));
    expect(VECTOR_H).toBe("f7b3d7728729b22f8d8fa2ec956a5a47292e9bfd868a2c6dc449b8073841df14");
    expect(await sha256Hex(SPEC.gameId)).toBe(VECTOR_GAME);
    expect(canonicalEntry(VECTOR)).toBe(VECTOR_JSON);
    expect(await sha256Hex(canonicalEntry(VECTOR))).toBe(VECTOR_H);
    expect(SPEC.days[0]!.prev).toBe(GENESIS);
    for (const { day, prev, entries, count, root, canonical, fingerprint } of SPEC.days) {
      expect(count, day).toBe(entries.length);
      expect(await merkleRoot(entries), day).toBe(root);
      const record = canonicalDay({ day, prev, count, root });
      expect(record, day).toBe(canonical);
      expect(await sha256Hex(record), day).toBe(fingerprint);
    }
    expect(SPEC.days[1]!.prev).toBe(DAY_1_FINGERPRINT);
    // One entry: the root is its leaf hash, SHA-256(0x00 || h). No entries: SHA-256 of no bytes.
    expect(SPEC.days[0]!.root).toBe("a7e264f802a5ce5a54ea880590e79c8e9ae76ef015b8fa8d0a84f4ac58216577");
    expect(SPEC.days[1]!.root).toBe(EMPTY_ROOT);
    expect(DAY_1_FINGERPRINT).toBe("b355e4796ad451b7ab4219202db9f033da6069ce4d2d3d2b6e8a7eff4a801307");
  });

  it("writes a day record's keys in the canonical order", () => {
    const shuffled = { root: EMPTY_ROOT, count: 0, prev: DAY_1_FINGERPRINT, day: "2026-12-06" };
    expect(canonicalDay(shuffled)).toBe(SPEC.days[1]!.canonical);
  });

  it("writes keys in the canonical order whatever order the fields arrive in", () => {
    const shuffled = { result: "1-0", ending: "resignation", endDay: 3, days: [1, 1, 2], moves: VECTOR.moves, timeControl: { days: 3, kind: "correspondence" }, game: VECTOR_GAME } as unknown as LogEntry;
    expect(canonicalEntry(shuffled)).toBe(VECTOR_JSON);
  });

  it("counts day numbers by UTC calendar day from the first Move", () => {
    const moves = [utc("2026-12-05T23:59:00Z"), utc("2026-12-06T00:01:00Z"), utc("2026-12-06T23:00:00Z"), utc("2026-12-09T08:00:00Z")];
    expect(dayNumbers(moves, utc("2026-12-10T00:00:00Z"))).toEqual({ days: [1, 2, 2, 5], endDay: 6 });
  });
});

describe("sealing", () => {
  it("seals every day up to yesterday in order, empty days included, each naming the day before", async () => {
    await setFirst("2026-12-05");
    await publicLog().add(VECTOR, utc("2026-12-05T18:00:00Z"));
    // Nothing is served before the day is sealed.
    expect((await call("GET", "/v2/log/2026-12-05")).status).toBe(404);
    expect(await publicLog().seal(utc("2026-12-07T00:05:00Z"))).toEqual(["2026-12-05", "2026-12-06"]);
    const index = await call("GET", "/v2/log");
    expect(index.status).toBe(200);
    expect(index.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(index.json).toEqual({
      first: "2026-12-05",
      latest: "2026-12-06",
      days: [
        { day: "2026-12-05", prev: GENESIS, count: 1, root: SPEC.days[0]!.root, fingerprint: DAY_1_FINGERPRINT },
        { day: "2026-12-06", prev: DAY_1_FINGERPRINT, count: 0, root: EMPTY_ROOT, fingerprint: DAY_2_FINGERPRINT },
      ],
    });
    const day1 = await call("GET", "/v2/log/2026-12-05");
    expect(day1.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(day1.json).toEqual({ day: "2026-12-05", prev: GENESIS, count: 1, root: SPEC.days[0]!.root, fingerprint: DAY_1_FINGERPRINT, entries: [{ h: VECTOR_H, ...VECTOR }] });
    expect(Object.keys(day1.json)).toEqual(["day", "prev", "count", "root", "fingerprint", "entries"]);
    expect(Object.keys(day1.json.entries[0])).toEqual(["h", "game", "timeControl", "moves", "days", "endDay", "ending", "result"]);
    expect((await call("GET", "/v2/log/2026-12-06")).json).toEqual({ day: "2026-12-06", prev: DAY_1_FINGERPRINT, count: 0, root: EMPTY_ROOT, fingerprint: DAY_2_FINGERPRINT, entries: [] });

    // A later non-empty day: two entries, sorted by hash, chained to the empty day.
    const second = { ...VECTOR, game: "b".repeat(64) };
    const third = { ...VECTOR, game: "c".repeat(64), ending: "agreement" as const, result: "1/2-1/2" as const };
    await publicLog().add(second, utc("2026-12-07T09:00:00Z"));
    await publicLog().add(third, utc("2026-12-07T10:00:00Z"));
    // Sealing twice the same night changes nothing.
    expect(await publicLog().seal(utc("2026-12-07T00:06:00Z"))).toEqual([]);
    expect(await publicLog().seal(utc("2026-12-08T00:05:00Z"))).toEqual(["2026-12-07"]);
    const hashes = (await Promise.all([second, third].map((e) => sha256Hex(canonicalEntry(e))))).sort();
    const root = await merkleRoot(hashes);
    const record = canonicalDay({ day: "2026-12-07", prev: DAY_2_FINGERPRINT, count: 2, root });
    const day3 = await call("GET", "/v2/log/2026-12-07");
    expect(day3.json.prev).toBe(DAY_2_FINGERPRINT);
    expect(day3.json.root).toBe(root);
    expect(day3.json.count).toBe(2);
    expect(day3.json.fingerprint).toBe(await sha256Hex(record));
    expect(day3.json.entries.map((e: any) => e.h)).toEqual(hashes);
    expect((await call("GET", "/v2/log")).json.latest).toBe("2026-12-07");
  });

  it("starts from the first heartbeat's day (PV31), with a genesis prev", async () => {
    // A heartbeat names its day by the clock, not by the trigger's time, so the days here are today's.
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(utc(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expect(await publicLog().seal(utc(`${today}T23:00:00Z`))).toEqual([]);
    await cron("*/5 * * * *", utc(`${today}T10:00:00Z`));
    // Later heartbeats leave the first day as it is.
    await publicLog().open(utc(`${today}T22:00:00Z`) + 86_400_000);
    expect(await publicLog().seal(utc(`${today}T23:00:00Z`))).toEqual([]);
    expect(await publicLog().seal(utc(`${tomorrow}T00:05:00Z`))).toEqual([today]);
    expect((await call("GET", `/v2/log/${today}`)).json).toMatchObject({ prev: GENESIS, entries: [] });
  });

  it("files an entry whose day is already sealed under the earliest unsealed day (PV17)", async () => {
    await setFirst("2026-12-05");
    await publicLog().seal(utc("2026-12-06T00:05:00Z"));
    await publicLog().add(VECTOR, utc("2026-12-05T23:59:00Z"));
    await publicLog().seal(utc("2026-12-07T00:05:00Z"));
    expect((await call("GET", "/v2/log/2026-12-05")).json.entries).toEqual([]);
    expect((await call("GET", "/v2/log/2026-12-06")).json.entries).toEqual([{ h: VECTOR_H, ...VECTOR }]);
  });

  it("keeps one entry per Game", async () => {
    await setFirst("2026-12-05");
    await publicLog().add(VECTOR, utc("2026-12-05T10:00:00Z"));
    await publicLog().add(VECTOR, utc("2026-12-05T11:00:00Z"));
    await publicLog().seal(utc("2026-12-06T00:05:00Z"));
    expect((await call("GET", "/v2/log")).json.days[0].count).toBe(1);
  });

  it("runs from the 00:05 UTC cron, and the 5-minute cron only beats", async () => {
    await setFirst("2026-12-05");
    await cron("*/5 * * * *", utc("2026-12-09T00:05:00Z"));
    expect((await call("GET", "/v2/log")).json.days).toEqual([]);
    await cron("5 0 * * *", utc("2026-12-09T00:05:00Z"));
    expect((await call("GET", "/v2/log")).json.days.map((d: any) => d.day)).toEqual(["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"]);
  });
});

describe("the log endpoints", () => {
  it("answer 404 not_found with no Cache-Control for anything but a sealed day", async () => {
    await setFirst("2026-12-05");
    await publicLog().seal(utc("2026-12-06T00:05:00Z"));
    for (const day of ["2026-12-06", "2026-12-04", "2030-01-01", "yesterday", "2026-12-5", "2026-12-05x"]) {
      const res = await call("GET", `/v2/log/${day}`);
      expect(res.status, day).toBe(404);
      expect(res.json.error.code).toBe("not_found");
      expect(res.headers.get("Cache-Control")).toBeNull();
    }
    expect((await call("GET", "/v2/log/2026-12-05")).status).toBe(200);
  });

  it("are GET only", async () => {
    expect((await call("POST", "/v2/log", { body: {} })).json.error.code).toBe("method_not_allowed");
    expect((await call("DELETE", "/v2/log/2026-12-05")).json.error.code).toBe("method_not_allowed");
    expect((await call("POST", `/v2/log/2026-12-05/${VECTOR_H}`, { body: {} })).json.error.code).toBe("method_not_allowed");
  });

  it("serve an empty log before the first seal, and first null before the first heartbeat", async () => {
    expect((await call("GET", "/v2/log")).json).toEqual({ first: null, latest: null, days: [] });
    await publicLog().open(utc("2026-12-04T10:00:00Z"));
    expect((await call("GET", "/v2/log")).json).toEqual({ first: "2026-12-04", latest: null, days: [] });
  });
});

describe("one entry with its inclusion proof", () => {
  // Five entries on 2026-12-07, so that proofs have more than one step and differ by position.
  const five = ["b", "c", "d", "e", "f"].map((c) => ({ ...VECTOR, game: c.repeat(64) }));

  async function sealFive(): Promise<string[]> {
    await setFirst("2026-12-07");
    for (const e of five) await publicLog().add(e, utc("2026-12-07T12:00:00Z"));
    await publicLog().seal(utc("2026-12-08T00:05:00Z"));
    return (await Promise.all(five.map((e) => sha256Hex(canonicalEntry(e))))).sort();
  }

  it("serves each entry of a sealed day with a proof that rebuilds the day's root and Fingerprint", async () => {
    const hashes = await sealFive();
    const day = (await call("GET", "/v2/log/2026-12-07")).json;
    for (const [i, h] of hashes.entries()) {
      const res = await call("GET", `/v2/log/2026-12-07/${h}`);
      expect(res.status, h).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      const { entry, proof, ...rest } = res.json;
      expect(Object.keys(res.json)).toEqual(["day", "prev", "count", "root", "fingerprint", "i", "proof", "entry"]);
      expect(rest).toEqual({ day: "2026-12-07", prev: GENESIS, count: 5, root: day.root, fingerprint: day.fingerprint, i });
      expect(entry).toEqual(day.entries[i]);
      expect(proof.length).toBe(i === 4 ? 1 : 3);
      expect(await rootFromProof(h, i, 5, proof)).toBe(day.root);
      expect(await sha256Hex(canonicalDay({ day: "2026-12-07", prev: GENESIS, count: 5, root: await rootFromProof(h, i, 5, proof) as string }))).toBe(day.fingerprint);
      expect(await rootFromProof(h, (i + 1) % 5, 5, proof)).not.toBe(day.root);
    }
  });

  it("seals a day over rows a seal cut off earlier left in nodes, and serves proofs from the rewritten tree", async () => {
    // A seal cut off between its writes cannot happen (one transaction), but a stray row must not
    // stop every later seal if it ever does.
    await runInDurableObject(publicLog(), (_i, state) => {
      state.storage.sql.exec("INSERT INTO nodes (day, level, i, hash) VALUES ('2026-12-07', 0, 0, ?)", "f".repeat(64));
    });
    const hashes = await sealFive();
    const day = (await call("GET", "/v2/log/2026-12-07")).json;
    expect(day.root).toBe(await merkleRoot(hashes));
    for (const [i, h] of hashes.entries()) {
      const { proof } = (await call("GET", `/v2/log/2026-12-07/${h}`)).json;
      expect(await rootFromProof(h, i, 5, proof), h).toBe(day.root);
    }
  });

  it("answers 404 not_found with no Cache-Control for an unknown hash, an unsealed day or a malformed path", async () => {
    const hashes = await sealFive();
    await publicLog().add({ ...VECTOR, game: "9".repeat(64) }, utc("2026-12-08T12:00:00Z"));
    const later = await sha256Hex(canonicalEntry({ ...VECTOR, game: "9".repeat(64) }));
    for (const path of [
      `/v2/log/2026-12-07/${"0".repeat(64)}`,
      `/v2/log/2026-12-08/${later}`,
      `/v2/log/2026-12-08/${hashes[0]}`,
      `/v2/log/2026-12-06/${hashes[0]}`,
      `/v2/log/2026-12-07/${hashes[0]!.toUpperCase()}`,
      `/v2/log/2026-12-07/${hashes[0]!.slice(1)}`,
      `/v2/log/2026-12-7/${hashes[0]}`,
    ]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.json.error.code).toBe("not_found");
      expect(res.headers.get("Cache-Control")).toBeNull();
    }
  });
});

describe("redaction", () => {
  it("drops the fields, keeps h, and leaves every Fingerprint as it was", async () => {
    await setFirst("2026-12-05");
    await publicLog().add(VECTOR, utc("2026-12-05T18:00:00Z"));
    await publicLog().seal(utc("2026-12-07T00:05:00Z"));
    expect(await publicLog().redact(VECTOR_H)).toBe(true);
    expect(await publicLog().redact("0".repeat(64))).toBe(false);
    const day = await call("GET", "/v2/log/2026-12-05");
    expect(day.json).toEqual({ day: "2026-12-05", prev: GENESIS, count: 1, root: SPEC.days[0]!.root, fingerprint: DAY_1_FINGERPRINT, entries: [{ h: VECTOR_H, redacted: true }] });
    expect((await call("GET", "/v2/log")).json.days[0]).toEqual({ day: "2026-12-05", prev: GENESIS, count: 1, root: SPEC.days[0]!.root, fingerprint: DAY_1_FINGERPRINT });
    // The entry with its proof still verifies: the proof covers h, which redaction keeps.
    const one = await call("GET", `/v2/log/2026-12-05/${VECTOR_H}`);
    expect(one.json).toEqual({ day: "2026-12-05", prev: GENESIS, count: 1, root: SPEC.days[0]!.root, fingerprint: DAY_1_FINGERPRINT, i: 0, proof: [], entry: { h: VECTOR_H, redacted: true } });
  });
});

describe("which Games enter the log", () => {
  beforeEach(() => publicLog().open(Date.now()));

  it("not before the log has a first day: the Game sends its entry again from its alarm (PV24, PV31)", async () => {
    await resetLog();
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" });
    await runDurableObjectAlarm(stub(game.gameId));
    expect(await loggedJson(game.gameId)).toBeNull();
    const pending = await runInDurableObject(stub(game.gameId), async (_i, state) => ({
      published: JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json).published,
      alarm: await state.storage.getAlarm(),
    }));
    expect(pending.published).toBe(false);
    expect(pending.alarm).toBeLessThanOrEqual(Date.now() + 60_000);
    await cron("*/5 * * * *", Date.now());
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ ending: "resignation", moves: ["e2e4"] });
  });

  it("answers the final Move at once when the Public Log throws, and sends the entry from a later alarm", async () => {
    const add = vi.spyOn(PublicLog.prototype, "add").mockRejectedValue(new Error("the Public Log is down"));
    const game = await start2(1);
    await play2(game, ["f2f3", "e7e5", "g2g4"]);
    const mate = await append2(game.gameId, game.black, { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true, result: "0-1" });
    expect(mate.status).toBe(201);
    await runDurableObjectAlarm(stub(game.gameId));
    await vi.waitFor(async () => expect((await meta(game.gameId)).publishAt).toBeGreaterThan(Date.now()));
    expect(add).toHaveBeenCalled();
    expect((await meta(game.gameId)).published).toBe(false);
    add.mockRestore();
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ ending: "final-move", result: "0-1" });
  });

  it("answers the final Move at once when the Public Log hangs", async () => {
    let release: (acknowledged: boolean) => void = () => {};
    vi.spyOn(PublicLog.prototype, "add").mockReturnValue(new Promise<boolean>((resolve) => (release = resolve)));
    const game = await start2(1);
    await play2(game, ["f2f3", "e7e5", "g2g4"]);
    const started = Date.now();
    const mate = await append2(game.gameId, game.black, { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true, result: "0-1" });
    expect(mate.status).toBe(201);
    expect(Date.now() - started).toBeLessThan(1_000);
    vi.restoreAllMocks();
    release(false);
    await publishNow(game.gameId);
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ ending: "final-move", result: "0-1" });
  });

  it("keeps a Game past its deletion time until the Public Log acknowledges it (PV24)", async () => {
    await resetLog();
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" });
    await runDurableObjectAlarm(stub(game.gameId));
    await vi.waitFor(async () => expect((await meta(game.gameId)).publishAt).toBeGreaterThan(Date.now()));
    const expire = () =>
      runInDurableObject(stub(game.gameId), (_i, state) => {
        const m = JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json);
        m.deleteAt = Date.now() - 1;
        state.storage.sql.exec("UPDATE meta SET json = ? WHERE id = 1", JSON.stringify(m));
      });
    await expire();
    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    const kept = await meta(game.gameId);
    expect(kept.published).toBe(false);
    expect(kept.deleteAt).toBeGreaterThan(Date.now());
    expect((await events2(game.gameId, game.white)).status).toBe(200);

    await publicLog().open(Date.now());
    await expire();
    expect(await runDurableObjectAlarm(stub(game.gameId))).toBe(true);
    expect((await events2(game.gameId, game.white)).json.error.code).toBe("game_not_found");
    expect(JSON.parse((await loggedJson(game.gameId))!)).toMatchObject({ ending: "resignation", moves: ["e2e4"] });
  });

  it("a v2 Game ended by its final Move, with its Moves, day numbers and result", async () => {
    const game = await start2(1);
    await play2(game, ["f2f3", "e7e5", "g2g4", "d8h4"], { end: true, result: "0-1" });
    await publishNow(game.gameId);
    const json = await loggedJson(game.gameId);
    expect(JSON.parse(json!)).toEqual({
      game: await sha256Hex(game.gameId),
      timeControl: { kind: "correspondence", days: 1 },
      moves: ["f2f3", "e7e5", "g2g4", "d8h4"],
      days: [1, 1, 1, 1],
      endDay: 1,
      ending: "final-move",
      result: "0-1",
    });
    expect(json).toBe(canonicalEntry(JSON.parse(json!)));
  });

  it("a v2 Game resigned or drawn by agreement, with the projected result", async () => {
    const resigned = await start2();
    await play2(resigned, ["e2e4", "e7e5"]);
    await append2(resigned.gameId, resigned.white, { seq: 3, ply: 2, kind: "resign" });
    await publishNow(resigned.gameId);
    expect(JSON.parse((await loggedJson(resigned.gameId))!)).toMatchObject({ ending: "resignation", result: "0-1" });
    const drawn = await start2();
    await play2(drawn, ["e2e4"]);
    await append2(drawn.gameId, drawn.white, { seq: 2, ply: 1, kind: "drawOffer" });
    await append2(drawn.gameId, drawn.black, { seq: 3, ply: 1, kind: "drawAccept" });
    await publishNow(drawn.gameId);
    expect(JSON.parse((await loggedJson(drawn.gameId))!)).toMatchObject({ ending: "agreement", result: "1/2-1/2", moves: ["e2e4"] });
  });

  it("never a v2 Game that ended before any Move", async () => {
    const game = await start2();
    await append2(game.gameId, game.black, { seq: 1, ply: 0, kind: "resign" });
    await runDurableObjectAlarm(stub(game.gameId));
    expect((await meta(game.gameId)).published).toBe(true);
    expect(await loggedJson(game.gameId)).toBeNull();
  });

  it("never a v1 Game", async () => {
    const game = await start();
    await play(game, ["e2e4", "e7e5"]);
    expect((await append(game.gameId, game.white, { seq: 3, ply: 2, kind: "resign" })).status).toBe(201);
    const mated = await start();
    await play(mated, ["f2f3", "e7e5", "g2g4"]);
    expect((await append(mated.gameId, mated.black, { seq: 4, ply: 4, kind: "move", uci: "d8h4", end: true })).status).toBe(201);
    expect(await loggedJson(game.gameId)).toBeNull();
    expect(await loggedJson(mated.gameId)).toBeNull();
    const count = await runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec("SELECT 1 FROM entries").toArray().length);
    expect(count).toBe(0);
  });

  it("puts a Game under the UTC day it ended, carrying no time of day", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" });
    const today = new Date().toISOString().slice(0, 10);
    await publishNow(game.gameId);
    const day = await runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec<{ day: string }>("SELECT day FROM entries").one().day);
    expect(day).toBe(today);
    const json = (await loggedJson(game.gameId))!;
    expect(JSON.stringify({ ...JSON.parse(json), game: "" })).not.toMatch(/\d{10,}/);
    expect(json).not.toContain(game.gameId);
  });
});
