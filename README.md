# ChessFax relay

ChessFax, at https://chessfax.com: the server for Correspondence Games (ADR 0002), a Cloudflare
Worker (`chessfax`) that routes each Game to its
own SQLite-backed Durable Object. It keeps each Game's Game Events in order, stamps them with its
own time, and passes them between the two Seats. From protocol 3.1 it also judges each entry before
the other Seat sees it, by calling a rules module it does not contain (chessfax/protocol's `rules/chess.js`, PV67,
PV71). The wire protocol, and the
contract the Kotlin client implements, is [`protocol/protocol.md`](protocol/protocol.md), a pinned copy of
[chessfax/protocol](https://github.com/chessfax/protocol).

It serves three majors. v1 is the protocol of Chess 0.6.x and stays exactly as it was. v2 adds a typed
Time Control, losing on time without a claim (the Relay decides when a Deadline has passed, with
Outage Grace from a Heartbeat, and a phone then supplies the Result with `timeResult`), `result` and
`ended`, Find an opponent, Contacts, and the Public Log of finished v2 Games. A Game closed by time
that the referee judges enters the Public Log at the close with the time rule's Result (PV86); one it
does not judge enters it once a `timeResult` is stored, or 3 days after the close with the projected
Result (PV37). Each Game is pinned to the major it was created with. v3 changes the requests, not the Game:
fixed paths with every id in the body, a one-use ticket for the live socket, and the Public Log read
by `POST`, so the path of a v3 request names no Game. A v3 request acts on a Game of any pin, and a
Game keeps its pin (protocol.md "Versions in v3").

| File | What it holds |
|---|---|
| `src/index.ts` | The Worker: routing, hashing secrets, the rate limits, the batched sync, the page, the two crons. |
| `src/community.ts` | Which community a request is in (`community(url)`: the Commons for every host today), each community's PublicLog and Matchmaker names, and the names no tenant may take. |
| `src/limits.ts` | How an address is grouped for the rate limits (an IPv4 address, or an IPv6 /64 and /48) and the plain-HTTP refusal. |
| `src/address-key.ts` | `AddressKey`, a singleton Durable Object holding a random key in memory only (never in storage), and `clientKeys`, the one reader of `CF-Connecting-IP`: a request's limit keys, HMACs of its grouped address under that key. |
| `src/game.ts` | `CorrespondenceGame`, one Durable Object per Game: Seats, invite, log, alarm, presence; on v2 the Deadline, `ended` and sending the finished Game to the Public Log. |
| `src/heartbeat.ts` | `Heartbeat`, a singleton Durable Object: the beats and Outage Grace (`extensionOf`). |
| `src/log.ts` | `PublicLog`, one Durable Object per community (the Commons' is named `log-2`, ADR 0007): Log Entries, canonical JSON, sealing with a Merkle root per day, the day chain, one entry with its inclusion proof. |
| `src/matchmaker.ts` | `Matchmaker`, one Durable Object per community (the Commons' is named `matchmaker`): Tickets, pairing, the per-source daily counts. |
| `src/analytics.ts` | The Analytics Engine data points. |
| `src/protocol.ts` | Constants, shapes, validation and error codes from the protocol. |
| `src/secrets.ts` | Seat secrets, join tokens and Invite Codes. |
| `src/page.ts` | The page's response headers (`PAGE_HEADERS`). |
| `public/` | The public page, served as Workers static assets (`GET /`), and `_headers`, which gives every file the page's headers. |
| `public/chess.js` | A byte copy of `protocol/rules/chess.js`, the rules the referee runs (PV71), for the Log page and the web client. `scripts/protocol-check.sh` fails if the two differ. |
| `public/play/` | The web client at `/play`, hidden (decision log PV60; see "The web client"). |
| `public/play/rules.js` | What the web client needs beyond `chess.js`, built on its exports: UCI, a Move played by `replay`'s strict reader, the digest through Web Crypto, the automatic end and its Result. |
| `public/merkle.js` | A Log Day's Merkle root and inclusion proofs (RFC 6962), the one copy that the page, `src/log.ts` and `scripts/verify-log.mjs` import (`tsconfig.json` sets `allowJs` for it). |
| `public/favicon.ico` | The page's icon, the header's mark at 32x32, written by `scripts/relay-favicon.py` (`--check` in CI). |
| `scripts/relay-v3-check.mjs` | Checks a Relay that serves v3: a Game through `/v3/`, the live socket, v2 and v3 clients on one Game, the log reads. Refuses production. `--ticket-idle 5,30` tries an unused ticket after each wait. |
| `scripts/board.mjs` | The small board both scripts use to hash a position after each Move. |
| `scripts/play-games.mjs` | Plays real v2 Games end to end against a Relay (see below); with `--web`, the web client plays one Seat through `/v3/`. |
| `scripts/relay-play-test.mjs` | The web client's tests, with no browser: its rules and `GameLog` on protocol/'s vectors, the client against a fake v3 Relay, its URLs, that it stays hidden, and that `src/` never imports it (see "The web client"). |
| `scripts/dev-config.mjs` | Writes the config `npm run dev` runs (see "Renaming the Worker"). |
| `test/` | Vitest suites that run inside workerd through `@cloudflare/vitest-pool-workers`: the v1 suites at the top, one v2 suite per section in `test/v2/`. |
| `wrangler.jsonc` | The Worker, its Durable Objects and migrations, crons, rate limits, and `env.staging`. |
| `worker-configuration.d.ts` | `Env`, generated by `npm run types` from `wrangler.jsonc`. |

## Its own repository

ChessFax stands alone (decision log PV42). Chess for the Light Phone III
([yarosz/light-chess](https://github.com/yarosz/light-chess)) is its first client; any client that
passes the vectors in [chessfax/protocol](https://github.com/chessfax/protocol) can play at
https://chessfax.com.

This repository began as `relay/` in yarosz/light-chess. Its history came with it (`git subtree
split`, at light-chess f981530); the scripts, workflows, ADRs and rulings that moved in with it have
their earlier history there. Commits named by `RELAY_COMMIT` before the move, such as the one
production runs on 2026-12-06, are light-chess commits.

`protocol/` is a copy of chessfax/protocol at the tag in `PROTOCOL_VERSION`. The tests and the page's
tests read the vectors from it, and `scripts/protocol-check.sh` (in CI) fails if it differs from the
tag. To move to a new protocol version, tag it in chessfax/protocol, copy that tag's files here and
change `PROTOCOL_VERSION` in one commit.

A community has its own Public Log (its day chain) and its own Matchmaker pool. The Commons is the
default community, at https://chessfax.com. A tenant would be a group with its own log, day chain
and pool at `<name>.chessfax.com`. No tenant exists today: `community(url)` in `src/community.ts`
returns the Commons for every host. The Commons keeps its Matchmaker's Durable Object name,
`matchmaker`, so no stored data moves; its Public Log is `log-2`, since the log restarted with
Merkle day records (ADR 0007). The first log, `log`, held no entries and is retired. The Heartbeat
is one for all communities.
Every Game is in the Commons; a Game in a tenant would keep its community with it and publish to
that community's log.

No tenant may be named play, www, api, staging, status, admin, mail, docs, help, blog, dev, test,
app, cdn, assets, log, relay or light (Light has given no permission for its name), or any name
starting with "chessfax". The list is `RESERVED_NAMES` in `src/community.ts`, with a test. The web
client lives at https://chessfax.com/play, on the same origin as the API, so it needs no CORS;
play.chessfax.com may later redirect there.

## The web client

`public/play/` is a browser client for Correspondence Games over protocol v3, a client beside the
Tool and the Playdate client (decision log PV60). It is **hidden**: nothing links to it, the page carries
`<meta name="robots" content="noindex, nofollow">`, `_headers` sends `X-Robots-Tag: noindex, nofollow`
on `/play` and `/play/*`, and `robots.txt` doesn't exist (a `Disallow` would publish the path and stop
crawlers from reading the `noindex`). It is not announced.

It does what the protocol asks of a phone: Share or enter a code, Moves, "Send and offer draw", draw
answers, resign, the Result of a Game lost on time sent as a `timeResult`, rematches, and the Log code
at the end. Find an opponent and Contacts are not in it. A phone's `contactOffer` is accepted and
ignored, whether it carries `contact`, `contactKey` or `contactForgotten`.

- `play/game-log.js` checks every entry as the Tool's `GameLog` does: legal Move, digest, `end` and
  `result`, the draw and rematch rules, the time loss with the lone-king rule. Any refusal stops the
  Game as Out of sync. The rules are `chess.js` and `play/rules.js`.
- `play/client.js` speaks protocol v3 with no DOM. Its requests are one table, `ROUTES`: every request
  goes through `/v3/`, with its ids in the JSON body and never a query string. Every read is
  `POST /v3/sync` (up to 5 Games at once) and every append `POST /v3/events`, carrying the Game's pin
  in `v`. Each chosen Seat secret is saved before its request (W9), each Game has one pending queue
  (C8), and every action and poll runs through `Client.run`, one at a time, as the Tool's `locked`
  does. An entry the referee refuses (`422`) is rolled back at once and never resent, and the page
  says ChessFax refused it.
- `play/live.js` holds the live socket of the Game on screen while the page is visible: a ticket from
  `POST /v3/live/ticket`, then `GET /v3/live` offering `chessfax.v3` and `ticket.<ticket>`. It reads the
  Game through `POST /v3/sync` when the socket opens and after each pushed entry, and shows "Live" from
  presence. It follows protocol.md's close rules: no reconnect after `4001` until the player opens the
  Game again, one new ticket at once after a failed open and then a read and a wait of 5 s doubling to
  60 s, and after any other close a read and a new ticket.
- `play/play.js` draws the page. Polling is the complete fallback: it reads the Game every 10 seconds
  while visible (every minute while the socket is open) and every 2 minutes while hidden.
- Its routes are in the URL's fragment: `/play/#g/<gameId>` for a Game of this browser, and
  `/play/#invite=ABCD-EFGH`, the link a player can send with an Invite Code, which fills the code in.
  No id goes in a path or a query string (protocol.md "The page's own URLs").
- Games and Seat secrets are kept in `localStorage` under `chessfax-play`. Clearing site data loses them,
  with no recovery (E6).

Tests: `node scripts/relay-play-test.mjs` checks `play/rules.js` on the Games and Log code vectors,
`GameLog` against the referee's vectors, the client against a fake v3 Relay (each request it sends must
be a method and path of `protocol/vectors/requests-v3.json`, with no query string and the right `v`),
the live socket's ticket, subprotocols and close rules with a fake WebSocket, the page's URLs, that
the page stays hidden, and that `src/` never imports `public/chess.js`,
`public/board.js` or `public/play/`. `node scripts/play-games.mjs --web http://127.0.0.1:8787` runs the web
client's own module against a local Relay for seven Games, the last over its live socket (Node 22's
`WebSocket`). Both run in the `relay` workflow. For a
two-player Game in a browser, open `http://127.0.0.1:8787/play/` and `http://localhost:8787/play/`.
They are two origins, so each has its own `localStorage`.

## Local development

Needs Node 22 or later (wrangler 4 refuses older versions) and npm. No Cloudflare account.

```sh
npm ci
npm test            # tests in workerd, fully local
npm run typecheck
npm run dev         # http://localhost:8787, local Durable Objects under .wrangler/state
```

`npm run dev` runs `.wrangler/wrangler.dev.json`, which `scripts/dev-config.mjs` writes from
`wrangler.jsonc` with its migrations replaced by one that creates every bound class:
locally there is no old script to transfer from, and wrangler doesn't read transferred classes as
SQLite-backed. `vitest.config.ts` says the same for the tests (`useSQLite`).

The note secrets ("The note secrets" below) come, for `npm run dev`, from `.wrangler/.dev.vars`,
which `scripts/dev-config.mjs` writes with fixed values derived from public labels, and for the
tests from `vitest.config.ts`, which uses the keys and token key of
`protocol/vectors/rating-v3.4.json` so the vectors' notes verify. Neither protects anything.
`node scripts/note-play.mjs` plays one rated Game against `npm run dev` (two Tickets opened with
`"note": "new"`, Fool's mate, both notes settled) and prints the two new notes.

`npm run check` runs the typecheck, the tests, and `wrangler deploy --dry-run` for production and for
staging, which bundles the Worker without contacting Cloudflare. Run `npm run types` after changing a
binding in `wrangler.jsonc`.

`wrangler dev` runs no cron by itself. Start it with `--test-scheduled` and trigger them by hand:

```sh
npm run dev -- --port 8787 --ip 127.0.0.1 --test-scheduled
curl 'http://127.0.0.1:8787/__scheduled?cron=*/5+*+*+*+*'   # a beat; the first one opens the Public Log
curl 'http://127.0.0.1:8787/__scheduled?cron=5+0+*+*+*'     # seal up to yesterday, write the Matchmaker summary
```

Tests move clocks by rewriting a Game's stored metadata (`patchMeta` in `test/helpers.ts`, `age` in
`test/v2/helpers.ts`), set the Heartbeat's beats directly, call the crons' handler with a chosen
`scheduledTime`, and fire alarms with `runDurableObjectAlarm`, so nothing waits for real time.
Analytics Engine writes are asserted by spying on the binding. What they can't show: real cron
timing, a real Analytics Engine dataset (Miniflare accepts and drops writes), and the
`run_worker_first` routing of the deployed assets (`SELF` always runs the Worker, and the page tests
stand in a fake `ASSETS`; `scripts/relay-smoke.mjs` checks the deployed routing). The page test does
check that `public/_headers` matches `src/page.ts` and that both environments keep the same
`run_worker_first` patterns. Local Miniflare emulates
the rate-limiting binding, so the per-address limits are tested too. What the tests can't show: the
production limiter is per Cloudflare location and eventually consistent, so its real limit is
approximate, and hibernation eviction of an idle Durable Object with open sockets is not exercised
(attachments are, since presence reads them).

## The page's files: assets first

`wrangler.jsonc` sets `assets.run_worker_first` to `["/health", "/v*"]` (`*` matches across `/`),
in both environments. A request for a file in `public/` is served by Workers Static Assets without
running the Worker: it costs nothing and does not count toward the Workers Free plan's 100,000
requests a day, so one page view costs only the Worker requests of the page's own API calls (it
reads `/health` and `GET /v3/log`, and a day's `POST /v3/log/day`) and the browser's `/favicon.ico`, not
one per file. `/health` and every
`/v<n>/` path run the Worker first, so no file can shadow the API, and a path with no file falls
through to the Worker, which answers `not_found` JSON.

Because a file never reaches the Worker:

- Its headers come from `public/_headers` (the page's `Content-Security-Policy`, `X-Frame-Options:
  DENY`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security: max-age=31536000` with no
  `includeSubDomains` and no `preload`; the yarosz.com zone's own Cloudflare HSTS setting, with
  `includeSubDomains`, also applies to chess-relay.yarosz.com and is not in this repo), which Workers
  reads and never serves. `page()` in
  `src/index.ts` still sets the same headers (`src/page.ts`) on a file request that does reach the
  Worker, and a test keeps the two equal.
- Plain HTTP to a file never reaches the Worker: the 426 (L3) holds for every path that runs the
  Worker, which is every API path and any path with no file. A file carries no secret, and since
  2026-12-05 a Cloudflare redirect rule on each zone (dashboard, Rules, both `chessfax.com` and
  `yarosz.com`; not in this repo) sends plain HTTP for a page path to https with a 301. The rule
  leaves `/v*` and `/health` alone, so an API path over plain HTTP still gets the Worker's 426, which
  `relay-smoke.mjs` checks.
- Analytics Engine counts almost no `page` requests: the route only counts a file the Worker serves.
- A request other than GET or HEAD to a file (`POST /`, `POST /page.js`) is answered by the assets
  with `405` and an empty body (with the page's headers), not by the Worker's `404 not_found` JSON.
  To a path with no file it is still the Worker's `not_found`.
- The browser's `/favicon.ico` has no file, so it still runs the Worker (`404 not_found`).

## Opening names and famous Games

The page names each Game's opening from Lichess's chess-openings list (CC0), by the last Position of
the Game the list names, whatever the Move order (decision log PV61). `public/openings.json` holds the
list's Positions and names, built by `node scripts/openings.mjs` from the commit pinned in that script;
`--check` (run by the `relay` workflow) rebuilds it and compares. To take a newer list, change the
commit, rebuild and review the changed names. `public/famous.json` holds the famous Games: a Game whose
Moves are one of them whole, ended the same way, is labelled with it. Add one only with at least two
published sources that agree with its score Move for Move. Both files are read with the first Log Day
the page shows (about 95 KB compressed for the list).

## Sample data on the page

`?sample` shows the page over sample data instead of the Relay's log: `?sample` alone is the full
sample (70 days, 107 Games), `?sample=short` three days, `?sample=empty` a log with no day sealed,
`?sample=lone-king` one day with one Game. Those four are `public/sample/<name>.json`, written from
the page tests' fixtures by `node scripts/relay-page-test.mjs --samples` (CI runs it with `--check`,
so they can't drift from the fixtures). `?sample=huge` is a stress sample built in the browser from
a fixed seed (`public/sample.js`): 730 sealed days, about 25,000 Games, each entry hashed and each
day chained exactly as the Relay seals them, so Check verifies it. On this Mac in headless Chrome it
builds in about 2 s and uses about 20 MB, and Check over all 730 days takes about 0.2 s. A Log code
search takes about 0.2 s. The first search by Moves replays every Game, which takes about 4 s (it
counts along and the page stays responsive); later ones take about 0.2 s, and the heap is then about
140 MB.

While a sample is shown, a banner says "Sample data, not real Games." with a link back. The page
asks the Relay nothing (no `/health`, no `/v3/log`). Check runs on the sample's own Fingerprints.
On staging.chessfax.com and on localhost, the footer has a switch
(Off / Full / Short / Empty / Lone king / Huge). Production draws no link or control: the parameter
is unlisted, not secret, since anyone can read `page.js`.

## End-to-end test with the Kotlin client

`RelayEndToEndTest` in yarosz/light-chess (tool/src/test/.../relay/) drives two phones' sync engines and live
sockets over OkHttp against the local Worker. It is skipped unless the Worker's URL is given, and
never runs in CI:

```sh
npm run dev -- --port 8787 --ip 127.0.0.1     # leave it running
# from a light-chess checkout, in another shell:
mise exec -- ./gradlew :tool:testDebugUnitTest --tests '*RelayEndToEndTest' -Drelay.e2e=http://127.0.0.1:8787
```

A debug build allows plain HTTP only to a local Worker (127.0.0.1, or 10.0.2.2 from the emulator);
everything else, and every release build, must be HTTPS.

## The crons

`wrangler.jsonc` declares two Cron Triggers (`triggers.crons`):

- `*/5 * * * *`: a beat in the `Heartbeat` (kept 60 days, one for every community), and each
  community's Public Log's first day if it has none yet. A v2 Game past its Deadline is closed only while the latest beat is at most 15 minutes
  old, and any gap of more than 15 minutes between beats extends the Deadlines it overlaps, so an
  outage, the scheduler's included, never loses a Game on time.
- `5 0 * * *`: seals every unsealed day of each community's Public Log up to yesterday, and has its Matchmaker
  write yesterday's summary and delete that day's per-source counts, and deletes Beta feedback
  past its 90 days with the past days' feedback counts (docs/feedback.md). Each runs even when
  another fails, and the cron then reports the failure.

The summary's `sources` and `topShare` are approximate. When Cloudflare evicts `AddressKey` during a
day, its key changes, so one source is counted under more than one key that day. The summary then
overstates `sources` and understates `topShare`, most at low traffic, when the object is evicted
most often.

The Workers Free plan allows 5 Cron Triggers per account; production and staging use 4. On
2026-12-05 another Worker's cron, the account's fifth, was removed, so the account had 4 in use.
Count the account's schedules before adding a cron, and remove an old Worker's before deploying its
renamed copy ("Renaming the Worker").

## Analytics Engine

Analytics Engine is enabled on the account (2026-12-05), and `wrangler.jsonc` binds `ANALYTICS` to
the dataset `chessfax` (top level) and `chessfax_staging` (`env.staging`). They started empty on
2026-12-05 with the Worker rename; the hours of counts before it are in `chess_relay` and
`chess_relay_staging`, which Analytics Engine drops after its 3 months. `ANALYTICS` stays
optional in `src/env.d.ts`: `src/analytics.ts` writes nothing when it is absent. The tests bind a
test dataset of their own in `vitest.config.ts`.

Each dataset is created by its first write. A request's status class is
`${Math.floor(status / 100)}xx`, so a `/live` upgrade (101) is counted as `1xx`; the other routes
give `2xx` to `5xx`.

Since PV64 a request point and a refusal point carry the same five blobs, so one query counts both
(the full table is at the top of `src/analytics.ts`):

| Column | Request point | Refusal point |
| --- | --- | --- |
| `index1` | the route | `refusal` |
| `blob1` | the major (`v1` to `v3`, or `-`) | the major |
| `blob2` | the route | `sync` or `live` |
| `blob3` | the status class | `game` (a sync answer's `ok:false` Game) or `frame` (a live error frame) |
| `blob4` | the error word: an error code from the protocol's list, `other`, or `-` for no error | the error word |
| `blob5` | the client word: `chess-<x.y.z>` from `User-Agent: Chess/<x.y.z>`, `chess-unversioned` for `okhttp/…` alone (the Tool before it named its version: 0.7.6 and earlier), or `other` | the client word |
| `double1` | 1 | 1 |

Points written before PV64 have `blob4` and `blob5` empty. Errors by code by version, over the last
week:

```sql
SELECT blob4 AS error, blob5 AS client, SUM(_sample_interval * double1) AS count
FROM chessfax
WHERE timestamp > NOW() - INTERVAL '7' DAY AND blob4 NOT IN ('', '-')
GROUP BY error, client
ORDER BY count DESC
```

`index1 = 'refusal'` keeps only the refusals inside a sync answer or a live socket; `index1 !=
'refusal'` keeps only refused requests.

### Matchmaking (PV85)

`match_waiting`, `match_paired` and `match_switched` carry the Time Control word in `blob2`
(`corr-1d`, `corr-3d`, `corr-7d`, or `other`). A `ticket_ended` point is written once per Ticket
when it stops waiting:

| Column | `ticket_ended` |
| --- | --- |
| `index1`, `blob1` | `ticket_ended` |
| `blob2` | the Time Control word the Ticket was opened with |
| `blob3` | the outcome: `paired`, `switched`, `cancelled`, `expired` or `retired` |
| `blob4` | the wait: `<1m`, `<10m`, `<1h`, `<6h`, `<24h` or `24h+` |
| `double1` | 1 |

A pairing writes one per Ticket, so a Ticket that paired on arrival counts as `paired`, `<1m`. Match
points from before PV85 have `blob2` empty. Outcomes by Time Control, and how long the paired
Tickets waited, over the last week:

```sql
SELECT blob2 AS tc, blob3 AS outcome, blob4 AS wait, SUM(_sample_interval * double1) AS count
FROM chessfax
WHERE timestamp > NOW() - INTERVAL '7' DAY AND index1 = 'ticket_ended'
GROUP BY tc, outcome, wait
ORDER BY tc, outcome, wait
```

An expired Ticket is counted when the next request or alarm finds it, not at the moment it expired.

### Installs per version

`scripts/installs.mjs` prints requests per client version per day from the dataset, one line per
UTC day and one column per client word, newest version first:

```sh
CLOUDFLARE_ACCOUNT_ID=<account> CLOUDFLARE_ANALYTICS_TOKEN=<token> \
  node scripts/installs.mjs [--env production|staging] [--days N]
```

`--env` picks `chessfax` (the default) or `chessfax_staging`; `--days` is 7 by default and at most
90, the dataset's retention. `CLOUDFLARE_ANALYTICS_TOKEN` is a token with **Account | Account
Analytics | Read** on this account and nothing else; keep it in a password manager and pass it in
the environment, never on the command line. `--answer <file>` prints a saved SQL API answer instead
of calling the API, and `--self-test` checks the query and the table against a recorded answer.

It counts request points only (`index1 != 'refusal'`, `blob5` set), so each request is counted
once. What it cannot tell:

- **Phones.** No point carries anything that tells one phone from another, by design (PV64). One
  phone that syncs often and many that sync rarely give the same count, so the table shows which
  versions are in use and roughly how busy, not how many phones run each one.
- **Exact counts.** Analytics Engine samples at high volume; each point is weighted by its
  `_sample_interval`, so the numbers are estimates.
- **Which client `other` is.** Browsers, scripts and any client without `Chess/<x.y.z>` or `okhttp/`
  in its User-Agent all count as `other`. `chess-unversioned` is the Tool at 0.7.6 and earlier.
- **Days before PV64.** Request points from before PV64 have no client word and are left out.

## Staging

`wrangler deploy --env staging` deploys a second Worker, `chessfax-staging`, with its own Durable
Objects and rate-limit namespaces (`2001` to `2008`). Its address is https://staging.chessfax.com, a
custom domain bound to it in the dashboard like chessfax.com (wrangler creates no DNS). Both keep
`workers_dev: false` and no `routes`.

Staging is visible only to the owner (decision log PV62). A Cloudflare Access self-hosted
application on staging.chessfax.com lets in the owner's address (a one-time PIN by email; the
browser then holds Access's cookie for the page, `/play` and the live socket) and one Access service
token, for machines. A machine sends the token's two headers, `CF-Access-Client-Id` and
`CF-Access-Client-Secret`. The scripts read them from `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET` and send them to staging.chessfax.com only (`scripts/staging-access.mjs`);
the relay workflow's staging check reads the repository secrets of the same names. Anyone else
gets Access's sign-in page. The crons and Durable Object alarms run inside Cloudflare and do not
pass through Access. Production is not behind Access.
Bindings are not inherited by an environment, so `env.staging` repeats every one; change both
places together.

What the staging check of protocol v3 needs (protocol.md "The Public Log (v3)", migration-v3.md):

- Run it on https://staging.chessfax.com, not the workers.dev address: the Workers Cache API that
  answers the log reads works on custom domains only.
- `GET /v3/log?` (a bare `?`) must get `400 bad_request`. Send it with a client that keeps the `?`
  on the wire, such as `curl`; Node's `fetch` drops an empty query, so `relay-smoke.mjs` sends it
  with `node:http`.
- `relay-smoke.mjs` reads `GET /v3/log`, its latest sealed day and that day's first Game through
  `POST /v3/log/entry`; with no sealed day yet it reads only the index.

Every test Game goes to staging or a local `wrangler dev` (decision log PV58): debug and benchmark
builds of the Tool talk to https://staging.chessfax.com (a debug build's `-Prelay.url` may name a
local Worker, nothing else; `-Drelay.e2e` and `-Drelay.phone` take only staging or a local Worker
too), and `scripts/play-games.mjs` and `scripts/relay-smoke.mjs` default to it. Production's Public Log is
permanent and gets only real players' Games, played on Light-signed release builds, the only builds
that talk to https://chessfax.com; among them the famous Games the owner plays on purpose. Staging
carries real v2 Games played by `scripts/play-games.mjs`, so the page can be reviewed with data.

## Reading Beta feedback

Beta feedback that testers send from Chess is kept in the D1 database `chessfax-feedback` (staging
`chessfax-feedback-staging`) for 90 days (docs/feedback.md, decision log PV78). The Worker has no
route that reads it. The owner reads it with wrangler, under the Cloudflare login wrangler already
has:

```sh
node scripts/read-feedback.mjs                     # production, newest day first
node scripts/read-feedback.mjs --env staging       # staging
node scripts/read-feedback.mjs --since 2026-12-01  # only from that UTC day on
node scripts/read-feedback.mjs --json              # the rows as JSON
```

Each message prints as its day, the app version and the beta features that were on, then the text,
indented. Only the day is kept, so messages of one day come in no particular order. The text is
anything a tester typed: the script escapes control, bidi and zero-width characters, but treat it as
untrusted when handing it to another tool or an agent.

## Playing Games against a Relay

```sh
export CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=...   # staging's Access service token
node scripts/play-games.mjs                                # staging, 4 Games
node scripts/play-games.mjs http://127.0.0.1:8787 4
node scripts/play-games.mjs https://staging.chessfax.com 8
```

With `--web` (local or staging only), the web client's `public/play/client.js` plays one Seat of six
Games by Invite Code through `/v3/`, against this script's v2 Seat: a mate given and its rematch
accepted, a mate received, a mate checked, a draw declined then accepted, a resignation then an
accepted rematch, an entry the referee refuses, which the web client must roll back, and a Move
pushed on the web client's live socket.

It plays N fixed short Games (Fool's mate and Scholar's mate ended by the mating Move with `end` and
`result`, a resignation, a draw by agreement), alternating Share or enter a code and Find an
opponent, with each entry's real Position digest. It refuses production: `chessfax.com`, any
`<name>.chessfax.com` but `staging`, and `chess-relay.yarosz.com`. A Game enters
the Public Log only once the log has a first day, written by the first beat: against `wrangler dev`,
trigger the 5-minute cron first (above). The Games show on the page once their day is sealed.

## Deploying

The Relay's address is `https://chessfax.com`, the name and address of ChessFax (decision log
PV40). The Tool ships it from 0.7.0 (`RelayConfig.URL`), so it doesn't change once a release is out.
Chess 0.6.x ships `https://chess-relay.yarosz.com` (W11), which stays bound to the same Worker for
as long as those phones and old links exist. The maintainer deploys it, from the maintainer's
Cloudflare account that holds the `yarosz.com` and `chessfax.com` zones. First deployed on
2026-09-29 as the Worker `chess-relay`; `chessfax.com` was added on 2026-12-05.

`npm run deploy` uploads the Worker and its Durable Object migration only. The custom domains
are bound to the Worker separately, outside this repo, so wrangler never creates DNS and
`wrangler.jsonc` has no `routes`: `chess-relay.yarosz.com` by the maintainer's infrastructure code,
`chessfax.com` through the Cloudflare API (2026-12-05). Each zone has a WAF rate-limiting rule for
its host (60 requests per 10 s per IP and data center, then a 10 s block), limited to the API paths:
`/v*` except `/v2/log*` and `/v3/log*`, and `/health`. The page's files and log reads are not limited at the WAF.
The `/v3/log*` exception is new with protocol v3: add it to both zones' rules before the deploy that
serves v3 reaches production, or the page's Check, which reads every day, is blocked after 60 days.
`POST /v3/log/entry` and `POST /v3/find` have the Worker's own limits instead, two rate-limiting
bindings keyed by the scrambled address as the others are: `LOG_LIMITER`, 30 requests per 60 s per
address (an IPv6 /64), and `LOG_WIDE_LIMITER`, 300 per 60 s per IPv6 /48 (`src/limits.ts`).
Both rules, and the http to https redirect for page paths, live in the dashboard, not in this repo. `workers_dev` is `false`,
so the Worker has no address on workers.dev: only the two custom domains.

The first deploy of `chessfax` (and of `chessfax-staging`) is the rename: it runs the v3 transfer
migration. Do it by "Renaming the Worker" below, not by the plain commands, and not by a tag.

### Prerequisites

- The Cloudflare account that holds the `chessfax.com` and `yarosz.com` zones (a custom domain must
  be on a zone in the Worker's own account). SQLite-backed Durable Objects and the rate-limiting
  binding are available on the Workers Free plan; check the current limits (the decision log's C7
  assumes about 100,000 requests a day, which holds only while polling stays small).
- Credentials for wrangler, one of:
  - `npm exec --no -- wrangler login` (browser OAuth), or
  - `CLOUDFLARE_API_TOKEN` (a token from the "Edit Cloudflare Workers" template, scoped to that one
    account) plus `CLOUDFLARE_ACCOUNT_ID`.
- The four note secrets of protocol v3.4, set on each Worker before the first deploy that serves
  3.4 ("The note secrets" below). `npm run deploy` checks for them and refuses without them. Every other secret the Relay uses is made per Game or held only in
  memory: seat secrets are generated per Game and stored only as SHA-256 digests. `RELAY_COMMIT` is
  a plain variable passed with `--var` at deploy time; `/health` answers `"unknown"` without it.
- The rate limiters' `namespace_id`s (`"1001"` to `"1012"`, and `"2001"` to `"2012"` for staging):
  two bindings with the same id share counts, even in different Workers, so no other Worker in the
  account may use them. The renamed Workers kept the old ones' ids on purpose.
- Workers Analytics Engine enabled on the account (it is, since 2026-12-05). Without it a deploy
  that binds a dataset is refused; the code itself runs without the binding ("Analytics Engine"
  above).

### Commands

```sh
npm ci
npm run check                       # typecheck, tests, dry-run bundle
npm run bundle                      # the bundle's SHA-256, and the wrangler and esbuild that built it
npm exec --no -- wrangler login     # or export CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID
npm exec --no -- wrangler whoami    # confirm the account before deploying
npm run deploy -- staging           # staging first
node scripts/relay-smoke.mjs https://staging.chessfax.com --commit $(git rev-parse HEAD) --full
npm run deploy -- production        # applies pending migrations
curl https://chessfax.com/health
curl https://chess-relay.yarosz.com/health   # the same commit
# expect: {"status":"ok","protocol":"3.0","majors":[1,2,3],"commit":"<the commit>"}
```

`npm run deploy` (scripts/deploy.mjs) refuses to deploy unless the installed wrangler, and the
esbuild it uses, are the versions in `package-lock.json`, the working tree has no changes, and the
commit is pushed: on `origin/main` for production, on any branch of `origin` for staging. It also
refuses, for every target and in a `--dry-run` too, unless `wrangler secret list` for that Worker
names all four note secrets ("The note secrets" below; the owner mints them with
`mint-note-secrets.sh`): the owner's rule is that ratings deploy nowhere before their secrets are
installed. The list prints names only. A list that fails or can't be read refuses as well. It sets
`RELAY_COMMIT` to the commit. Run any other wrangler command as `npm exec --no -- wrangler ...`,
never as `npx wrangler` (which downloads the newest wrangler when `node_modules` is missing) or as a
`wrangler` found on PATH (see "The same bytes everywhere" below).

### The note secrets

Protocol v3.4's rating notes (`src/notes/`) need four Worker secrets on each Worker, production's and
staging's each with their own values. A request that uses a note fails with a 500 while one is
missing or malformed; nothing else needs them. They are never written to a Durable Object's storage.
Their names, never their values, are listed in `wrangler.jsonc` as `secrets.required`, at the top
level and in `env.staging`: `wrangler deploy` then fails if the Worker lacks one, `wrangler types`
types them, and the daily check expects them, as main lists them ("The daily check", step 6). `NOTE_SECRETS` in
`scripts/deploy.mjs` is the same list, and its self-test fails if the three differ.

| Secret | Value |
|---|---|
| `NOTE_SIGNING_KEYS` | A JSON object of kid (1 to 255) to the 32-byte Ed25519 seed of that key, in unpadded base64url: every key the Relay still accepts. |
| `NOTE_ACCEPTED_KIDS` | A JSON object of kid to the last day (`"YYYY-MM-DD"`) its notes are accepted, or `null`. The highest kid signs and must be `null`. A kid not listed is not accepted. |
| `NOTE_TOKEN_KEY` | 32 random bytes, unpadded base64url: the key of the tokens and of every keyed hash in the store of notes and the Matchmaker. |
| `NOTE_SEAL_SECRET` | 32 random bytes, unpadded base64url: the AES-256-GCM key of every sealed value is derived from it (HKDF-SHA256). |

```sh
node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))'   # a seed or a key
npm exec --no -- wrangler secret put NOTE_TOKEN_KEY --env staging                # and the others
```

- **Rotating the signing key** ("Note keys"): add the new kid's seed to `NOTE_SIGNING_KEYS`, add it
  to `NOTE_ACCEPTED_KIDS` as `null`, and give the old kid the day 181 days later. Remove the old kid
  from both after that day.
- **A leaked key**: remove its kid from `NOTE_ACCEPTED_KIDS` at once (and its seed). Its notes get
  `401 bad_note`. If it is the signing key (the highest accepted kid), add a new kid above it first,
  as for a rotation, in the same change: the highest kid left must be `null`, or every request that
  uses a note fails with a 500.
- `NOTE_TOKEN_KEY` and `NOTE_SEAL_SECRET` are never rotated: a new token key orphans every stored use,
  hold and result, and a new seal secret makes them unreadable. Losing either one ends every open
  rated Game's result; the phones start over at 1500.

### How deploys happen today

Every deploy of `chessfax` and `chessfax-staging` so far was made by hand, from a checkout on the
maintainer's machine, with the commands above. The `relay` workflow has a deploy job for a tag
`relay-v*`, but the repository holds no Cloudflare secrets, so that job stops after the checks and
deploys nothing. No commit, merge or tag in this repository deploys anything. `/health` reports
the commit that was passed as `RELAY_COMMIT` at the last deploy; it is the deployer's statement, not
a check. Production runs 55cff23 (deployed 2026-12-06).

### The same bytes everywhere

A commit must build to the same Worker bundle on any machine, so that anyone can rebuild a commit
and get the bytes that were deployed. Comparing that build with the code Cloudflare runs needs the
owner's token: the daily check below does it, and others see its records. `npm run bundle` builds the production bundle with
the wrangler in `package-lock.json` and prints the SHA-256 of each module it would upload, with the
wrangler, esbuild and Node versions that built it. The `relay` workflow prints the same lines on
every pull request (Ubuntu), and builds the commit twice from two clean copies with
`npm ci --ignore-scripts`, failing if the two differ; on a Mac the result is the same. On 2026-12-06 the bundle of 55cff23,
built on a Mac, had the same SHA-256 as the code `chessfax` runs, downloaded through the Cloudflare
API: `2bf78683f80c7338d848342ee7ec247597bfb6632c42cb0e00167d40afc5fb1f`.

The rule: build and deploy only with the repository's own wrangler. `npm ci`, then `npm run`, or
`npm exec --no -- wrangler`. A `wrangler` installed globally is a different version with a different esbuild, and
esbuild versions do not emit the same JavaScript for the same TypeScript. Found on 2026-12-06: a
rebuild of light-chess ae86046 with a global wrangler 4.24.3 (esbuild 0.25.4) differed from the
deployed code by one line. The deployed code, built with the pinned wrangler 4.142.0 (esbuild
0.28.1), declares the class field `reply;` in `ProtocolError` (`constructor(readonly reply: Reply)`
in src/protocol.ts); esbuild 0.25.4 leaves that declaration out. Both builds behave the same. The
pinned wrangler gives the deployed bytes exactly.

`.node-version` pins Node 22, the version every deploy so far used, and every workflow reads it
(`node-version-file`). esbuild is a native binary, so the Node version does not change the bundle,
but wrangler 4.142.0 does not run on Node 20: run there on 2026-12-06, it exits with "Wrangler
requires at least Node.js v22.0.0". A build service that defaults to another Node (Workers Builds
uses Node 24 unless told otherwise) reads this file.

`.gitattributes` stores and checks out every text file with LF line endings, so a checkout on any
system builds the same bundle and has the same `public/` files.

After the first deploy, in the Cloudflare dashboard, confirm that Workers Logs, Logpush and Tail
are off for `chessfax` (C6: the Relay logs nothing). `observability.enabled: false` in
`wrangler.jsonc` covers Workers Logs only.

### The daily check

The `running-check` workflow runs every day at 01:30 UTC and on demand. It asks one question: does
`https://chessfax.com` run, unchanged, the code and settings of a commit on `main`?

What a result means:

- `pass`: every item below was checked and passed.
- `pass, with items not checked`: every item that was checked passed, and at least one item was
  not checked; the record says which and why. Today Logpush jobs are always in this list (step 14).
- `fail`: at least one item failed.
- `could not check`: an answer was missing, malformed or changed during the run, so no result is
  claimed. A field missing from an API answer is "could not check", never "off".
- `not configured`: the secrets below do not exist yet. Nothing was checked, and the run fails.

Every outcome is written as `checks/<time>-<run id>.json` on the branch `running-check`, with the
run's URL, the checker's own commit and the time. The run fails unless the result is a pass. A
record older than about 26 hours is not a pass: it means the check did not run. GitHub disables a
scheduled workflow after 60 days without activity in the repository, after which no record appears.
The record branch is writable by the repository's owner, so the records are not tamper-evident
against the owner.

The steps:

1. Read the commit `https://chessfax.com/health` reports, once. Anything that is not a 40-hex commit
   (for example `"unknown"`) stops the run as "could not check".
2. The commit is an ancestor of `origin/main` (`git merge-base --is-ancestor`, full history).
   Otherwise: fail, "commit not on main". A commit that exists only in a fork never passes. "On
   main" means that someone who can push to `main` put it there; it does not mean the commit was
   reviewed. A rollback to an older commit on `main` passes: the check asks whether production runs
   a commit on `main`, not the newest one.
3. Build that commit with its own pinned wrangler (`npm ci --ignore-scripts`, then
   `scripts/bundle.mjs`) in a job with no secrets and no permissions. The build's checkout must be
   the commit from step 1.
4. Every file of the commit's `public/` is served unchanged at `https://chessfax.com`, and every
   one has the headers the commit's `public/_headers` gives it. `public/_headers` itself is never
   served and is compared in step 6 instead. `public/_redirects` is not compared: a commit that has
   one gets "could not check" (`scripts/public-files-check.sh` refuses one in a pull request).
5. The deployment: exactly one version takes 100 percent of traffic, that version is the newest
   uploaded one (the script download serves the newest), and the deployment did not change during
   the run. Then download the code (`GET .../workers/scripts/chessfax`), read the newest uploaded
   version again, and require the same version as before the download (otherwise "could not
   check": a version uploaded during the download may be what was downloaded). Compare each
   module's SHA-256 with the build.
6. The deployed version's `RELAY_COMMIT` is the commit, and its bindings are exactly the ones the
   commit's `wrangler.jsonc` declares: no binding missing, none added, and no Durable Object or
   service binding pointing at another Worker. The expected secrets are the one exception: they are
   the names in the top-level `secrets.required` of the checker's own `wrangler.jsonc` (main, read
   with `git show` at the checker's commit), each a `secret_text` binding. Secrets are installed
   out of band with `wrangler secret put`, not with the deployed code, so which ones must exist is
   main's policy. Only names and the type are compared, never a value. Its compatibility date and flags, cron schedules,
   `_headers`, `run_worker_first` and last migration tag are the commit's.
7. The custom domains (`GET /accounts/{id}/workers/domains`): `chessfax.com` and
   `chess-relay.yarosz.com` belong to the Worker `chessfax` and are enabled, and no other enabled
   hostname does. The list has no page parameter, so its `total_count` must equal the number of
   domains it holds; otherwise "could not check".
8. No Worker route on either zone (`GET /zones/{id}/workers/routes`). A route's pattern is published
   only when it names a Relay hostname or the Worker; other routes are counted.
9. No workers.dev address (`GET .../workers/scripts/chessfax/subdomain`).
10. Logpush for the Worker is `false`, `tail_consumers` is null or empty, and `observability` is null
    or has `enabled: false`, with each of `logs`, `traces`, `agents` and `issues` null or
    `enabled: false`, and no `destinations` for logs or traces (`GET .../script-settings`).
11. No live tail session is open (`GET .../workers/scripts/chessfax/tails`).
12. Every deployment since the previous record that verified a version was of a verified version, at
    100 percent. A version counts as verified when it is the version that record verified, the
    version this run verifies, another version whose modules and `_headers` have the same SHA-256
    as either, or a version whose modules and `_headers` have the same SHA-256 as a clean build of
    the commit its `RELAY_COMMIT` names, when that commit is on `main` (code read with
    `GET .../workers/workers/chessfax/versions/{id}?include=modules`). Only the code is compared for
    such a version, not its bindings or settings. A version whose code is none of these fails: one
    that names no commit, one whose commit is not on `main`, and one whose code differs from its
    commit's build. If Cloudflare's list of deployments starts after the previous record, it may
    have been cut short, and the result is "could not check".

    The builds of past commits: the `history` job, with the read-only token, lists the commits that
    the versions deployed since the previous record name (leaving out the current version and the
    one that record verified), and the `build` job builds each one that is on `main` the way step 3
    builds the current one, at most 6 per run. A version whose commit was not built (over the cap,
    the build failed, or it was deployed after the `history` job listed the commits) gives "could
    not check", and so does a version whose code could not be read. If the `history` job could not
    list the commits, step 12 is "could not check" with its cause, and the other steps are still
    judged. So several deploys of different commits between two runs pass.

    A record carries a verified version only when step 12 passed or was not checked. After a run
    whose step 12 failed or could not check, the next run compares against the same earlier record
    again, so an unchecked deployment is never skipped. A "could not check" clears once the missing
    build or answer is there. A fail stays on every run: nothing in the workflow clears it, and what
    to do about it is the owner's call after looking at the deployment.
13. The `build` job passes the commit to the `judge` job as an argument. The judge reads `/health`
    again before the API reads and after the download. If either read, or the deployment, differs,
    it reads everything once more; if they still differ, the result is "could not check". (In
    `--no-api` mode the whole run, build included, is repeated once.) So a deploy in the middle of a
    run records "could not check": the build job has already built the old commit and cannot build
    the new one. A deploy of the same commit during the run can pass on the second reading. The
    next run checks the new deploy.
14. Logpush jobs on the account and the zones: Cloudflare lets only a token with Logs Write list them,
    and Logs Write can also create them. The check's token therefore does not have it, and the
    result says "not checked". With the optional second token below, the check reads the jobs and
    fails if any is on.

Cloudflare's Logpush page (https://developers.cloudflare.com/logs/logpush/, "Availability") lists
Logpush as available on the Free, Pro, Business and Enterprise plans, and says: "Workers Trace
Events Logpush requires the Workers Paid plan and retains separate request-based pricing." The
changelog entry of 2026-09-30
(https://developers.cloudflare.com/changelog/post/2026-09-30-logpush-usage-based-pricing/) made it
available on all plans. So a zone's plan does not show whether a Logpush job exists, and the check
does not read plans.

`node scripts/running-check.mjs --self-test` checks the judging, including each field missing from
an answer. In the workflow (`.github/workflows/running-check.yml`) the steps run in four jobs:
`history` (the read-only token: the previous record that verified a version, and the commits the
versions deployed since it name; only the checker of the workflow's own commit), `build` (steps 1 and
3, and the builds of past commits in step 12; no secrets, no permissions), `judge` (the rest; the
read-only token, and only the checker of the workflow's own commit, never the deployed commit's code)
and `record` (writes the record; `contents: write` only, and only for a run of `main`). To see the check fail, run the
workflow by hand with "Change the build's index.js"; that result is not recorded.

#### Who can repeat what

Anyone can repeat steps 1 to 4 and the `/health` re-read of step 13 without a token:

```sh
git clone https://github.com/chessfax/relay checker       # main: the checker
git clone https://github.com/chessfax/relay deployed      # the deployed commit, built with its own wrangler
git -C deployed checkout $(curl -s https://chessfax.com/health | jq -r .commit)
(cd deployed && npm ci --ignore-scripts)
node checker/scripts/running-check.mjs --no-api --root deployed
```

`--no-api` reads `/health`, checks that the commit is on `main`, builds it, and compares the served
files and their headers. It prints the SHA-256 of each built module; the owner's records on
`running-check` list the same hashes for the build they compared with the running code. Its result is at best "pass, with items not
checked".

The build runs the deployed commit's own wrangler and esbuild on your machine.
`npm ci --ignore-scripts` installs the commit's dependencies without running their install scripts,
but the build itself runs their code. Run it in a container or a virtual machine you can throw
away if you do not trust that commit's dependencies. Steps 5 to 12 and 14
rest on the owner's Cloudflare token and on this workflow, which only the owner can run with that
token: outside readers see their records, not the answers behind them.

#### What this check does not show

- Anything between two runs that leaves no deployment: a change to a zone setting, a rule or a
  token, made and undone within a day.
- Transform Rules, Snippets, WAF rules and other zone rules that can change requests or responses
  before or after the Worker. The check reads none of them.
- Zone-level and account-level Logpush jobs, unless the owner adds the second token (step 14).
- Secrets and variables' values. The check sees binding names and types, and would see a secret
  binding as an undeclared binding, but never a value.
- Staging (`chessfax-staging`, `staging.chessfax.com`). The check reads production only.
- Anything served differently by address, user agent or location: the check fetches the page from a
  GitHub runner, once.
- Files served that are not in the commit. The check fetches the commit's files; the Cloudflare API
  has no read call that lists a Worker's assets (only upload calls), so an added file at a path the
  commit does not have would not be seen.
- Response headers added beyond those `_headers` sets. The check compares the headers `_headers`
  names, not the whole response.
- The build hand-over. The `build` job runs the deployed commit's own wrangler, so its result is as
  trustworthy as that commit's toolchain, which step 2 requires to be on `main`. The builds of past
  commits (step 12) run one after another in the same job, so each is as trustworthy as every commit
  built before it in that run; all of them are on `main`.
- What the owner does with the record branch (it is writable by the owner).
- The bindings and settings of a version that was deployed and replaced between two runs. Step 12
  compares only its code.
- A `_redirects` file in the deployed version that the commit does not have. Files of the commit
  that it would redirect are fetched without following redirects and would fail step 4; other paths
  are not fetched.

#### The token and the secrets (the owner's steps)

The token, made by the owner in the Cloudflare dashboard (Manage Account > Account API Tokens, or My
Profile > API Tokens), Create Token > Custom token:

- Name: `chessfax relay running-check (read-only)`.
- Permissions:
  - Account > Workers Content Read-Only (Cloudflare's API description lists it for every Worker read
    the check makes: the download, versions, a version's modules, deployments, settings, schedules,
    subdomain, custom domains and the tail list). It cannot deploy, change a setting, or start a
    tail.
  - Zone > Workers Routes > Read, on the zones `chessfax.com` and `yarosz.com` (step 8).
  - No Zone > Zone > Read: the check finds the zones from the custom domains, and no zone's plan
    affects the result.
- Account resources: the one account that holds the Worker `chessfax`.
- No client IP filtering (GitHub's runners have no fixed address).

If the dashboard does not offer Workers Content Read-Only, use Account > Workers Scripts > Read
instead. Cloudflare's API description does not list Workers Scripts Read for the tail list, so step
11 then says "not checked"; do not add Workers Tail Read, which can also start a tail and read live
requests.

Both read permissions are account-wide: the token can read the source code, bindings and settings
of every Worker in the account, not only `chessfax`. Whoever can read the secret can read them all.
So: keep the token only in the GitHub environment below, where only a run of `main` can use it; keep
nothing in the account's other Workers that must not be read by someone holding this token, or move
the Relay to an account of its own. Cloudflare also has roles scoped to one Worker ("Individual
Workers" in the API description); they cover every read above except the custom-domain list, and
this check has not been tried with one.

Then in GitHub, chessfax/relay > Settings > Environments > New environment `running-check`:

- Deployment branches and tags: Selected branches, `main` only.
- Environment secrets:
  - `CLOUDFLARE_READ_TOKEN`: the token.
  - `CLOUDFLARE_ACCOUNT_ID`: the account's id.

If the environment does not exist when the workflow first runs, GitHub creates it with no branch
rule; create it with the rule first. Until both secrets exist, every run records "not configured"
and fails.

Optional, and not recommended for a public repository: `CLOUDFLARE_LOGPUSH_TOKEN`, a second token
with Account > Logs > Edit and Zone > Logs > Edit on the same account and zones. Cloudflare has no
read-only permission for Logpush jobs, so whoever holds this token could also create a job that
exports request logs, the very thing the check rules out.

### Connecting Workers Builds (the owner's steps; not done)

Workers Builds makes Cloudflare build and deploy the Relay from this repository when `main` changes.
It narrows the ways production is deployed; it does not close the others. A hand deploy with
`npm run deploy` (or any wrangler with a deploy token) stays possible, and Cloudflare's
documentation says the default build variables, `WORKERS_CI_COMMIT_SHA` among them, "can be
overridden" in the Worker's settings
(https://developers.cloudflare.com/workers/ci-cd/builds/configuration/). `npm run deploy:workers-builds` refuses to deploy unless the
checkout is the commit `WORKERS_CI_COMMIT_SHA` names and that commit is on `origin/main`, and the
Worker has the four note secrets, and it sets `RELAY_COMMIT` from the checkout. Workers Builds'
deploy command must be `npm run deploy:workers-builds` (scripts/deploy.mjs in its `workers-builds`
mode), never a raw `wrangler deploy`: only deploy.mjs checks the note secrets and the commit. The daily check (step 12) is what shows a deploy made another way.

Connecting it changes how production is deployed: from then on, every push to `main` that touches a
watched path deploys production at once, with its Durable Object migrations. Production serves
Games on protocol 2 that must not break until at least 2026-12-17; decide when to connect with that
in mind.

Every deploy also replaces the AddressKey's HMAC key. The key lives only in the Durable Object's
memory (`src/address-key.ts`), and Cloudflare starts a Durable Object on new code in a fresh isolate,
discarding its in-memory state, at most 300 seconds after a deploy by default
(https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/).
After a deploy, the 60-second rate limits start again for every client, and the Matchmaker's daily
summary for that UTC day can count one client as two sources, each with a smaller share of the
day's Tickets. Nothing is stored under the old
key, so nothing else changes. Fewer deploys mean fewer of these resets, which is a reason for the
watch paths below.

1. Merge the pull request that adds `.node-version` (Workers Builds otherwise builds with Node 24).
2. In GitHub, chessfax/relay > Settings > Branches: require the `relay` workflow's `check` job to
   pass on `main` before Workers Builds is connected, so that only checked commits reach `main`.
3. Cloudflare dashboard > Workers & Pages > `chessfax` > Settings > Builds > Connect.
4. Choose GitHub. Install Cloudflare's GitHub app on the organisation `chessfax`, for the repository
   `relay` only. Select `chessfax/relay`, production branch `main`.
5. Build command: leave empty. Root directory: `/`.
6. Deploy command: `npm run deploy:workers-builds`, never `wrangler deploy` or `npx wrangler deploy`
   (Cloudflare's default), which skip the note-secret and commit checks.
7. Build watch paths: include `src/*`, `public/*`, `protocol/*`, `wrangler.jsonc`, `package.json`,
   `package-lock.json`, `.node-version`. A push that changes only documents or workflows then does
   not redeploy (and does not replace the AddressKey's key). Cloudflare builds anyway when a push
   has no file changes, 3000 or more, or 20 or more commits
   (https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/).
8. Preview builds (Settings > Build > Branch control > Enable Preview Builds): off. Cloudflare's
   documentation says that new Workers Builds projects run `npx wrangler preview` for branches other
   than the production branch, which creates or updates a Preview with a Preview URL, and that
   "Previews are not Worker versions, active deployments, or gradual deployments"
   (https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/,
   https://developers.cloudflare.com/workers/ci-cd/builds/). A Preview is not a Version URL: if the
   Preview command is changed to `npx wrangler versions upload`, each branch build uploads a Worker
   version instead, which is the newest version afterwards, and the daily check then says "could
   not check" (step 5), because the script download serves the newest; Cloudflare generates no
   Version URLs for a Worker with Durable Objects. Not known, because no Preview of `chessfax` has
   been made: whether a Preview appears in the Worker's version list, and so whether step 5 would
   still pass while Previews are on; and which Durable Objects and other resources a Preview of
   this Worker would use (https://developers.cloudflare.com/workers/previews/resources/). Turn
   Previews on only after a pull request settles both.
9. API token: let Workers Builds create its own.
10. Save. Workers Builds deploys on the next push to `main` that touches a watched path, not at once.
11. After that first deploy: `curl https://chessfax.com/health` shows the merged commit, and
    `curl https://chess-relay.yarosz.com/health` the same; run the `running-check` workflow by hand.
12. Then, in a pull request: remove the `relay` workflow's deploy job, and decide whether
    `chessfax-staging` is connected the same way or stays deployed by hand. Workers Builds does not
    deploy staging first and check it before production, as the hand deploy does.

A hand deploy, from then on, is for emergencies only and must come from a commit pushed to `main`;
`npm run deploy -- production` refuses any other.

### Changing the Durable Object later

`migrations` in `wrangler.jsonc` is append-only. Never edit or remove a tag: `v4` created
`AddressKey`, `v5` `NoteStore`; a new, renamed or deleted class needs a new tag (`v6` next), and deleting `CorrespondenceGame` deletes every Game, deleting
`PublicLog` the Public Log. Tags `v1` and `v2` belong to the old scripts' history and are not listed
(see the next section).

### Renaming the Worker

On 2026-12-05 the Workers were renamed `chess-relay` -> `chessfax` and `chess-relay-staging` ->
`chessfax-staging` (decision log PV40). A Worker's Durable Objects belong to its script, so a
renamed script would start empty; instead the new script's only migration, `v3`, has
`transferred_classes` for all four classes `from_script` the old one (Cloudflare's legacy
migrations, "Transfer migration"). Cloudflare moves each class's namespace, with every object and
its storage, to the new script. The new script lists no `v1` or `v2`: on a brand-new script those
would create empty classes of the same names, and Cloudflare's docs say not to create the destination
class before a transfer. The old script's own bindings are switched to point at the new script's
classes, so the old Worker keeps answering, on the same state, until it is deleted.

What the staging rehearsal showed (2026-12-05, `chessfax-staging` from commit 5390fa4):

- `wrangler deploy --env staging` printed nothing about migrations, only the usual upload, bindings,
  workers.dev URL and the two schedules. The script's `migration_tag` was then `v3`.
- All four namespaces kept their ids (`GET /accounts/{id}/workers/durable_objects/namespaces`) and
  were renamed `chessfax-staging_<Class>`, with `script` the new Worker. The old Worker's bindings
  showed `script_name: chessfax-staging`.
- `/v2/log` and `/v2/log/2026-12-04` were byte for byte the same before and after (same SHA-256),
  `verify-log.mjs` passed, `relay-smoke.mjs --full` passed on the new URL, and also on the old URL
  before the old Worker was deleted (it reads and writes the moved state).
- The old Worker's `*/5` cron fired once more, about 6 minutes after its schedules were removed
  (cron changes take minutes to reach every location); the new Worker's first cron ran about
  10 minutes after its deploy. Analytics showed the new script's scheduled run as `__unknown__` for
  a while; its invocations under its own name showed one run per 5 minutes.
- The rate limiter ids could be reused: two bindings with the same `namespace_id` share counts,
  even across Workers, so the old and new Workers counted together until the old one was deleted.
- `DELETE /accounts/{id}/workers/scripts/chess-relay-staging` (no `force`) succeeded once the old
  Worker owned no namespace and had no schedule; the four namespaces stayed, owned by the new one.

Production was moved by this runbook on 2026-12-05 at about 14:00 UTC: `chessfax` deployed from
d6a0b55, both custom domains moved, and `chess-relay` deleted. Kept for the record and for any later
rename.

Production runbook (the coordinator runs it; production has two custom domains, staging had none,
so step 5 was not rehearsed before production). Run it from the repository root at a commit on main that has this change, outside
23:45-00:20 UTC so no daily seal runs twice. `$ACCOUNT` is the account id, `$TOKEN` an API token with
Workers Scripts Edit (and Workers Routes Edit for step 5); the dashboard does the same where noted.

1. Before: `npm ci && npm run check`, `npm exec --no -- wrangler whoami`. Record
   `curl -s https://chessfax.com/health`, `curl -s https://chessfax.com/v2/log > before-log.json`,
   each listed day as `curl -s https://chessfax.com/v2/log/<day> > before-<day>.json`,
   `node scripts/verify-log.mjs https://chessfax.com`, and the four namespace ids:
   `curl -s -H "Authorization: Bearer $TOKEN" "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/durable_objects/namespaces"`
   (`chess-relay_<Class>`). Count the account's cron schedules (each Worker's
   `GET .../workers/scripts/<name>/schedules`): with `chess-relay`'s 2 removed and `chessfax`'s 2
   added the count must stay at or under 5.
2. Remove the old Worker's crons:
   `curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data '[]' "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/scripts/chess-relay/schedules"`
   (or dashboard: `chess-relay`, Settings, Triggers, delete both). Expect `{"schedules":[]}`.
   Rollback until step 3: put the two crons back the same way.
3. Deploy: `npm run deploy -- production`. Expect
   `Uploaded chessfax`, `Deployed chessfax triggers` with `schedule: */5 * * * *` and
   `schedule: 5 0 * * *`, and no workers.dev URL. From here both custom domains still reach the old
   Worker, which now uses the moved classes, so phones see no gap.
4. Check the move: the namespaces list shows the same four ids as `chessfax_<Class>`, `script`
   `chessfax`; `GET .../workers/scripts` shows `chessfax` with `migration_tag` `v3`. If an id
   changed, a namespace is new or still on `chess-relay`, stop: delete nothing and keep the old
   Worker and its domains as they are.
5. Move both custom domains to `chessfax` (dashboard: `chessfax`, Settings, Domains and Routes, add
   `chessfax.com` and `chess-relay.yarosz.com`; or for each,
   `curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data '{"hostname":"chessfax.com","service":"chessfax","zone_id":"<zone id>"}' "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/domains"`).
   Change the maintainer's infrastructure code to name `chessfax` for `chess-relay.yarosz.com` in the
   same sitting, or its next run moves the domain back. A hostname already attached to `chess-relay`
   is refused unless the PUT's body carries `"override_existing_origin": true`
   (`{"hostname":"chessfax.com","service":"chessfax","zone_id":"<zone id>","override_existing_origin":true}`),
   which moves it in one step with no unserved gap; this is how production was moved. Detaching
   (`DELETE .../workers/domains/<domain id>`) and attaching again also works, but the hostname is
   unserved in between. `GET .../workers/domains` must list both hostnames with `service` `chessfax`.
6. After: `curl -s https://chessfax.com/health` and `curl -s https://chess-relay.yarosz.com/health`
   both show the commit; `node scripts/relay-smoke.mjs https://chessfax.com --commit <sha>` and the
   same for `https://chess-relay.yarosz.com` pass (never `--full` on production);
   `/v2/log` and every day's file equal the "before" files (`cmp`); `verify-log.mjs` passes. After
   10 to 15 minutes, the dashboard (`chessfax`, Metrics) or the GraphQL Analytics API
   (`workersInvocationsAdaptive` with `scriptName: "chessfax"`) shows one run per 5 minutes; and
   after the next 00:05 UTC, `/v2/log` lists the new day.
7. Delete the old Worker only when step 6 passed, it owns no namespace and has no domain and no
   schedule: `curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/scripts/chess-relay"`
   (no `force`). The namespaces list must still show the four `chessfax_<Class>` ids.
8. Confirm in the dashboard that Workers Logs, Logpush and Tail are off for `chessfax` (C6).

After step 3 there is no rollback by redeploying `chess-relay`'s old code: the classes belong to
`chessfax`. Moving them back would be another transfer migration, `chessfax` -> `chess-relay`,
which was not rehearsed.

### Redacting a Public Log entry

Redaction is not reachable over HTTP. `PublicLog.redact(h)` drops an entry's fields and keeps its
Entry Hash, so every Fingerprint still verifies. To run it, the operator deploys a build with a
one-off route that calls `env.PUBLIC_LOG.getByName("log-2").redact(h)` behind a Worker secret, calls
it once, and redeploys without the route. A new protocol
major must keep the old one served while any live Game is pinned to it (E9): add it to `MAJORS` in
`src/protocol.ts`, never replace it.

## Licence

AGPL-3.0-or-later (LICENSE). Anyone who runs a changed Relay for others must offer them its source.
Third-party credits are in NOTICE.
