// The client keys (src/address-key.ts): an HMAC of the grouped address under a key that is never
// stored, so neither the AddressKey object nor the Matchmaker keeps anything an address can be read from.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AddressKey } from "../../src/address-key";
import { clientKey, wideClientKey } from "../../src/limits";
import { newToken } from "../../src/secrets";
import { call, fresh48, freshIp } from "../helpers";
import { matchmaker, resetMatchmaker, tc } from "./helpers";

const stored = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
    .toArray()
    .map((t) => t.name);

describe("the AddressKey object", () => {
  it("writes nothing to its storage", async () => {
    const left = await runInDurableObject(env.ADDRESS_KEY.getByName("storage-test"), async (instance: AddressKey, state) => {
      await instance.scramble(["203.0.113.7", "2001:db8:0:0::/64"]);
      return { tables: stored(state), keys: (await state.storage.list()).size };
    });
    expect(left).toEqual({ tables: [], keys: 0 });
  });

  it("gives the same key for the same address within a UTC day, and another on the next day", async () => {
    const stub = env.ADDRESS_KEY.getByName("day-test");
    const dayOne = Date.parse("2026-12-06T00:00:01Z");
    const [first] = await stub.scramble(["203.0.113.7"], dayOne);
    const [again, other] = await stub.scramble(["203.0.113.7", "203.0.113.8"], dayOne + 86_000_000);
    const [nextDay] = await stub.scramble(["203.0.113.7"], dayOne + 86_400_000);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    expect(nextDay).not.toBe(first);
  });
});

describe("the Matchmaker", () => {
  it("stores no row that holds a Ticket's address, whole or grouped", async () => {
    await resetMatchmaker();
    const v4 = freshIp();
    const v6 = `${fresh48()}:5:6:7:8:9`;
    for (const ip of [v4, v6]) {
      await call("POST", "/v2/match", { ip, body: { v: "2.0", timeControl: tc(1), seatSecret: newToken() } });
    }
    const rows = await runInDurableObject(matchmaker(), (_i, state) =>
      stored(state).flatMap((table) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray().map((row) => JSON.stringify(row))),
    );
    expect(rows.length).toBeGreaterThan(0);
    const forbidden = [v4, v6, clientKey(v6), wideClientKey(v6), clientKey(v6).replace("::/64", "")];
    for (const row of rows) for (const address of forbidden) expect(row).not.toContain(address);
  });
});
