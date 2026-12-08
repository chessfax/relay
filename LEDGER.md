# Ledger

## State (2026-12-06)

- This repository was split from yarosz/light-chess at f981530 (`relay/` with its history), with the
  scripts, workflows, ADRs, rulings and the service's privacy statement moved in. Production runs
  55cff23 from this repository, deployed by hand on 2026-12-06 (README.md "How deploys happen today").
- `protocol/` is chessfax/protocol v2.0.0.
- The Public Log's daily witness: the `log-witness` branch here carries the branch of the same name
  from light-chess (every day witnessed there, unchanged) and continues it.

## IP addresses, phase 1, 2026-12-06 (decision log PV59)

Carried over from yarosz/light-chess draft PR #83. The Relay keys its limits by an HMAC of the
grouped address under a key held only in memory by the `AddressKey` Durable Object
(src/address-key.ts, migration v4); docs/privacy.md says what the Relay and Cloudflare do with
addresses. Not deployed: the statement is true only from the deploy that carries it. The "Remove
visitor IP headers" test was not run: staging (staging.chessfax.com) is on the production zone
chessfax.com, and the setting applies to the whole zone. Phases 2 to 4 are not started.

## Phase 4, reproducible build, 2026-12-06

The one-line difference between a rebuild and the deployed code was a global wrangler (4.24.3,
esbuild 0.25.4) used for the rebuild; the pinned wrangler gives the deployed bytes exactly. `npm run
bundle` prints the bundle's SHA-256 and toolchain; the `relay` workflow prints it on every pull
request and fails if two clean builds differ. `npm run deploy` is the only deploy command: it refuses
a wrangler or esbuild other than the lockfile's, a changed working tree, and a production commit not
on origin/main. Still to come: the daily public check, and Workers Builds (the owner connects it).

## Protocol v3, 2026-12-07 (not deployed)

`protocol/` is chessfax/protocol v3.0.0-rc.1. The Relay serves request majors 1, 2 and 3
(src/majors.ts), every route named once in src/wire.ts; the v3 routes run "Order of checks (v3)"
(src/v3/). A second test project runs the same build with major 2 retired (`SERVED_MAJORS`, tests
only). The page, its samples and `relay-smoke.mjs` read the log through v3; a search is `#q=`, and an
old `?q=` or `?code=` link is moved into the fragment. Order of the migration: this is step 2
(staging only).

Open before production:

- The WAF rules of both zones need the `/v3/log*` exception next to `/v2/log*` (README.md
  "Deploying"), or the page's Check is blocked on a log of more than 60 days.
- docs/privacy.md carries migration-v3.md's text about Cloudflare's record; the maintainer approves
  it and its "Last revised" line. The EU section still says "31 days" where the new text says "at
  least 31 days".
- Ruled 2026-12-07: the `seat_major` point is written by each open Game's midnight alarm only, not
  at the end of a request, so `test/v2/analytics.test.ts` is unchanged; a `/v3/` path with no route
  counts as major `"-"`. Every open Game wakes once a UTC day while counting.
- The live socket's `Sec-WebSocket-Protocol: chessfax.v3` answer is tested through `SELF.fetch`
  only: check a real browser upgrade on staging.
- `scripts/verify-log.mjs` keeps reading `/v2/log` until step 5 (the production deploy).

## Next

- Phase 1 of the address privacy work: the draft PR carried over from light-chess #83.
- The pull requests the release session carries over from light-chess (#81, the web client at /play;
  #74, protocol 2.1).
- Deploys from this repository (Workers Builds) and a public daily check of what runs.
- Protocol v3: ae2e431 passed on staging (2026-12-07): the smoke check, `relay-v3-check.mjs`, the
  bare `?`. An alarm counts as a Durable Object request; an idle `live-ticket` instance forgets its
  key after 10 s (results in #16). Next: the sample client's run of the vectors against staging
  (migration-v3.md step 3), then the items above.
