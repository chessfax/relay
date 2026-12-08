// Staging (https://staging.chessfax.com) sits behind Cloudflare Access; production does not. A
// script reaches staging with an Access service token: CF_ACCESS_CLIENT_ID and
// CF_ACCESS_CLIENT_SECRET in the environment (README.md "Staging"). The two headers go to the
// staging host only, never to production or a local Relay.

export const STAGING_HOST = "staging.chessfax.com";

/** The Access headers for a request to `url`: both, or none. */
export function accessHeaders(url, env = process.env) {
  const id = env.CF_ACCESS_CLIENT_ID ?? "";
  const secret = env.CF_ACCESS_CLIENT_SECRET ?? "";
  if (Boolean(id) !== Boolean(secret)) throw new Error("set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither");
  if (!id || new URL(url).hostname.replace(/\.$/, "").toLowerCase() !== STAGING_HOST) return {};
  return { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
}

/** fetch, with the Access headers added when `url` is staging. */
export function stagingFetch(url, init = {}) {
  return fetch(url, { ...init, headers: { ...init.headers, ...accessHeaders(String(url)) } });
}

if (process.argv[1]?.endsWith("staging-access.mjs") && process.argv.includes("--self-test")) {
  const { deepStrictEqual, throws } = await import("node:assert/strict");
  const env = { CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "s" };
  const both = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "s" };
  deepStrictEqual(accessHeaders("https://staging.chessfax.com/health", env), both);
  deepStrictEqual(accessHeaders("http://STAGING.chessfax.com./v2/log", env), both);
  for (const url of ["https://chessfax.com/health", "https://chess-relay.yarosz.com/health", "https://x.staging.chessfax.com/", "https://staging.chessfax.com.example/", "http://localhost:8787/health"]) {
    deepStrictEqual(accessHeaders(url, env), {}, url);
  }
  deepStrictEqual(accessHeaders("https://staging.chessfax.com/health", {}), {});
  throws(() => accessHeaders("https://chessfax.com/", { CF_ACCESS_CLIENT_ID: "id.access" }));
  console.log("ok staging-access self-test");
}
