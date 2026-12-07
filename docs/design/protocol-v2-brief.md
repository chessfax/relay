# Protocol v2: the overnight design brief

The contract the builders worked from on the night of 2026-12-04, kept as written for the audit
trail. `docs/protocol.md` (v2.0) and decision log PV5-PV35 supersede it wherever they differ.

The contract every builder follows until `docs/protocol.md` v2 lands on main. Where this brief and the
merged spec disagree, the spec wins and the builder says so in its PR. Owner rulings are quoted from
LEDGER.md ("Time running out", "Live-ready", "Strangers", "Who sees a Game", "Open design, pairwise
contacts") and the decision log ("Online Games are public", PV1-PV4). Choices marked OVERNIGHT were
made tonight under the owner's instruction to pick the ledger's default; each goes in LEDGER.md as
"decided overnight, owner to confirm".

## 0. Hard constraints

- v1 stays byte-for-byte as it is for 0.6.x phones: same routes under `/v1/`, same bodies, same
  errors, same `claim`, same late-Move acceptance (R3), no time_up, no log. The existing 123 tests in
  `relay/test/` pass unchanged (a test file may move, but no v1 assertion changes). v1 Games are never
  published (OVERNIGHT, the ledger's "Games already on the Relay ... are never published"; PV3 allows
  publishing 0.6.2 Games, which speak v1, but a permanent log can't unpublish, so v1 stays out).
- `/health` keeps `status`, `protocol`, `majors`; it gains `majors: [1, 2]` and `commit` (the
  deployed git commit, from the `RELAY_COMMIT` var, `"unknown"` when unset). Kotlin's v1 client
  ignores unknown keys (`Protocol.kt` `ignoreUnknownKeys = true`). `protocol` stays the highest
  version, so it becomes `"2.0"`.
- The Relay still knows no chess (ADR 0002). It decides time (when a Deadline has passed); it never
  derives a Result from a Position.
- Nothing finer than a whole UTC day ever leaves the Relay publicly. No IP is stored anywhere.

## 1. Typed time control

`timeControl` replaces `daysPerMove` on every v2 body and response:

```json
{ "kind": "correspondence", "days": 3 }
```

- `days` is 1, 3 or 7 (C2, unchanged).
- `{ "kind": "live", "base": <seconds>, "increment": <seconds> }` is reserved: the spec documents the
  shape, and the 2.0 Relay refuses it with `400 unsupported_time_control`. Any other kind gets the
  same error. A phone refuses (shows "Update Chess") any Game, ticket or log entry whose kind it
  doesn't know.
- Canonical JSON order: `kind`, then `days` (or `base`, `increment`).

## 2. Losing on time (option B with outage grace)

- A v2 Game has no `claim` kind (`400 bad_request` on v2). The Deadline is
  `turnStart + days × 86,400,000 + extension`, where `turnStart` is the latest `move`'s `serverTime`,
  or `startedAt` before the first Move.
- time_up: any v2 append except the rematch and contact kinds, arriving at or after the Deadline
  (checked when the request arrives), gets `409 time_up` with `deadline` and `side` (the side that
  ran out: the side to move). The Relay also closes the Game at that moment with
  `ended: { "reason": "time", "side": "<side that ran out>" }`. The same close happens on any read
  (`GET events`, `/sync`, `/live` open) after the Deadline, and from a Durable Object alarm set at the
  Deadline so an abandoned Game ends without any request. Once closed by time, a v2 read returns
  `status: "closed"` and `ended`.
- Phones derive the Result from `ended`: the side that ran out loses (the rules core has
  `WinReason.TIME`; no insufficient-material exception, matching today's claim). The Relay writes no
  Result.
- Heartbeat and outage grace: a Cron Trigger every 5 minutes (`*/5 * * * *`) records a heartbeat in
  a singleton `Clock` Durable Object (SQLite table of beat times; keep 60 days). A gap is two
  consecutive beats more than 15 minutes apart; its length is the time between them. The extension
  of a Deadline is the sum of the lengths of every gap that overlaps `[turnStart, Deadline + 6 h)`,
  computed to a fixed point (adding a gap can bring another into range). The Relay asks the Clock only
  when `now` is past the unextended Deadline. Fail-safe: if the latest beat is more than 15 minutes old
  when a time decision is due, the Relay treats the Deadline as not passed (the scheduler itself may be
  down) and re-arms the alarm 15 minutes later. An outage therefore never loses a Game.
- `GET events` returns the extended `deadline` (null once closed).

## 3. Results on the closing entry

- A v2 `move` with `end: true` must carry `result`: `"1-0"`, `"0-1"` or `"1/2-1/2"`, the mover's rules
  core's Result. The Relay checks only that it is a win for the mover or a draw (`400 bad_request`
  otherwise). The other phone compares it with its own derived Result; a mismatch freezes the Game as
  "Out of sync" (C5). `resign` and `drawAccept` carry no `result`.
- `ended` on a v2 read, set when the log closes: `{ "reason": "final-move" | "resignation" |
  "agreement" | "time", "side"?: "white" | "black", "result"?: "..." }` where `side` is the resigning
  side or the side that ran out, and `result` is present for `final-move` (copied from the entry).

## 4. The public log

Only v2 Games with at least one Move enter it (OVERNIGHT). The singleton `PublicLog` Durable Object
(SQLite) holds it.

- When: a v2 Game sends its entry to the log the moment its log closes (any reason, time
  included). The entry's log day is the UTC date the Game ended. Entries of a day are not served
  until that day is sealed.
- Entry (canonical JSON, keys in exactly this order, no whitespace, UTF-8):
  `{"game":<sha256 hex of the gameId string>,"timeControl":{...},"moves":["e2e4",...],"days":[1,1,2,...],"endDay":<n>,"ending":"final-move"|"resignation"|"agreement"|"time","result":"1-0"|"0-1"|"1/2-1/2"}`.
  `days[i]` is the day number of Move i+1: (UTC date of that Move − UTC date of the first Move) + 1.
  `endDay` is the day number of the Game's end the same way. `result` is the projection of the ending:
  resignation → the other side wins; time → the other side wins; agreement → 1/2-1/2; final-move → the
  mover's `result`. Never: a time of day, Seats, side of either phone, the pairing (how players met),
  the rematch link, contacts, draw offers.
- Entry hash `h = sha256hex(canonical entry JSON)`. The Relay stores the moves beside the hash.
  Redaction (operator only, not exposed over HTTP tonight; documented procedure) removes `moves`,
  `days` and keeps `h`; a redacted entry is served as `{"h":...,"redacted":true}`.
- Day record, sealed by the daily cron at 00:05 UTC for every unsealed day up to yesterday, in date
  order, never skipping a day, empty days included:
  `{"day":"2026-12-05","prev":<fingerprint of the day before, or 64 zeros for the first day>,"entries":[h1,h2,...]}`
  with entries sorted ascending by `h`. Fingerprint = sha256hex(canonical day record JSON). The first
  day is the UTC date of the first v2 deploy (a `log_meta` row written on first use).
- Public API (GET only, no auth, `Cache-Control: public, max-age=300`, under `/v2/log`):
  - `GET /v2/log` → `{ "first": "2026-12-04", "latest": "2026-12-05" | null, "days": [ { "day", "count", "fingerprint" } ] }` (sealed days only, ascending).
  - `GET /v2/log/{YYYY-MM-DD}` → `{ "day", "prev", "fingerprint", "entries": [ { "h", ...entry fields } ] }` for a sealed day; `404 not_found` otherwise.
- Witness: a GitHub Actions workflow (daily, 01:00 UTC) fetches `/v2/log`, verifies every sealed
  day's chain with a committed script (`scripts/verify-log.mjs`: recompute each entry hash and each
  fingerprint from the served data), and writes `witness/<day>.txt` (the fingerprint) on the branch
  `log-witness` through GitHub's contents API (verified commits).

## 5. One Play online path

- Find an opponent (matchmaking): singleton `Matchmaker` Durable Object.
  - `POST /v2/match` `{ "v": "2.0", "timeControl": {...}, "seatSecret": "<43 base64url, phone-chosen>" }`,
    rate-limited (new `MATCH_LIMITER` 10/60 s per client key, `MATCH_WIDE_LIMITER` 100/60 s per /48).
    Idempotent per `seatSecret` (W9): the same secret again returns the ticket's current state.
    Answers `200 { "status": "waiting", "ticketExpiresAt" }` or `200 { "status": "matched", "gameId",
    "side", "timeControl", "startedAt", "serverTime" }`.
  - `GET /v2/match` with `Authorization: Bearer <seatSecret>` → the same answer; `404 ticket_not_found`
    if none.
  - `DELETE /v2/match` bearer → `200 { "cancelled": true }`, or `409 ticket_matched` with the match.
  - Pairing: first-in-first-out among waiting tickets with an identical `timeControl`; the secret
    hashes of the two tickets become the two Seats of a new Game Durable Object (`newUniqueId`), sides
    random, `startedAt` = now, no invite. A ticket expires after 7 days; a matched record is kept 7 days
    for the waiting phone to read. Caps: one ticket per seat-secret hash; at most 1,000 open tickets
    (`429 matchmaker_full`).
- Share or enter a code: v1's Invite Code flow, under `/v2/` with `timeControl`.
- Rematch join tokens: as v1, under `/v2/`, with `timeControl` copied by the phone.

## 6. Pairwise contacts (open design, ships as protocol support tonight)

- New v2 kind `contactOffer` with `contact`: 32 random bytes as 43 base64url characters (the sender's
  half). Either Seat may append it once per Game, before or after the log closes (it neither closes nor
  reopens the log, does not move the Deadline, repeats the `ply`, and is exempt from time_up). The
  contact secret is `sha256(sorted(halfA, halfB) joined by ".")`, computed by the phones only.
- A phone sends its half automatically at the start of a code Game; after a matched Game only when the
  user taps "Play again sometime" (mutual: the secret exists only if both sent).
- The Relay forgets: once both Seats have read past an entry carrying `contact` (track the highest
  `seq` each Seat has received in a read), the Relay blanks that `contact` field in storage; reads
  then return `contact` absent and `contactForgotten: true` on that entry. Never in the public log.
- Contact invites at a derived id (64 lowercase hex, an HMAC-SHA256 of the contact secret over a
  counter, computed by phones):
  - `PUT /v2/contact-invites/{id}` `{ "v", "side", "timeControl", "seatSecret" }` (creator's secret,
    phone-chosen) → `201` with `gameId`, `inviteExpiresAt` (48 h); idempotent for the same
    `seatSecret`; another secret while open → `409 invite_used`.
  - `GET /v2/contact-invites/{id}` → `{ "timeControl", "side" (the joiner's side), "inviteExpiresAt" }`
    or `404 invite_not_found`.
  - `POST /v2/contact-invites/{id}/redeem` `{ "v", "seatSecret" }` → as a code redeem.
  - `DELETE /v2/contact-invites/{id}` with the creator's bearer → as a cancel.
  - Ids carry 256 bits, so no per-address limit beyond the create limiter on `PUT`.

## 7. Analytics (Workers Analytics Engine)

- Binding `ANALYTICS` (dataset `chess_relay` in production, `chess_relay_staging` in staging). One
  data point per request: `blobs = [major ("v1"|"v2"|"-"), route name, status class ("2xx"...)]`,
  `doubles = [1]`, `indexes = [route name]`. Events, one data point each: `game_created`,
  `invite_redeemed`, `match_waiting`, `match_paired`, `game_ended:<reason>`, `log_day_sealed`. No
  address, Seat, Game, ticket or contact id is ever written. Analytics Engine keeps 3 months.
- Daily Matchmaker summary: the Matchmaker counts tickets per source under
  `HMAC-SHA256(daily random salt, clientKey)` in its own storage; at 00:05 UTC the cron asks it to
  write one data point (`blobs = ["matchmaker_daily", day]`, `doubles = [tickets, distinct sources,
  top-source share]`), then it deletes the counters and the salt. Neither the salt nor any key leaves
  the Durable Object.
- `observability` stays off. A write failure never fails a request.

## 8. Page and deploy

- `GET /` serves the public page from Workers static assets (`relay/public/`, `assets.run_worker_first:
  true` so the HTTPS refusal still runs first). The page reads `/health` (commit) and `/v2/log`.
- The page board reuses the Tool's board design (owner, 2026-12-04 night): piece artwork from
  `board/PieceVectors.kt` / `PieceSet.kt` exported as SVG by a script, square shades from `Shades.kt`,
  layout from `PositionView.kt` and DESIGN.md (black background, grey squares, white pieces with a
  black outline and black pieces, rank numbers top-left and file letters bottom-right inside the
  squares, the same last-move and selection marks), compared against `mise run ui shot`, mapping
  recorded in the PR.
- Staging: `env.staging` in `wrangler.jsonc`: Worker `chess-relay-staging`, `workers_dev: true`, its
  own rate-limit namespace ids, `chess_relay_staging` dataset, the same crons.
- CI: `.github/workflows/relay.yml` runs the Relay's typecheck and tests on any PR touching `relay/`,
  and on a tag `relay-v*` deploys production with `--var RELAY_COMMIT:<sha>` when the
  `CLOUDFLARE_API_TOKEN` secret exists (the token is the owner's to create: parked). Tonight's deploy
  is the same command run from this Mac on the tagged commit.

## 9. Names (CONTEXT.md terms every builder uses)

Time Control (kinds: Correspondence, Live reserved), Deadline, Lost on time (`time_up`), Heartbeat,
Outage Grace, Play online, Find an opponent, Ticket, Matchmaker, Invite Code, Public Log, Log Day,
Log Entry, Entry Hash, Fingerprint, Witness, Redaction, Contact, Contact Invite. Code: `TimeControl`,
`Deadline`, `Ticket`, `Matchmaker`, `PublicLog`, `LogEntry`, `Clock`/`Heartbeat`. Avoid: "flag" for
losing on time, "lobby", "friend list", "ledger" for the Public Log (LEDGER.md is the repo ledger).

## 10. Overnight scope calls

- Client tonight: v2 for new Games (Play online with Find an opponent and Share or enter a code, typed
  Time Control, time_up and `ended`, `result` on the final Move, no claim on v2 Games, a one-time
  notice when Play online first opens using PV1's wording), while every existing Game keeps speaking
  v1 to its pinned major. Contact UI ("Play again sometime", contact invites) is parked: the protocol
  and Relay support ship, the phone UI waits for the owner's design review (OVERNIGHT).
- The page loads nothing from a third party (no Google Fonts, no CDN): a visitor's address must reach
  only the Relay. System fonts only.
- Production's Public Log starts empty: nothing is played on production to fill it. Staging carries
  real v2 Games played by a script, so the page can be reviewed with data.
