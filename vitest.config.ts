import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Tests run inside workerd through Miniflare: no Cloudflare account and no network.
export default defineConfig({
  // The tests bind ANALYTICS themselves while wrangler.jsonc leaves it out (src/env.d.ts).
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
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
    }),
  ],
  // A rate-limit test may first wait up to 10 s for a fresh limiter window (oneWindow in test/helpers.ts).
  test: { testTimeout: 20_000 },
});
