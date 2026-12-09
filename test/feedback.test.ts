// Beta feedback (docs/feedback.md, PV78): POST /v3/feedback's checks, what a row keeps, the budgets
// and the 90-day deletion.
import { SELF, createScheduledController, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUDGETS, MAX_FEEDBACK_BYTES } from "../src/feedback";
import worker from "../src/index";
import { clientKey, wideClientKey } from "../src/limits";
import { utcDay } from "../src/log";
import { ORIGIN, call, freshV6, oneWindow } from "./helpers";

const DAY = 86_400_000;
const good = () => ({ message: "The bar cuts off FIND GAME.", version: "0.7.7", features: ["fax-numbers"] });
const post = (body: unknown, ip = freshV6()) => call("POST", "/v3/feedback", { body, ip });
const rows = async () => (await env.FEEDBACK.prepare("SELECT * FROM feedback").all<Record<string, unknown>>()).results;
const counts = async () => (await env.FEEDBACK.prepare("SELECT * FROM feedback_counts").all<Record<string, unknown>>()).results;

afterEach(async () => {
  vi.restoreAllMocks();
  await env.FEEDBACK.batch([env.FEEDBACK.prepare("DELETE FROM feedback"), env.FEEDBACK.prepare("DELETE FROM feedback_counts")]);
});

describe("POST /v3/feedback", () => {
  it("answers 204 and keeps only the message, the version, the features and the day", async () => {
    const ip = freshV6();
    const res = await post(good(), ip);
    expect(res.status).toBe(204);
    expect(res.json).toBeNull();
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    const { id, ...kept } = row!;
    expect(kept).toEqual({ day: utcDay(Date.now()), version: "0.7.7", features: '["fax-numbers"]', message: "The bar cuts off FIND GAME." });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("stores no address: the counts hold client keys, never the address or its groups", async () => {
    const ip = freshV6();
    await post(good(), ip);
    const stored = JSON.stringify([await rows(), await counts()]);
    for (const part of [ip, clientKey(ip), wideClientKey(ip), ip.split("::")[0]!]) expect(stored).not.toContain(part);
    const [client, wide] = await env.ADDRESS_KEY.getByName("today").scramble([clientKey(ip), wideClientKey(ip)]);
    const senders = new Set((await counts()).map((c) => c.sender));
    expect(senders).toEqual(new Set([client, wide, "relay"]));
  });

  it("keeps the message out of Analytics Engine: one request point of fixed words", async () => {
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await post({ ...good(), message: "secret words" });
    await post({ ...good(), message: "" });
    expect(spy.mock.calls.map(([p]) => p)).toEqual([
      { blobs: ["v3", "feedback", "2xx", "-", "other"], doubles: [1], indexes: ["feedback"] },
      { blobs: ["v3", "feedback", "4xx", "bad_request", "other"], doubles: [1], indexes: ["feedback"] },
    ]);
  });

  it("takes a message of exactly 2,000 characters, no features, and a version with a suffix", async () => {
    expect((await post({ message: "é".repeat(2_000), version: "0.7.7-debug", features: [] })).status).toBe(204);
  });

  it.each([
    ["a missing message", { version: "0.7.7", features: [] }],
    ["an empty message", { ...good(), message: "" }],
    ["a message of only spaces", { ...good(), message: " \n " }],
    ["a message of 2,001 characters", { ...good(), message: "x".repeat(2_001) }],
    ["a message that is not text", { ...good(), message: 7 }],
    ["a missing version", { message: "hi", features: [] }],
    ["a long version", { ...good(), version: "1".repeat(25) }],
    ["a version with spaces", { ...good(), version: "0.7 7" }],
    ["features that are not a list", { ...good(), features: "fax-numbers" }],
    ["nine features", { ...good(), features: Array.from({ length: 9 }, (_, i) => `f${i}`) }],
    ["a feature not in kebab case", { ...good(), features: ["Fax_Numbers"] }],
    ["a feature named twice", { ...good(), features: ["fax-numbers", "fax-numbers"] }],
    ["an unknown field", { ...good(), v: "3.2" }],
    ["a list for a body", [good()]],
  ])("refuses %s with bad_request", async (_what, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
    expect(await rows()).toEqual([]);
  });

  it("refuses a body that is not JSON, a body over the cap, another method and a query string", async () => {
    const send = (init: RequestInit, path = "/v3/feedback") =>
      SELF.fetch(ORIGIN + path, { ...init, headers: { "CF-Connecting-IP": freshV6(), ...init.headers } });
    const notJson = await send({ method: "POST", body: "{" });
    expect([notJson.status, ((await notJson.json()) as any).error.code]).toEqual([400, "bad_request"]);
    const huge = await send({ method: "POST", body: JSON.stringify({ ...good(), message: "x".repeat(MAX_FEEDBACK_BYTES) }) });
    expect([huge.status, ((await huge.json()) as any).error.code]).toEqual([413, "body_too_large"]);
    const get = await send({ method: "GET" });
    expect([get.status, ((await get.json()) as any).error.code]).toEqual([405, "method_not_allowed"]);
    const query = await send({ method: "POST", body: JSON.stringify(good()) }, "/v3/feedback?x=1");
    expect([query.status, ((await query.json()) as any).error.code]).toEqual([400, "bad_request"]);
    expect(await rows()).toEqual([]);
  });
});

describe("the rate limits", () => {
  it("lets an address send 2 a minute", async () => {
    await oneWindow();
    const ip = freshV6();
    expect((await post(good(), ip)).status).toBe(204);
    expect((await post(good(), ip)).status).toBe(204);
    const third = await post(good(), ip);
    expect([third.status, third.json.error.code, third.headers.get("Retry-After")]).toEqual([429, "rate_limited", "60"]);
    expect(await rows()).toHaveLength(2);
  });

  it("refuses an address past its hourly budget until the hour ends, and stores nothing", async () => {
    const ip = freshV6();
    const [client] = await env.ADDRESS_KEY.getByName("today").scramble([clientKey(ip)]);
    const hourly = BUDGETS.find((b) => b.name === "client-hour")!;
    await env.FEEDBACK.prepare("INSERT INTO feedback_counts (day, budget, sender, n) VALUES (?, ?, ?, ?)")
      .bind(utcDay(Date.now()), `client-hour:${new Date().getUTCHours()}`, client, hourly.limit)
      .run();
    const res = await post(good(), ip);
    expect([res.status, res.json.error.code]).toEqual([429, "rate_limited"]);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(res.headers.get("Retry-After"))).toBeLessThanOrEqual(3_600);
    expect(await rows()).toEqual([]);
    expect((await post(good())).status).toBe(204);
  });

  it("refuses everyone once the Relay's daily budget is spent", async () => {
    const daily = BUDGETS.find((b) => b.name === "relay-day")!;
    await env.FEEDBACK.prepare("INSERT INTO feedback_counts (day, budget, sender, n) VALUES (?, 'relay-day', 'relay', ?)")
      .bind(utcDay(Date.now()), daily.limit)
      .run();
    const res = await post(good());
    expect([res.status, res.json.error.code]).toEqual([429, "rate_limited"]);
    expect(Number(res.headers.get("Retry-After"))).toBeLessThanOrEqual(86_400);
    expect(await rows()).toEqual([]);
  });

  it("counts each stored message once against every budget", async () => {
    const ip = freshV6();
    await post(good(), ip);
    await post(good(), ip);
    const n = Object.fromEntries((await counts()).map((c) => [String(c.budget).split(":")[0], c.n]));
    expect(n).toEqual({ "client-hour": 2, "client-day": 2, "wide-day": 2, "relay-day": 2 });
  });
});

describe("the 90-day deletion", () => {
  const insert = (day: string) =>
    env.FEEDBACK.prepare("INSERT INTO feedback (id, day, version, features, message) VALUES (?, ?, '0.7.7', '[]', ?)").bind(
      crypto.randomUUID(),
      day,
      day,
    );

  it("deletes, in the daily cron, feedback older than 90 days and every count of a past day, and again deletes nothing more", async () => {
    const now = Date.parse("2026-12-08T00:05:00Z");
    await env.FEEDBACK.batch([
      insert(utcDay(now - 91 * DAY)),
      insert(utcDay(now - 90 * DAY)),
      insert(utcDay(now)),
      env.FEEDBACK.prepare("INSERT INTO feedback_counts (day, budget, sender, n) VALUES (?, 'relay-day', 'relay', 1)").bind(utcDay(now - DAY)),
      env.FEEDBACK.prepare("INSERT INTO feedback_counts (day, budget, sender, n) VALUES (?, 'relay-day', 'relay', 1)").bind(utcDay(now)),
    ]);
    const daily = () => worker.scheduled(createScheduledController({ cron: "5 0 * * *", scheduledTime: now }), env);
    await daily();
    const kept = async () => (await rows()).map((r) => r.day).sort();
    expect(await kept()).toEqual(["2026-09-09", "2026-12-08"]);
    expect((await counts()).map((c) => c.day)).toEqual(["2026-12-08"]);
    await daily();
    expect(await kept()).toEqual(["2026-09-09", "2026-12-08"]);
  });
});
