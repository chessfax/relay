# Ledger

## State (2026-12-06)

- This repository was split from yarosz/light-chess at f981530 (`relay/` with its history), with the
  scripts, workflows, ADRs, rulings and the service's privacy statement moved in. Production runs
  55cff23 from this repository, deployed by hand on 2026-12-06 (README.md "How deploys happen today").
- `protocol/` is chessfax/protocol v2.0.0.
- The Public Log's daily witness: the `log-witness` branch here carries the branch of the same name
  from light-chess (every day witnessed there, unchanged) and continues it.

## Cross-match in Find an opponent, protocol 2.1, 2026-12-07 (ADR 0008)

Merged as #18 (726a439) and deployed to production. A waiting answer of `/v2/match` lists
`waitingTimeControls` (older Tickets only, in offer order: longest wait first, within an hour the
nearest days, then shorter, per the owner's ruling of 2026-12-08; absent when none); `POST /v2/match/switch`
joins the oldest older Ticket at the named Time Control, or answers `409 no_ticket_waiting`.
`/health` says `"protocol": "2.1"`. The v3 stack carries it (below).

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
on origin/main.

## Phase 4, the daily check, 2026-12-07

The `running-check` workflow (README.md "The daily check") is written: three jobs (build with no
secrets, judge with the read-only token from the environment `running-check`, record), 14 steps,
results pass / pass with items not checked / fail / could not check / not configured, every outcome
recorded on the branch `running-check`. Proved against production with recorded API answers on
2026-12-07: "pass, with items not checked" (Logpush jobs), production running 55cff23 as version
7b67875a; and "fail" or "could not check" for a commit not on main, a changed build, a missing
settings field, a second version in the deployment, a route, and a Durable Object of another Worker.
Second review round: nested binding values compared, custom domains must be enabled and the list
complete, the newest version re-read after the download, a cut-short history is "could not check",
a redeploy of the same code between two runs passes, the build hand-over checked by pattern. The
self-test replays real answers, trimmed and with every id, name and address replaced
(`scripts/running-check-fixture.json`). The workflow has never run on GitHub.
Not running yet: the owner creates the token and the environment's two secrets; until then each run
records "not configured" and fails. Workers Builds: the owner's steps are in README.md; not connected.

## Protocol v3, 2026-12-07 (not deployed)

The stack (#13 to #16) has main merged in, with protocol 2.1. The fifth PR (`relay/v3-switch`) adds
`POST /v3/match/switch` and pins `protocol/` to the protocol commit that carries the switch into v3.0
(now `v3.0.0`, which adds "Rate limits are approximate": a rate-limit vector expects the `429` by
request limit + 3, and this Relay's vector test still expects it on limit + 1 in workerd). A switch pairs with the default pin, like every pairing; a 2.1
answer on `/v2/` gains only what v3.0 adds everywhere (`v` in a matched answer, majors `[1, 2, 3]`).
The Relay serves request majors 1, 2 and 3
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

## Rules conformance, 2026-12-06 and 2026-12-07

Branch `test/rules-conformance`. `scripts/rules-conformance.mjs` holds the page's chess rules
(`public/chess.js`) to chessfax/protocol's rules vectors: perft, legal Moves with SAN, Results,
whole Games with the SAN, FEN and digest after every Move, and the refusals. It checks
`protocol/vectors/manifest.json` first. CI runs it. It skips only what the page cannot compute (the
time rule, Game Events other than Moves, FENs it never reads), and fails if those skips change in
reason or number.

`replay` takes an optional start Position and refuses a Move once the Game has a Result. Such a
Game's page shows "Move N (uci) is not legal here".

`scripts/rules-mutations.mjs` plants 22 single-line bugs in a copy of chess.js; the vectors catch all
22. It takes about six minutes and is not in CI.

`protocol/` is the tree of chessfax/protocol PR 3 on top of v2.1.0, which is not merged or tagged
yet. `PROTOCOL_VERSION` names the proposed tag `v2.1.1` and that PR's head commit, so
`scripts/protocol-check.sh` fails until the coordinator tags it.
If PR 3 is the next merge on chessfax/protocol main, the tag holds these files byte for byte and only
the commit in `PROTOCOL_VERSION` may change. If anything else lands there first (PR 5, v3.0.0-rc.2,
or PR 1), `protocol/` is copied again from the tagged commit.

## Next

- Phase 1 of the address privacy work: the draft PR carried over from light-chess #83.
- The pull requests the release session carries over from light-chess (#81, the web client at /play;
  #74, protocol 2.1).
- Deploys from this repository (Workers Builds) and a public daily check of what runs.
- Protocol v3: ae2e431 passed on staging (2026-12-07): the smoke check, `relay-v3-check.mjs`, the
  bare `?`. An alarm counts as a Durable Object request; an idle `live-ticket` instance forgets its
  key after 10 s (results in #16). Next: the sample client's run of the vectors against staging
  (migration-v3.md step 3), then the items above.
