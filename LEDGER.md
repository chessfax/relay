# Ledger

## State (2026-12-06)

- This repository was split from yarosz/light-chess at f981530 (`relay/` with its history), with the
  scripts, workflows, ADRs, rulings and the service's privacy statement moved in. Production runs
  55cff23 from this repository, deployed by hand on 2026-12-06 (README.md "How deploys happen today").
- `protocol/` is chessfax/protocol v3.0.0 (since #22, 2026-12-08); the referee PR moves it to
  v3.1.0-rc.2, and the Contacts PR (branch `contacts/dh`) to v3.2.0-rc.1.
- The Public Log's daily witness: the `log-witness` branch here carries the branch of the same name
  from light-chess (every day witnessed there, unchanged) and continues it.

## The replay's Move list, pieces and glide, 2026-12-12 (decision log PV102)

Branch `page-move-list-glide`, not merged, not deployed. The Move list scrolls natively and a tap
goes to a Move; only the board steps. The pieces come from the sprite placed in the page once
(Safari blanked them at a fast scroll while revalidating `pieces.svg`). A one-ply step glides its
piece(s) for 120 ms (`parts.js` `glides`). `board.js` only adds `data-sq` to each piece; relay#17
also edits `boardSvg` and merges cleanly with it. Tests: `scripts/relay-page-test.mjs` "a step
glides the piece moved", "(browser) one way through time", "(browser) the replay draws its pieces
from the sprite in the page", "(browser) a single step glides its piece".

## Matchmaking reads, 2026-12-11 (decision log PV85)

PR #50, approved by the owner after the privacy review (PV85 as written); on production since
2026-12-13 (7d08469, below). The three `match_*`
events carry the Time Control word in blob2, and a new `ticket_ended` point counts each Ticket once
when it stops waiting: Time Control word, outcome, wait bucket (README.md "Matchmaking (PV85)").
Tests: `test/v2/analytics.test.ts` "matchmaking points (PV85)".

## A judged Game lost on time enters the Public Log at its close, 2026-12-11 (decision log PV86)

PR #51 merged (f2c1c88); on staging from `staging/main-play`, and on production since 2026-12-13. Option B: the entry is sent at the close with
the time rule's Result (`meta.timeRule`); `ended.result` and `timeResult` stay as PV36 has them, so
Chess needs no change. `protocol/` is chessfax/protocol v3.6.0-rc.1 (984691b, from #17, text only).
Production, 2026-12-13: on the owner's word, conditional on staging, which passed. The 1-day staging
Game 16eb89fa lost on time; at 00:14Z its entry read from the sealed 2026-12-12 staging log with
ending "time" and result "1-0", while the Game's view kept `ended` without a result (PV36). Then
`npm run deploy -- production` deployed main 7d08469 (#51 and #50) at 00:15Z as version 6005b0bc;
the deploy guard passed. After it, /health names 7d08469 and 3.6, GET /v3/note/keys lists kid 1 as
before, a sealed day of the Public Log and its first Game read byte for byte as before, relay-smoke
(production mode, no --full) passed and running-check passed. Rollback target: 92153aa. #50's
match points: none yet at 00:3xZ (no Tickets opened); the read is still to repeat.
f89f571 (#52, page only, PV102) deployed 2026-12-13 ~03:05Z, version ab98757d, same checks passed;
rollback 7d08469.

## A cancelled Game, protocol 3.5, 2026-12-09 (decision log PV81)

Draft PR on `feat/cancel-game`, stacked on the rating note's PR (#38), not deployed. `POST /v3/games/cancel`
ends a started Game before White's first Move with no Result; the Game's Durable Object keeps only a
tombstone, answers `404 game_not_found` with `cancelled: true` for 30 days, and writes `unrated` for
each token. Rated Games: only Black, from `opensAt`. `protocol/` is chessfax/protocol v3.5.0-rc.1
(f66c192). Tests: `test/v3/cancel-vectors.test.ts` replays `protocol/vectors/cancel-v3.5.json` at its
own Relay times (a faked Date); `test/v3/cancel.test.ts` sends a cancel and White's first Move at once.
`relay-smoke.mjs --full` cancels a v3 Game on a Relay of 3.5 or later. Lands after #38.

## The rating note, protocol 3.4, 2026-12-09 (decision log PV74)

Draft PR, not deployed. `protocol/` is chessfax/protocol v3.4.0-rc.2 (c0f4cf4, tagged;
`scripts/protocol-check.sh` passes). A Find an opponent Ticket may be opened with `"note"` (a note or `"new"`); the store of notes
(`src/notes/store.ts`, the Durable Object `NoteStore`, migration v5) holds it, the Matchmaker opens
the Ticket with its token, and the store records the use; `POST /v3/note/settle`, `POST
/v3/note/renew` and `GET /v3/note/keys` are new; `/health` says 3.4. The Matchmaker keeps a noted
Ticket's token and numbers sealed and writes `unrated` for a Ticket that ends unpaired (its alarm
fires at the next expiry); the Game keeps both Seats' and, at its close, decides rated, score and
conduct and writes both results. Tests: `test/v3/note-vectors.test.ts` replays
`protocol/vectors/rating-v3.4.json` (the scenarios on the store and real Matchmakers with the
vectors' days injected), `test/v3/notes.test.ts` plays rated Games end to end. `node
scripts/note-play.mjs` plays one against `npm run dev`.
Before production: the four note secrets on each Worker (README.md "The note secrets"), the
privacy statement's text on ratings (chessfax/relay#33: what a note reveals, the 30-day settle window
and the 211 days results are kept), a final v3.4 tag, and a staging run with the sample client.
Production, 2026-12-09: the owner ran mint-note-secrets.sh production (kid 1, public key
NHP-zbp8NXyUFjtmA4E_fYbR3EN12WSo3HCFcxpB3CQ), then `npm run deploy -- production` deployed 92153aa
(protocol 3.5, with Cancel game) as version 951f530e. The deploy guard passed: its secret list
found all four note secrets, it printed no refusal, and wrangler deployed. Its refusal on production
stays untested outside the self-test (both Workers now have the secrets). After the deploy,
/health names 92153aa and 3.5, GET /v3/note/keys lists kid 1 with that key, and a sealed day of the
Public Log and its first Game read byte for byte as before. Rollback target: 0ba1310.
Still before Chess ships ratings: the privacy text (#33) and the final v3.4 tag.

## The Public Log page: time by scroll, Captured Pieces, names, 2026-12-08

Draft PR #39, not deployed. The slider is gone: a wheel, a trackpad or a finger on the board or the
Move list steps the Moves, and the board is a focusable `role="slider"`. The Captured Pieces row
follows the Tool's DESIGN.md. Names wrap in full. Search matches opening and famous Game names. The
panel describes the referee (PV67) and Contact keys (PV70), so it ships with or after their deploy.

## Beta feedback, 2026-12-09 (decision log PV78)

Merged as relay #40 and deployed on 2026-12-09. Production runs commit 0ba1310 with the D1 database
`chessfax-feedback`. Staging has carried Beta feedback since 2026-12-09, with
`chessfax-feedback-staging`. Both databases are migrated to `0001_feedback.sql`. `POST /v3/feedback`
(docs/feedback.md; not a protocol route) stores the message, version, beta features and UTC day in
the D1 database `chessfax-feedback` (binding `FEEDBACK`, tables in `migrations/feedback`), behind
the per-minute limiters `FEEDBACK_LIMITER` and `FEEDBACK_WIDE_LIMITER` (1011/1012, staging
2011/2012) and daily budgets in the same database. The daily cron deletes rows past 90 days. The
owner reads it with `scripts/read-feedback.mjs`. The privacy page's Beta feedback section is on main
(relay #41). A later migration in `migrations/feedback` is applied with `wrangler d1 migrations
apply ... --remote` per environment before the deploy that needs it (docs/feedback.md "Deploying
it").

## The v3 log cache keyed by host, 2026-12-09

The Workers Cache API is shared by every Worker of the account, and `src/log-cache.ts` keyed a v3
log read only by community and fields, so chessfax-staging and chessfax filled the same entry:
on 2026-12-09 `POST /v3/log/day` on chessfax.com answered staging's record of 2026-12-08 (16
entries, another chain), and `verify-log.mjs` and the page's Check failed there. The `/v2/log`
reads and the stored log were right throughout. The key now carries the request's host.

## Error words and client words in the counts, 2026-12-08 (decision log PV64)

Each request point gains blob4, the error word (the protocol's error code, `other` or `-`), and blob5,
the client word (`chess-<x.y.z>`, `chess-unversioned` or `other`); refusal points (index `refusal`)
count a sync answer's `ok:false` Games and live error frames in the same columns. README.md
"Analytics Engine" has the columns and the query for errors by code by version. docs/privacy.md is
unchanged. Not deployed; the staging check (a counted error code and a client word in
`chessfax_staging`) waits on the owner. The Tool sends `Chess/<version>` from its next release
(yarosz/light-chess, a separate pull request).

## The rules from chessfax/protocol, 2026-12-08 (decision log PV71)

Draft PR. The referee imports `protocol/rules/chess.js` (MIT); `public/chess.js` is its byte copy for
the page, held equal by `scripts/protocol-check.sh`. The vector runner and the mutation script moved
to chessfax/protocol, whose CI also replays random Games from python-chess through the rules (200 per
change, 20,000 nightly). `PROTOCOL_VERSION` is chessfax/protocol v3.2.0-rc.2 (e556c8e), the first
tag with `rules/`.

## Contacts by Diffie-Hellman, protocol 3.2, 2026-12-08 (PV70)

Draft PR, not deployed. A `contactOffer` may carry `contactKey` (a P-256 public key, form checked
only) in place of `contact`; reads, sync and live pushes carry it until both Seats' reads' `since`
pass it, then `contactForgotten`. Storage: `contact` holds either value, the new `contact_field`
column says which (added to older Games' tables by the Game's constructor), and `heldSeq` in the
Game's meta keeps each Seat's highest `since`. `/health` says 3.2. Tests: `test/v3/contact-keys.test.ts`
replays `protocol/vectors/contacts-v3.2.json` on `/v2/` and `/v3/` for pins 2.0 and 3.0. Time per
append inside the Game (`test/v3/contact-key-cpu.test.ts`): p99 at most 0.24 ms over 5 runs.
Before production: the privacy statement's text on Contacts (another PR), and the referee's deploy.

## The referee, protocol 3.1, 2026-12-08 (PV67, amends ADR 0002)

Draft PR, not deployed. Every append is judged by the rules module of the Game's kind (`src/rules/`,
chess = `public/chess.js`) after 3.0's checks: `422 illegal_move`, `wrong_result`, `wrong_hash`. The
rules state is stored per Game (`rules` table); a Game with none is rebuilt from at most 150 Moves,
else not judged; a module that throws fails open. CPU in workerd (`test/rules/cpu.test.ts`): p99
0.18 ms per append, about 7 ms for a 150-Move rebuild. Before production: a staging run with the
Tool and the sample client, and the coordinator's call on a count-only shadow period (not built).

## Opening names and famous Games, 2026-12-08 (decision log PV61)

The page names openings from Lichess's chess-openings list (CC0, pinned; `scripts/openings.mjs`),
looked up by Position, and labels a Log Entry that replays a famous Game whole (`public/famous.json`,
12 Games, each with two or more sources). A Log Entry that follows a famous Game past its opening
theory and leaves it reads "Follows the Opera Game to 12…Rd8" (PV63: at least 2 Moves
past the famous Game's exit from the list and 10 Moves in all; famous rows in gold, follows muted). `?sample=follows` shows it.

## Staging behind Cloudflare Access, 2026-12-08 (decision log PV62)

Scripts send an Access service token to staging only
(`scripts/staging-access.mjs`); `env.staging` has `workers_dev: false`; the sample switch keys on
staging.chessfax.com. In the account (2026-12-08): the Access application "ChessFax staging" on staging.chessfax.com,
the policies "chessfax-staging owner" (one-time PIN) and "chessfax-staging machines" (Service Auth),
and the service token "chessfax-staging-machines" (1 year). With this merged, main
deploys to staging as it is; before it, a staging deploy had to carry `workers_dev: false` by hand.
The relay workflow needs the repository secrets `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`
before a tagged deploy's staging check can pass.

## Cross-match in Find an opponent, protocol 2.1, 2026-12-07 (ADR 0008)

Merged as #18 (726a439) and deployed to production. A waiting answer of `/v2/match` lists
`waitingTimeControls` (older Tickets only, in offer order: longest wait first, within an hour the
nearest days, then shorter, per the owner's ruling of 2026-12-08; absent when none); `POST /v2/match/switch`
joins the oldest older Ticket at the named Time Control, or answers `409 no_ticket_waiting`.
`/health` says `"protocol": "2.1"`. The v3 stack carries it (below).

## The web client at /play, hidden, on protocol v3, 2026-12-09 (decision log PV60; draft PR)

Carried over from yarosz/light-chess draft PR #81 on protocol v2, then ported to v3 as main's Worker
speaks it (protocol/migration-v3.md "The web client"). `public/play/`: every request through `/v3/`
from one route table, ids in the body, appends with the Game's pin; the referee's `422` rolled back;
a `contactOffer` with `contactKey` or `contactForgotten` accepted; routes in the fragment; the live
socket for the Game on screen, with polling as the fallback. Its rules
are `public/chess.js` (protocol/'s copy) and `public/play/rules.js`. README.md "The web client". Not
deployed anywhere: checked against a local `wrangler dev` only (`scripts/play-games.mjs --web`).
Waiting on the owner: the choices in PV60 (the live socket with polling, `localStorage`, one rules
module, Find an opponent left out, the notice, how it stays hidden) and the privacy paragraph to add before any announcement.
Its board draws its pieces from the sprite placed in the page once, as the Log page does since PV102
(`board.js` `spriteInPage`, shared); Safari blanked them on each redraw while revalidating
`pieces.svg`. Test: `scripts/relay-play-test.mjs` "(browser) the board draws its pieces from the sprite
in the page", in headless Chrome through `scripts/chrome-drive.mjs` (shared with the page's tests).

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

2026-12-08: the secrets exist and the workflow runs. The first two runs failed step 12 on the
legitimate deploy of 726a439 (made while the check had no token), and recorded "could not check"
instead: GitHub runs a `shell: bash` step with `-e`, so the judge step stopped when the checker
exited 1 and wrote no record. Now the judge step runs with `+e`, and step 12 counts a past version
as verified when its code equals a clean build of the main commit its `RELAY_COMMIT` names: a new
`history` job (read-only token) lists those commits, and the `build` job (no secrets) builds up to 6.
A record carries a verified version only when step 12 passed or was not checked, so a run never
skips a deployment that an earlier run could not check.

2026-12-10: runs from 15:55Z fail step 6 on one item: production's four note secrets run as
`secret_text` bindings that wrangler.jsonc did not declare. wrangler.jsonc now lists their names as
`secrets.required` (top level and `env.staging`), and step 6 expects them. Step 6 takes the secret
names from the checker's own wrangler.jsonc on main, and every other binding from the deployed
commit's: secrets are installed out of band, so which ones must exist is main's policy. The check
passes once this is on main, with no deploy. A deploy of a commit with the list also sends the four
as `inherit` bindings, so wrangler refuses it if the Worker lacks one.

## Protocol v3, 2026-12-07 and 2026-12-08 (merged, not deployed to production)

The stack (#13 to #16, then #21 with `POST /v3/match/switch`) is merged to main as 88c0f87, with
protocol 2.1 carried into v3. `protocol/` is `v3.0.0` (#22), which adds "Rate limits are approximate":
a rate-limit vector expects the `429` by request limit + 3, and this Relay's vector test still
expects it on limit + 1 in workerd. A switch pairs with the default pin, like every pairing; a 2.1
answer on `/v2/` gains only what v3.0 adds everywhere (`v` in a matched answer, majors `[1, 2, 3]`).
The Relay serves request majors 1, 2 and 3
(src/majors.ts), every route named once in src/wire.ts; the v3 routes run "Order of checks (v3)"
(src/v3/). A second test project runs the same build with major 2 retired (`SERVED_MAJORS`, tests
only). The page, its samples and `relay-smoke.mjs` read the log through v3; a search is `#q=`, and an
old `?q=` or `?code=` link is moved into the fragment. Migration steps 2 to 4 are done: main
88c0f87 (with page/famous-follows) passed on staging on 2026-12-08 (relay-smoke, `relay-v3-check.mjs`,
a curl of the bare `?`, and a replay of every rc.3 vector that a Relay serving majors 1 to 3 can
take: 67 pass, and the two rate-limit cases that failed led to v3.0.0's approximate limits), and
protocol v3.0.0 is tagged. Staging was restored to page/famous-follows (8d75c47). Step 5, the
production deploy, waits on the owner, the WAF exception first.

Open before production:

- Done 2026-12-08: both zones' WAF rate-limiting rules exclude `/v3/log*` next to `/v2/log*`.
- docs/privacy.md carries migration-v3.md's text about Cloudflare's record; the maintainer approves
  it and its "Last revised" line. The EU section still says "31 days" where the new text says "at
  least 31 days".
- Ruled 2026-12-07: the `seat_major` point is written by each open Game's midnight alarm only, not
  at the end of a request, so `test/v2/analytics.test.ts` is unchanged; a `/v3/` path with no route
  counts as major `"-"`. Every open Game wakes once a UTC day while counting.
- The live socket's `Sec-WebSocket-Protocol: chessfax.v3` answer has been checked on staging with
  Node's WebSocket (`relay-v3-check.mjs`), not yet with a real browser.
- Done 2026-12-08: production serves v3 (9a60b5b, `/health` protocol 3.0, majors [1, 2, 3]; the Public Log byte-identical before and after); `scripts/verify-log.mjs`, and so the log-witness workflow, reads `GET /v3/log` and `POST /v3/log/day`.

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

The rules vectors came with chessfax/protocol PR 3 (tagged `v2.1.1`) and are in every tag since,
`v3.0.0` included.

## Next

- Phase 1 of the address privacy work: the draft PR carried over from light-chess #83.
- The pull requests the release session carries over from light-chess (#81, the web client at /play;
  #74, protocol 2.1).
- Deploys from this repository (Workers Builds) and a public daily check of what runs.
- Protocol v3: the production deploy (migration-v3.md step 5), by the owner, after the WAF exception
  and the other items under "Open before production". An alarm counts as a Durable Object request;
  an idle `live-ticket` instance forgets its key after 10 s (results in #16).
