import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Tests run inside workerd through Miniflare: no Cloudflare account and no network. [bindings] adds
// Worker vars: SERVED_MAJORS runs the same build as a Relay that has retired a major (src/majors.ts).
const workerd = (bindings: Record<string, string>) =>
  cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      bindings,
      // The tests bind ANALYTICS themselves while wrangler.jsonc leaves it out (src/env.d.ts).
      analyticsEngineDatasets: { ANALYTICS: { dataset: "chessfax_test" } },
      // wrangler.jsonc's v3 is the transfer from the old script, which local runs don't read as
      // SQLite-backed: the classes are, since v1 and v2 (README.md "Renaming the Worker").
      durableObjects: {
        GAME: { className: "CorrespondenceGame", useSQLite: true },
        HEARTBEAT: { className: "Heartbeat", useSQLite: true },
        PUBLIC_LOG: { className: "PublicLog", useSQLite: true },
        MATCHMAKER: { className: "Matchmaker", useSQLite: true },
        ADDRESS_KEY: { className: "AddressKey", useSQLite: true },
      },
    },
  });

const RETIRED = "test/v3/retired/**";
// The vector tests run in both projects: each case runs where its relayMajors are the served set.
const VECTORS = "test/v3/vectors.test.ts";

export default defineConfig({
  test: {
    // A rate-limit test may first wait up to 10 s for a fresh limiter window (oneWindow in test/helpers.ts).
    testTimeout: 20_000,
    projects: [
      { extends: true, plugins: [workerd({})], test: { name: "majors-1-2-3", include: ["test/**/*.test.ts"], exclude: [RETIRED] } },
      { extends: true, plugins: [workerd({ SERVED_MAJORS: "1,3" })], test: { name: "majors-1-3", include: [RETIRED, VECTORS] } },
    ],
  },
});
