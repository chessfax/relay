// The community a request is in (src/community.ts, decision log PV42): the Commons for every host,
// under the Durable Object names stored data already lives under, and the names no tenant may take.
// Also: the files in protocol/ that both sides read hold the Relay to what the Tool expects.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import commonsFile from "../../../protocol/commons.json?raw";
import limitsFile from "../../../protocol/limits.json?raw";
import wranglerFile from "../../wrangler.jsonc?raw";
import {
  COMMONS,
  COMMUNITIES,
  RESERVED_NAMES,
  community,
  isReservedName,
  logName,
  matchmakerName,
  matchmakerOf,
  publicLogOf,
} from "../../src/community";
import { MAX_WS_MESSAGE_BYTES, PRESENCE_TIMEOUT_MS } from "../../src/protocol";

describe("community(url)", () => {
  it("is the Commons for every host today", () => {
    for (const url of [
      "https://chessfax.com/v2/log",
      "https://chess-relay.yarosz.com/v2/match",
      "https://chessfax-staging.example.workers.dev/v2/log",
      "http://127.0.0.1:8787/v2/log",
      "https://club.chessfax.com/v2/log",
      new URL("https://chessfax.com/"),
    ]) {
      expect(community(url), String(url)).toBe("commons");
    }
    expect(COMMONS).toBe("commons");
    expect(COMMUNITIES).toEqual(["commons"]);
  });

  it("names the Commons' Public Log \"log-2\" (the log restarted, ADR 0007) and keeps \"matchmaker\", so its data stays", () => {
    expect(logName(COMMONS)).toBe("log-2");
    expect(matchmakerName(COMMONS)).toBe("matchmaker");
    expect(publicLogOf(env, COMMONS).id.equals(env.PUBLIC_LOG.idFromName("log-2"))).toBe(true);
    expect(publicLogOf(env, COMMONS).id.equals(env.PUBLIC_LOG.idFromName("log"))).toBe(false);
    expect(matchmakerOf(env, COMMONS).id.equals(env.MATCHMAKER.idFromName("matchmaker"))).toBe(true);
  });
});

describe("reserved names", () => {
  it("are the owner's list (2026-12-05), and any name starting with chessfax", () => {
    expect([...RESERVED_NAMES].sort()).toEqual(
      ["play", "www", "api", "staging", "status", "admin", "mail", "docs", "help", "blog", "dev", "test", "app", "cdn", "assets", "log", "relay", "light"].sort(),
    );
    for (const name of RESERVED_NAMES) expect(isReservedName(name), name).toBe(true);
    for (const name of ["chessfax", "chessfax-staging", "chessfaxclub", "ChessFax", " LIGHT ", "Play"]) expect(isReservedName(name), name).toBe(true);
    for (const name of ["club", "chess", "lightning", "myclub", "fax", "logs", "playground"]) expect(isReservedName(name), name).toBe(false);
  });
});

describe("protocol/", () => {
  it("limits.json is what src/protocol.ts enforces", () => {
    const limits = JSON.parse(limitsFile);
    expect(MAX_WS_MESSAGE_BYTES).toBe(limits.maxWsMessageBytes);
    expect(PRESENCE_TIMEOUT_MS).toBe(limits.presenceTimeoutMs);
  });

  it("commons.json's address is the one wrangler.jsonc names, bound outside wrangler (W11, PV40)", () => {
    const { address } = JSON.parse(commonsFile);
    expect(address).toBe("https://chessfax.com");
    expect(wranglerFile).toContain(address);
    // workers_dev off: no second address. No routes: the custom domain is bound outside this repo.
    expect(wranglerFile).toMatch(/^  "workers_dev":\s*false/m);
    expect(wranglerFile).not.toMatch(/"routes"\s*:|"route"\s*:/);
  });
});
