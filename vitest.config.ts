import { cloudflareTest, readD1Migrations, type D1Migration } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import rating from "./protocol/vectors/rating-v3.4.json" with { type: "json" };

// The note secrets (README.md "The note secrets") are the rating vectors' keys and token key, so a
// vector's notes verify and its tokens come out the same: kid 2 signs, and kid 1 is accepted until a
// day past every test. The seal secret is any 32 bytes.
const b64u = (hex: string) =>
  btoa(String.fromCharCode(...hex.match(/../g)!.map((h) => parseInt(h, 16))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const NOTE_SECRETS = {
  NOTE_SIGNING_KEYS: JSON.stringify(Object.fromEntries(rating.keys.map((k: { kid: number; seed: string }) => [k.kid, b64u(k.seed)]))),
  NOTE_ACCEPTED_KIDS: JSON.stringify({ 2: null, 1: "2099-12-31" }),
  NOTE_TOKEN_KEY: b64u(rating.tokenKey),
  NOTE_SEAL_SECRET: b64u("5e".repeat(32)),
};

// Tests run inside workerd through Miniflare: no Cloudflare account and no network. [bindings] adds
// Worker vars: SERVED_MAJORS runs the same build as a Relay that has retired a major (src/majors.ts).
// FEEDBACK_MIGRATIONS carries migrations/feedback to test/setup.ts, which applies them to FEEDBACK.
const workerd = (bindings: Record<string, string>, migrations: D1Migration[]) =>
  cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      bindings: { ...NOTE_SECRETS, ...bindings, FEEDBACK_MIGRATIONS: migrations },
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
        NOTES: { className: "NoteStore", useSQLite: true },
      },
    },
  });

const RETIRED = "test/v3/retired/**";
// The vector tests run in both projects: each case runs where its relayMajors are the served set.
const VECTORS = "test/v3/vectors.test.ts";

const migrations = await readD1Migrations("./migrations/feedback");

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // A rate-limit test may first wait up to 10 s for a fresh limiter window (oneWindow in test/helpers.ts).
    testTimeout: 20_000,
    projects: [
      { extends: true, plugins: [workerd({}, migrations)], test: { name: "majors-1-2-3", include: ["test/**/*.test.ts"], exclude: [RETIRED] } },
      { extends: true, plugins: [workerd({ SERVED_MAJORS: "1,3" }, migrations)], test: { name: "majors-1-3", include: [RETIRED, VECTORS] } },
    ],
  },
});
