// v2 section 8 and /health: the page from static assets behind the plain-HTTP refusal, API routes
// first, and /health's shape (a 0.6.x phone reads it too, ignoring the keys it doesn't know).
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { ORIGIN, call } from "../helpers";

const withEnv = (extra: Partial<Env>) => ({ ...env, ...extra }) as Env;
const fakeAssets = { fetch: async () => new Response("<!doctype html><title>Chess</title>", { headers: { "Content-Type": "text/html" } }) } as unknown as Fetcher;

describe("/health", () => {
  it("keeps v1's keys, lists both majors, and names the commit or unknown", async () => {
    const res = await call("GET", "/health");
    expect(res.json).toEqual({ status: "ok", protocol: "2.0", majors: [1, 2], commit: "unknown" });
    const tagged = await worker.fetch(new Request(`${ORIGIN}/health`), withEnv({ RELAY_COMMIT: "9f2c1e0" }));
    expect(await tagged.json()).toEqual({ status: "ok", protocol: "2.0", majors: [1, 2], commit: "9f2c1e0" });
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

  it("is refused over plain HTTP before any file is read", async () => {
    const res = await SELF.fetch("http://chess-relay.example/", { redirect: "manual" });
    expect(res.status).toBe(426);
    await res.arrayBuffer();
  });
});
