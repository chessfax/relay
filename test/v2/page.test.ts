// v2 section 8 and /health: the page from static assets with its headers, API routes first, and
// /health's shape (a 0.6.x phone reads it too, ignoring the keys it doesn't know). SELF here always
// runs the Worker: the deployed assets-first routing is checked by scripts/relay-smoke.mjs.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import headersFile from "../../public/_headers?raw";
import wranglerFile from "../../wrangler.jsonc?raw";
import worker from "../../src/index";
import { PAGE_HEADERS } from "../../src/page";
import { ORIGIN, call } from "../helpers";

const withEnv = (extra: Partial<Env>) => ({ ...env, ...extra }) as Env;
const fakeAssets = { fetch: async () => new Response("<!doctype html><title>Chess</title>", { headers: { "Content-Type": "text/html" } }) } as unknown as Fetcher;

describe("/health", () => {
  it("keeps v1's keys, lists both majors, and names the commit or unknown", async () => {
    const res = await call("GET", "/health");
    expect(res.json).toEqual({ status: "ok", protocol: "3.5", majors: [1, 2, 3], commit: "unknown" });
    const tagged = await worker.fetch(new Request(`${ORIGIN}/health`), withEnv({ RELAY_COMMIT: "9f2c1e0" }));
    expect(await tagged.json()).toEqual({ status: "ok", protocol: "3.5", majors: [1, 2, 3], commit: "9f2c1e0" });
  });
});

describe("the page", () => {
  it("is served from the assets for GET / and other non-API paths", async () => {
    for (const path of ["/", "/board.svg"]) {
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`), withEnv({ ASSETS: fakeAssets }));
      expect(res.status, path).toBe(200);
      expect(await res.text()).toContain("<title>Chess</title>");
      expect(res.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("never shadows the API: /health and /v<n>/ paths are routed first", async () => {
    const health = await worker.fetch(new Request(`${ORIGIN}/health`), withEnv({ ASSETS: fakeAssets }));
    expect(((await health.json()) as any).status).toBe("ok");
    const api = await worker.fetch(new Request(`${ORIGIN}/v2/nope`), withEnv({ ASSETS: fakeAssets }));
    expect(((await api.json()) as any).error.code).toBe("not_found");
  });

  it("answers not_found JSON where there is no file, and to a method other than GET", async () => {
    const missing = await call("GET", "/no-such-file.html");
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("not_found");
    const posted = await worker.fetch(new Request(`${ORIGIN}/`, { method: "POST", body: "{}" }), withEnv({ ASSETS: fakeAssets }));
    expect(posted.status).toBe(404);
  });

  // Assets-first: a file is served without the Worker, plain HTTP included; the API refuses it.
  it("keeps the plain-HTTP refusal for every path that runs the Worker", async () => {
    for (const path of ["/health", "/v2/log", "/no-such-file.html"]) {
      const res = await SELF.fetch(`http://chess-relay.example${path}`, { redirect: "manual" });
      expect(res.status, path).toBe(426);
      await res.arrayBuffer();
    }
  });
});

describe("assets-first routing", () => {
  it("gives every file in public/_headers exactly the headers page() sets", () => {
    const rules = parseHeaders(headersFile);
    expect([...rules.keys()]).toEqual(["/*", "/play", "/play/*"]);
    expect(rules.get("/*")).toEqual(PAGE_HEADERS);
  });

  it("asks search engines not to list the hidden web client, and only it (PV60)", () => {
    const rules = parseHeaders(headersFile);
    expect(rules.get("/play")).toEqual({ "X-Robots-Tag": "noindex, nofollow" });
    expect(rules.get("/play/*")).toEqual({ "X-Robots-Tag": "noindex, nofollow" });
    expect(PAGE_HEADERS["X-Robots-Tag"]).toBeUndefined();
  });

  it("runs the Worker first for /health and /v<n>/ in both environments", () => {
    const patterns = [...wranglerFile.matchAll(/"run_worker_first":\s*([^}]*?)\s*}/g)].map((m) => m[1]);
    expect(patterns).toEqual(['["/health", "/v*"]', '["/health", "/v*"]']);
  });
});

/** public/_headers as path pattern to headers; a comment or blank line is skipped. */
function parseHeaders(text: string): Map<string, Record<string, string>> {
  const rules = new Map<string, Record<string, string>>();
  let current: Record<string, string> | null = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = {};
      rules.set(line.trim(), current);
      continue;
    }
    const at = line.indexOf(":");
    if (!current || at < 0) throw new Error(`not a header line: ${line}`);
    current[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return rules;
}
