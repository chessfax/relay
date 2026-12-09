// The Public Log reads of v3 ("The Public Log (v3)"): the day and the entry in the body, the search by
// key, the Cache API in front of them, and the limit on searches and entry reads.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cacheKey } from "../../src/log-cache";
import type { LogEntry, PublicLog } from "../../src/log";
import { codeNumber } from "../../public/logcode.js";
import { sha256Hex } from "../../src/secrets";
import { ORIGIN, call, freshIp, oneWindow } from "../helpers";
import { publicLog, resetLog, tc, utc } from "../v2/helpers";
import { post3 } from "./helpers";

const [D1, D2, OPEN_DAY] = ["2025-03-02", "2025-03-03", "2025-03-09"];
const SPACE = 1296 ** 3;
const anyIp = () => ({ ip: freshIp() });
const LONG = ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "b5a4", "g8f6", "e1g1", "f8e7"];

async function entry(moves: string[]): Promise<LogEntry> {
  return { game: await sha256Hex(crypto.randomUUID()), timeControl: tc(3) as LogEntry["timeControl"], moves, days: moves.map(() => 1), endDay: 1, ending: "resignation", result: "1-0" };
}

let d1: LogEntry[];
let d2: LogEntry[];
const hOf = async (e: LogEntry) => (await call("GET", `/v2/log/${D2}`)).json.entries.find((x: any) => x.game === e.game).h as string;

beforeAll(async () => {
  await resetLog();
  await publicLog().open(utc("2025-03-01T01:00:00Z"));
  d1 = await Promise.all(Array.from({ length: 60 }, (_, i) => entry(i % 2 ? ["e2e4", "e7e5", "g1f3"] : ["e2e4", "e7e5", "b1c3", "b8c6"])));
  d2 = [await entry(["d2d4", "d7d5"]), await entry(["e2e4", "c7c5"]), await entry(["e2e4"]), await entry(LONG), await entry(["c2c4", "e7e5"])];
  for (const e of d1) await publicLog().add(e, utc(`${D1}T12:00:00Z`));
  for (const e of d2) await publicLog().add(e, utc(`${D2}T12:00:00Z`));
  await publicLog().add(await entry(["e2e4", "e7e5", "g1f3"]), utc("2025-03-04T12:00:00Z"));
  await publicLog().seal(utc("2025-03-04T00:05:00Z"));
});

afterEach(() => vi.restoreAllMocks());

describe("the reads", () => {
  it("GET /v3/log answers as GET /v2/log, cached publicly for 300 seconds", async () => {
    const [v3, v2] = [await call("GET", "/v3/log"), await call("GET", "/v2/log")];
    expect(v3.json).toEqual(v2.json);
    expect(v3.json.latest).toBe(D2);
    expect(v3.headers.get("Cache-Control")).toBe("public, max-age=300");
  });

  it("POST /v3/log/day answers as GET /v2/log/{day}, with no Cache-Control for the client", async () => {
    const res = await post3("/log/day", { day: D2 });
    expect(res.status).toBe(200);
    expect(res.json).toEqual((await call("GET", `/v2/log/${D2}`)).json);
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  it("POST /v3/log/entry answers as GET /v2/log/{day}/{h}", async () => {
    const h = await hOf(d2[0]!);
    const res = await post3("/log/entry", { day: D2, h }, anyIp());
    expect(res.json).toEqual((await call("GET", `/v2/log/${D2}/${h}`)).json);
    expect(res.json.entry).toMatchObject({ h, moves: ["d2d4", "d7d5"] });
  });

  it("answers 404 not_found for a day not sealed, malformed or not, and an h not in it (unsealed_day, malformed_day, malformed_h, entry_not_in_day)", async () => {
    for (const day of [OPEN_DAY, "2025-3-9", 20250309]) expect((await post3("/log/day", { day })).json.error.code, String(day)).toBe("not_found");
    for (const h of ["F7B3", "ab".repeat(32)]) expect((await post3("/log/entry", { day: D2, h }, anyIp())).json.error.code).toBe("not_found");
    expect((await post3("/log/day", {})).json.error.code).toBe("bad_request");
  });

  it("keeps each host's reads apart: staging and production share the account's cache", async () => {
    const day = { kind: "day", day: D2 } as const;
    expect(await cacheKey("https://staging.chessfax.com/v3/log/day", "commons", day)).not.toBe(await cacheKey("https://chessfax.com/v3/log/day", "commons", day));
    expect(await cacheKey("https://ChessFax.com./x", "commons", day)).toBe(await cacheKey("https://chessfax.com/y", "commons", day));
    expect((await post3("/log/day", { day: D2 })).status).toBe(200);
    expect(await caches.default.match(await cacheKey(ORIGIN, "commons", day))).toBeDefined();
    expect(await caches.default.match(await cacheKey("https://other-relay.test", "commons", day))).toBeUndefined();
  });

  it("never stores a 404", async () => {
    expect((await post3("/log/day", { day: OPEN_DAY })).status).toBe(404);
    expect(await caches.default.match(await cacheKey(ORIGIN, "commons", { kind: "day", day: OPEN_DAY }))).toBeUndefined();
  });

  it("answers a repeated read from the cache, whatever its v and unknown fields, with no Durable Object request", async () => {
    const target = d2[4]!;
    const h = await hOf(target);
    const first = await post3("/log/entry", { day: D2, h }, anyIp());
    const stored = await caches.default.match(await cacheKey(ORIGIN, "commons", { kind: "entry", day: D2, h }));
    expect(stored!.headers.get("Cache-Control")).toBe("max-age=300");
    await runInDurableObject(publicLog(), (instance: PublicLog) => instance.redact(h));
    expect((await call("GET", `/v2/log/${D2}/${h}`)).json.entry).toEqual({ h, redacted: true });
    const again = await post3("/log/entry", { v: "3.7", day: D2, h, later: [1] }, anyIp());
    expect(again.json).toEqual(first.json);
    expect(again.json.entry.moves).toEqual(["c2c4", "e7e5"]);
  });
});

describe("POST /v3/find", () => {
  it("finds by a range of Log code numbers, with each row's proof and its day's record", async () => {
    const target = d2[0]!;
    const n = codeNumber(target.game);
    const res = await post3("/find", { code: { lo: n, hi: n + 1 } }, anyIp());
    expect(res.json).toMatchObject({ through: "2025-03-03", count: 1, next: null });
    const [row] = res.json.rows;
    const proved = (await call("GET", `/v2/log/${D2}/${row.entry.h}`)).json;
    expect(row).toEqual({ day: D2, i: proved.i, proof: proved.proof, entry: proved.entry });
    expect(res.json.days).toEqual({ [D2]: { prev: proved.prev, count: proved.count, root: proved.root } });
  });

  it("finds by opening prefixes on ply boundaries, sealed days only, newest first, 50 a page", async () => {
    const first = await post3("/find", { open: ["e2e4 e7e5 g1f3 b8c6", "e2e4 e7e5 g1f3", "e2e4 e7e5 b1c3"] }, anyIp());
    expect(first.json).toMatchObject({ through: D2, count: 61 });
    expect(first.json.rows).toHaveLength(50);
    expect(first.json.next).toMatch(/^2025-03-02:[0-9a-f]{64}$/);
    const second = await post3("/find", { open: ["e2e4 e7e5 g1f3 b8c6", "e2e4 e7e5 g1f3", "e2e4 e7e5 b1c3"], before: first.json.next }, anyIp());
    expect(second.json).toMatchObject({ count: 61, next: null });
    expect(second.json.rows).toHaveLength(11);
    const rows = [...first.json.rows, ...second.json.rows];
    expect(new Set(rows.map((r: any) => r.entry.h)).size).toBe(61);
    expect(rows.map((r: any) => `${r.day}:${r.entry.h}`)).toEqual(rows.map((r: any) => `${r.day}:${r.entry.h}`).sort().reverse());

    expect((await post3("/find", { open: ["e2e4"] }, anyIp())).json.count).toBe(63);
    const cut = await post3("/find", { open: [LONG.slice(0, 9).join(" ")] }, anyIp());
    expect(cut.json.rows.map((r: any) => r.entry.moves)).toEqual([LONG]);
    expect((await post3("/find", { open: ["e2e"] }, anyIp())).json.error.code).toBe("bad_request");
    expect((await post3("/find", { open: ["e2e4 e7e"] }, anyIp())).json.error.code).toBe("bad_request");
  });

  it("refuses both keys, neither, and malformed ones (find_both_keys)", async () => {
    for (const body of [{ code: { lo: 0, hi: 1 }, open: ["e2e4"] }, {}, { code: { lo: 5, hi: 5 } }, { code: { lo: 0, hi: SPACE + 1 } }, { open: [] }, { open: Array(21).fill("e2e4") }, { open: ["e2e4"], before: "x" }]) {
      expect((await post3("/find", body, anyIp())).json.error.code, JSON.stringify(body)).toBe("bad_request");
    }
  });

  it("drops a redacted entry's keys", async () => {
    const target = d2[2]!;
    const h = await hOf(target);
    await runInDurableObject(publicLog(), (instance: PublicLog) => instance.redact(h));
    const n = codeNumber(target.game);
    expect((await post3("/find", { code: { lo: n, hi: n + 1 }, before: `${D2}:${"f".repeat(64)}` }, anyIp())).json.count).toBe(0);
  });
});

describe("the log limit", () => {
  it("counts /v3/find and /v3/log/entry together, before the body, 30 a minute (rate_limited_find)", async () => {
    await oneWindow();
    const ip = freshIp();
    for (let i = 0; i < 30; i++) {
      const res = i % 2 ? await post3("/find", { code: "bad" }, { ip }) : await call("POST", "/v3/log/entry", { ip, body: "not an object" });
      expect(res.status).toBe(400);
    }
    const refused = await post3("/find", { code: { lo: 0, hi: 1 } }, { ip });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect((await post3("/log/day", { day: D2 }, { ip })).status).toBe(200);
  });
});

describe("the search keys of a log that had entries before them", () => {
  it("are filled in once, redacted rows left without", async () => {
    const log = env.PUBLIC_LOG.getByName("backfill-test");
    const [a, b, c] = [await entry(["e2e4", "e7e5"]), await entry(["d2d4"]), await entry(["c2c4"])];
    const found = await runInDurableObject(log, async (instance: PublicLog, state) => {
      const sql = state.storage.sql;
      for (const index of ["entries_code", "entries_open"]) sql.exec(`DROP INDEX ${index}`);
      for (const column of ["code", "open"]) sql.exec(`ALTER TABLE entries DROP COLUMN ${column}`);
      sql.exec("DELETE FROM log_meta");
      for (const [i, e] of [a, b, c].entries()) {
        sql.exec("INSERT INTO entries (game, day, h, json) VALUES (?, '2025-01-01', ?, ?)", e.game, `${i}`.padStart(64, "0"), i === 2 ? null : JSON.stringify(e));
      }
      (instance as unknown as { addSearchKeys(): void }).addSearchKeys();
      (instance as unknown as { addSearchKeys(): void }).addSearchKeys();
      return sql.exec<{ game: string; code: number | null; open: string | null }>("SELECT game, code, open FROM entries ORDER BY h").toArray();
    });
    expect(found).toEqual([
      { game: a.game, code: codeNumber(a.game), open: "e2e4 e7e5" },
      { game: b.game, code: codeNumber(b.game), open: "d2d4" },
      { game: c.game, code: null, open: null },
    ]);
  });
});

describe("analytics", () => {
  it("names the search find", async () => {
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await post3("/find", { open: ["e2e4"] }, anyIp());
    expect(spy.mock.calls.map(([p]) => p!.blobs)).toContainEqual(["v3", "find", "2xx", "-", "other"]);
  });
});
