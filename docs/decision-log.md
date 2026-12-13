# Settled decisions: the Relay and the protocol

Copied on 2026-12-06 from yarosz/light-chess `docs/design/decision-log.md` at f981530, with ids
unchanged: every section holding a PV ruling; the sections "Branch C: v3 network", "Relay build
decisions", "Relay edge-case rulings", "The Relay's address" (W11) and "Relay limits and plain
HTTP"; and, from "v3 PR 2 (expert rulings)", the rulings W1, W7, W8, W9 and W10, which the
protocol or the Relay cite. Every other id cited here (R, B, A, T, V, the other W rulings and the
like) is in light-chess's log. New rulings about ChessFax are added here, from PV60 on.

## Branch C: v3 network (expert rulings, 2026-09-27)
Facts found (SDK source): F1 remote push exists as a silent UnifiedPush wake (enablePushNotifications,
onPushNotification); it is unproven on production LightOS, and a Tool CANNOT alert the user
(android.app blocked, no notification shade, no badge method). F2 LightWork (WorkManager) gives
one-off and periodic background jobs (15 min minimum). F3 okhttp and ktor are in ALLOWED_DEPENDENCIES
(also BouncyCastle, tweetnacl). F4 DO free tier: 100k req/day, 5 GB; WebSocket hibernation. F5 Lichess
Board API needs accounts and OAuth and has no blitz.
- C1 Transport: Cloudflare Worker + one SQLite-backed Durable Object per game. Main path is HTTPS
  request/response (POST move, GET since ply). WSS via OkHttp + Hibernation only while both are on
  screen. Lichess and SMS rejected as the v3 transport.
- C2 Correspondence first: 3 days/move default (1/3/7). The relay stamps serverTime, and timeouts are
  computed from those stamps. "Live" = the same game with both sockets open. No alerts possible;
  LightWork periodic sync every 1-2 h only while waiting on the opponent; the home screen shows
  "Your move: N games".
- C3 Invite codes: 8-char Crockford base32, single use, 48 h expiry; the creator picks colour and time
  control; a per-seat random 256-bit bearer secret in filesDir; the relay stores its SHA-256.
- C4 Protocol: append-only log with CAS on ply; bearer auth, no signatures. Entry {v, gameId, ply,
  kind(move|resign|drawOffer|drawAccept|drawDecline|claim), uci?, hash=SHA-256(FEN fields 1-4)}.
  Idempotent re-append; serverTime; GET ?since=ply.
- C5 Disagreement freezes the game ("Out of sync"); results are derived by both clients; the relay
  closes the log after resign / drawAccept by kind alone.
- C6 Privacy: invites 48 h; a DO alarm deletes 30 days after the last entry; Workers Logs off; no
  chat; friends only, no ratings.
- C7 Ops: free tier holds only if polling is kept small; relay/ in repo, wrangler, /health.
- C8 Offline: write the pending entry to filesDir first, show "waiting to send", send via a LightWork
  job with Retry; one pending entry per game; roll back on refusal.
OPEN (maintainer → Light): production push for third-party Tools? any alert/badge method planned? privacy
statement needed for a Tool that talks to its author's server?

## Relay build decisions (2026-09-28)
Taken while building relay/ (docs/protocol.md v1.0), then checked against the code by review.
- H1 `seq` (the entry's place in the log, from 1) is the compare-and-swap key and the sync cursor
  (refines C4's "CAS on ply"). `ply` is still sent and checked: +1 for a `move`, unchanged for
  every other kind, because draw, resign, claim and rematch entries don't advance the Ply. Ply
  parity is checked for `move` and `claim` only.
- H2 The Relay stamps `side` from the seat secret; the phone never sends it.
- H3 The Relay checks timeout claims: only the side not to move may claim, and only once
  `now >= T + daysPerMove × 24 h`, where T is the latest `move`'s serverTime (the Game's
  `startedAt` before the first Move). A claim at the deadline itself is accepted. The Relay does
  not refuse a `move` sent after its own deadline; once it is stored, the claim is gone.
  (Stands; confirmed and refined by R3: which late kinds stay valid, and when the window closes.)
- H4 (superseded by R2: a `rematchOffer` now needs a closed log, and a `move` with `end: true`
  closes it.) The Relay can't see checkmate, stalemate or an automatic draw, so it accepts a
  `rematchOffer` on an open log, and the offer closes the log. The phone sends one only after its
  rules core has derived a Result.
- H5 Rematch join tokens are 256-bit (43 base64url characters) and not rate-limited; they expire
  48 h after the new Game is created (E8). Only the Seat that did not offer may answer, once
  (`rematchAccept` or `rematchDecline`). `/join` refuses any `joinToken` that isn't 43 base64url
  characters, so an Invite Code can't be redeemed there around the rate limit.
- H6 A Game created with an Invite Code lives in the Durable Object named `invite:<code>`, and its
  `gameId` is that object's id, so cancel and redeem of one code are serialised by one object.
  The object's operations don't await between reading and writing the Game, so exactly one of a
  cancel and a redeem wins. A code (and so its `gameId`) can be issued again only after its Game
  is deleted. A rematch Game gets a fresh unique id.
- H7 GET events returns `status` `waiting`, `active` or `closed`. Appended entries are pushed over
  the WebSocket to both Seats. One socket per Seat: a new socket closes the old one with 4001, and
  deleting the Game closes its sockets with 4004. A Game holds at most 2,000 entries (`log_full`,
  for every kind, terminal and rematch kinds included; superseded by R4: only `move`, `drawOffer`
  and `drawDecline` are capped). `daysPerMove` is 1, 3 or 7. Redemption by
  Invite Code is limited to 10 per 60 s per client IP (F11), counted before the body and the code
  are parsed.
- H8 Wrangler's `send_metrics` is false and Workers observability is off (C6). The Relay stores
  game ids, seat secret hashes, the invite's hash (kept after redemption only to tell a used token
  from a wrong one), times and the Game Events, including a rematch offer's join token. It stores
  no IP address and no name.

## Relay edge-case rulings (2026-09-28)
Expert rulings on the Relay's edge cases, with the facilitator's defaults for the follow-up
questions. Applied in relay/ and docs/protocol.md.
- R1 Draw offers. The Relay tracks `openDrawBy` (null, white or black) from kinds alone. A
  `drawOffer` comes only from the side not to move (it has just moved; G3 "offer with your move"),
  only at ply >= 1 and only while no offer is open; otherwise `403 not_your_turn` or
  `409 draw_already_offered`. `drawAccept` and `drawDecline` come only from the side to move, and
  only while the other side's offer is open; otherwise `409 no_draw_offer`. A `move` or a
  `drawDecline` clears the offer. GET events returns `openDrawBy`.
- R2 No `rematchOffer` on an open log (supersedes H4). A `move` carries an optional `"end": true`,
  set by the mover's rules core when that Move ends the Game (checkmate, stalemate, threefold, the
  50-move rule, a dead position). It closes the log and is part of the idempotent-retry
  comparison. A `rematchOffer` on an open log gets `409 game_not_over`.
- R3 Late Moves are accepted (H3 stands): a Game is lost on time only through a claim. The claim
  window opens at the deadline and closes when any `move` from the late side is stored; the
  opponent's clock then runs from that Move's serverTime. `resign`, `drawAccept`, `drawDecline` and
  a late `move` with `end` stay valid after the deadline.
- R4 The 2,000-entry cap applies only to `move`, `drawOffer` and `drawDecline` (supersedes H7's
  "for every kind"). `resign`, `drawAccept`, `claim` and the rematch kinds are exempt. The Relay has
  no N-ply draw rule.
- R5 Request bodies are capped at 4,096 bytes (`413 body_too_large`), checked on Content-Length and
  on the bytes read, so chunked bodies are capped too. WebSocket messages are capped at 256 bytes;
  a larger one gets `{type: "error", code: "bad_request"}`.
- R6 The version check on GET events, sync, join and live is enforced from the second major; the
  per-Game pin is stored now. The Kotlin client handles `400 unsupported_version` and
  `409 version_mismatch` on every endpoint.
- Default: a timeout claim is a one-tap "Claim win on time" button, never automatic (client).
- Default: an `end` flag that doesn't match the phone's own derived Result freezes the Game as
  "Out of sync" (C5), as for any other disagreement.
- Default: GET events returns `deadline`, the serverTime at which the side to move's time runs out
  (null while waiting or closed), so both phones show the same time left.
- Implementation reading: a closed log has no open offer, so `openDrawBy` is null once the log
  closes (by `drawAccept`, `resign`, `claim` or an ending `move`). A `drawOffer` at ply 0 gets
  `not_your_turn` (nobody has moved yet). `end` is either `true` or absent; `false` is a
  `bad_request`.

## v3 PR 2 (expert rulings, 2026-09-28): W1, W7, W8, W9 and W10 only
- W1 Privacy. Once the Relay URL is set, the About line (UiCopy.PRIVACY, README) becomes: "Chess uses
  the network only for Games with a friend: it sends their Moves to its Relay, with no name or
  account, and the Relay deletes them 30 days after the last Move. Puzzles and Games against the
  computer never leave this phone." The retention clause must match what relay/ does; the maintainer
  approves the final wording (a LEDGER item). ADR 0004 "The Relay is Chess's only network, and only
  for Correspondence Games" supersedes ADR 0003's no-INTERNET sentence and its last paragraph:
  (1) Chess declares INTERNET and talks to one host, the Relay, over HTTPS/WSS only. (2) It sends a
  request only while this phone holds a Correspondence Game or an open invite, or when the user
  creates or redeems a code. (3) It sends no names, accounts or telemetry, and the Relay keeps no IP
  logs (C6, H8); Puzzles and the computer stay fully offline. NoNetworkYetTest is replaced by a test
  that a Tool with an empty correspondence store makes no transport call and schedules no LightWork
  job.
- W7 Background sync:
  - A periodic LightWork job every 1 h, only while some Game waits on the opponent (C2, V10).
  - A one-off C8 job for a pending entry, with Retry backoff.
  - syncAll also runs when the Tool opens and when Play a friend or a Correspondence Game comes on
    screen.
  - The WebSocket only while that Game's board is on screen, pinging every 5 s, closed in onAppPause:
    DEFERRED to v3 PR 3.
  - Nothing appears on the LightOS side. No push (F1).
- W8 The Relay URL is a committed constant, RelayConfig.URL, empty until the maintainer deploys (Light
  builds from the public commit).
  - Debug and emulator builds may override it with -Prelay.url, through generated source in the debug
    source set only.
  - While it is empty: no "Play a friend" entry, no LightWork job, and About keeps the old line.
  - Tests: the URL is empty or https:// (cleartext only to 127.0.0.1 in debug).
  - release-check.sh refuses a release that declares Chess's own INTERNET while the URL is empty.
    INTERNET is already merged in from the SDK, so the check keys on lighttool.toml's declared
    permissions.
- W9 Fix V9 now, before any deploy: the phone chooses its own seat secret (32 random bytes,
  base64url), sends it on redeem and join, and the Relay stores its SHA-256 (C3). A retry with the
  same secret is idempotent. Folded into protocol 1.0, since nothing is deployed and no Game pins a
  version: docs/protocol.md, relay/ with its tests, and the Kotlin client with its fake Relay. A lost
  create response is still accepted (the code expires in 48 h).
- W10 Also in PR 2:
  - A Game against the computer and Correspondence Games coexist, in separate files and owners.
  - The engine never touches a Correspondence Game: no Game Hint, no Book, no evals, and no Takeback
    (contradiction 6), enforced in code with a test.
  - mode.txt gains "friend" (D6, R4.10).
  - The user's Side at the bottom, no flip (G3). The screen-on rule is contradiction 4. The Moves
    page is allowed.
  - Back mid-send is safe (C8).
  - Copy for every Refusal in UiCopy + StripFitTest: CAP_REACHED "Finish a game first", NOT_SAVED
    "Couldn't save", NO_SUCH_GAME "Game deleted".
  - The Menu's "Your move: N" counts only Games that are the user's Move and not Stopped.
  - Before merge: a device check of LightWork in Doze on the LP3 (orchestrator, under the lease), and
    one two-phone Game in bad weather on the emulator plus a JVM fake phone.

## The Relay's address (owner, 2026-09-29)
- W11 The Relay's URL, which W8 left empty until the deploy, is `https://chess-relay.yarosz.com`:
  `RelayConfig.URL`, committed. It is a Worker custom domain on the maintainer's `yarosz.com` zone, in
  the same Cloudflare account as the Worker, bound to the `chess-relay` Worker by the maintainer's
  infrastructure code, not by wrangler: `relay/wrangler.jsonc` has no `routes`, and `wrangler deploy`
  uploads the Worker and its Durable Object migration only, so it never creates DNS. Why: the Tool
  can't change the address it ships with, and a subdomain of a domain the maintainer owns survives a
  move of account or host, which a workers.dev address (named after the account) doesn't. It is
  first-level (`chess-relay.`, not `relay.chess.`), so the zone's Universal SSL certificate covers it
  with nothing to buy. `workers_dev` is `false`: one public address, the one the Tool ships. A debug
  build still takes `-Prelay.url` for a local Worker (W8, Y3); release,
  and a debug build without it, use this URL. The URL is set before the deploy, so a release waits
  on `/health` answering there as well as on `release-check.sh relay` (RELEASING.md).
  AMENDED by PV40 (2026-12-05): the address the Tool ships from 0.7.0 is `https://chessfax.com`;
  this one stays served for 0.6.x, and the Worker is renamed `chessfax`.
  AMENDED by PV58 (2026-12-06): only release uses the committed URL. A debug build without
  `-Prelay.url`, and every benchmark build, use staging, `https://staging.chessfax.com`.

## Relay limits and plain HTTP (v3 review follow-ups, 2026-09-29)
Implementation rulings for three follow-ups of the v3 review (LEDGER). Applied in relay/ and
docs/protocol.md; the Tool is unchanged (it speaks HTTPS only, RelayConfig.URL, W11).
- L1 The rate limits key on the client address, `CF-Connecting-IP`, as `clientKey`
  (relay/src/limits.ts) reads it: an IPv4 address whole; an IPv6 address by its /64, the first four
  hextets after expanding `::`, in lowercase hex without leading zeros (`2001:db8:0:0::/64`); an
  IPv4-mapped address (`::ffff:1.2.3.4`) as its IPv4 address; anything missing or unreadable under
  one shared key. Why the /64: a subscriber holds at least a whole /64, so the full address let one
  client pick a fresh budget per request. The /64 alone does not close that hole: a holder of a
  larger delegation still gets one budget per /64 in it, which L5 bounds. AMENDS F11 and H7 ("per
  client IP" is now per client address in this sense). The shared fallback key means a Cloudflare
  fault that drops the header would limit everyone together, which fails safe; the header is always
  set on the deployed Worker. Every limit is approximate: Cloudflare's binding counts per location
  and is eventually consistent.
- L2 `POST /v1/games` is limited like a redemption: its own binding `CREATE_LIMITER` (namespace
  1002), 10 per 60 s per client address (L1), counted before the body is read, `429 rate_limited`
  with `Retry-After: 60`. Why 10: a phone creates one Game per invite or rematch offer and holds at
  most 5 (E7, F9, V13), so 10 a minute covers all five at once plus a retry of each after lost
  responses (W9: a lost create leaves an unheld invite), while a script can no longer fill the
  Relay's storage with Games at request rate. Several phones behind one carrier NAT share an IPv4
  budget; creating a Game is rare enough that 10 a minute is still ample. The Tool already shows
  `rate_limited` as "Try again in a minute" on every request.
- L3 The Worker refuses plain HTTP: a request whose URL scheme is `http:` gets
  `426 upgrade_required` ("Use HTTPS: https://<host><path>") before any other check, on every
  endpoint, `/health` included. 426 is the status RFC 2817 defined for "switch to TLS", and reusing
  the existing code keeps the protocol's error table (and the Tool's `ErrorCode`, which
  ProtocolTest checks against it) unchanged; a new `https_required` code would need a Tool
  release to name it. No redirect: a 301/302 lets a client turn a POST into a GET and follow it
  silently, and whatever secret the request carried has already crossed the network in the clear,
  so the client should fail loudly. Local development is told apart by host, not by a variable:
  plain HTTP is served only when the host is `localhost`, `127.0.0.1`, `[::1]` or `10.0.2.2` (the
  emulator's alias for the host), the set the Tool's debug build may use (Y3, W8). The deployed
  Worker is routed only by its custom domain (W11), so those hosts never reach it, and there is no
  setting to forget or to leave on in production. The vitest pool uses `https://relay.test`.
  Complements, not replaces, Always Use HTTPS and HSTS on the zone, which remain the maintainer's
  infrastructure choice.
- L4 `/v1/sync` checks each `seatSecret` is 43 base64url characters, like redeem and join (W9);
  a malformed one is `400 bad_request` for the whole batch, since no phone can hold such a secret.
- L5 (code review of L1) Redeem and create are each also limited per IPv6 /48: bindings
  `REDEEM_WIDE_LIMITER` (namespace 1003) and `CREATE_WIDE_LIMITER` (1004), 100 per 60 s, keyed by
  `wideClientKey` (the first three hextets, `2001:db8:0::/48`). A request must pass both its /64
  limit and its /48 limit; the /64 is checked first, so a request it refuses is not charged to the
  /48, and one busy /64 spends at most 10 of its /48's 100 a minute. IPv4, IPv4-mapped and
  unreadable addresses key the wide limit exactly as L1 does: the per-client limit already counts
  the whole address, so the wide one never binds there, and one code path is simpler than a skip.
  Why: ISPs delegate a /56 or /48 by DHCPv6-PD and free tunnel brokers hand anyone a /48, so under
  L1 alone a /48 holder had 65,536 /64s, 655,360 redeem guesses a minute. Against the 2^40 Invite
  Codes that is about 1.9 billion guesses over an invite's 48 hours, 1 in 583 of hitting a given
  open invite. With L5 a /48 gets 100 guesses a minute, 288,000 in 48 hours, 1 in 3.8 million per
  open invite (a lone /64: 28,800, 1 in 38 million). The odds grow with the number of open invites
  and the Cloudflare locations an attacker reaches, and a holder of many /48s or many IPv4
  addresses is not bounded; that is accepted for a Relay with no accounts. Create gets the wide
  limit too although it is a storage-fill vector, not a guessing one: without it a /48 could create
  655,360 Games a minute, which undoes L2's "not at request rate"; with it, at most 288,000
  unredeemed Games per /48 are alive at once, each deleted after 48 hours. Why 100: ten /64s' worth,
  so a /48 that is one site (a household, an office) with several phones behind it is never the
  limit before each phone's own /64 is.

## Online Games are public (owner, 2026-12-04)
Chess will publish every finished online Game in a public log, so the stance ships before the log
does, in 0.6.2. AMENDS W1 and ADR 0004's privacy line ("nothing shared"); the design is in LEDGER.md
("Who sees a Game") and gets its own ADR with protocol v2.
- PV1 About line (`UiCopy.PRIVACY_FRIENDS`), RULING (owner, 2026-12-04): "Online games are public.
  Chess will publish each finished game's moves and result, without names or the time of day. Chess
  has no accounts and doesn't ask for your name, email or phone number. Puzzles and games against the
  computer are never sent anywhere." Why: the stance first; "never asks" only for what Chess never
  collects; "never publishes" only for what the Relay holds but keeps private.
- PV2 Dates, RULING (owner, 2026-12-04): the log shows no times of day but, because a Game appears
  the day after it ends, roughly which days it was played; docs/privacy.md says so rather than "never
  when you played" (three wording reviews found that claim false in effect).
- PV3 No cut-off, RULING (owner, 2026-12-04): Games played from 0.6.2 on may be published once the log
  exists; no version cut-off is stated.
- PV4 Private contact, RULING (owner, 2026-12-04): GitHub private vulnerability reporting is on, and
  docs/privacy.md points requests about a published Game there, not to public issues. AMENDED by
  PV38: privacy.md and the public page no longer name a channel for requests about a published
  Game; the Security tab is the place to report a security problem.

## Protocol v2 (overnight, 2026-12-04)
The choices behind docs/protocol.md v2.0, ADR 0005 (Play online and the Public Log) and ADR 0006
(losing on time). The owner's rulings they build on are in LEDGER.md ("Time running out",
"Live-ready", "Strangers", "Who sees a Game", "Open design, pairwise contacts") and PV1-PV4 above.
The owner asked for the ledger's default wherever a choice was open, so every entry below is
decided overnight, owner to confirm. PV5-PV15 come from the overnight design brief. PV16-PV31 are
details the brief left open or review raised, chosen while writing the spec (the simplest rule each
time).
- PV5 v1 Games are never published. Decided overnight, owner to confirm. NARROWS PV3: Games played
  on 0.6.2 speak v1 and stay out of the log. Why: a permanent log can't unpublish, and v1 carries no
  `result` or `ended`, so a v1 entry's Result would be the Relay's guess.
- PV6 Only v2 Games with at least one Move enter the Public Log. Decided overnight, owner to confirm.
  A Game resigned or lost on time before White's first Move has nothing to publish.
- PV7 A Log Entry's Log Day is the UTC date the Game ended (its end date, not its start). Decided
  overnight, owner to confirm.
- PV8 The entry's `result` is projected from the ending: resignation, the other side wins; time, the
  other side wins; agreement, a draw; final-move, the closing Move's `result`. Decided overnight,
  owner to confirm. AMENDED by PV36 for time: the stored `timeResult`'s `result`, and the projection
  only when none was stored within the wait (PV37).
- PV9 Fail-safe: if the latest Heartbeat is more than 15 minutes old (or the `Heartbeat` Durable
  Object, named so in code because "clock" is an Avoid word, can't be reached) when a time decision
  is due, the Deadline counts as not passed and the alarm is set again 15 minutes later. Decided
  overnight, owner to confirm. Why: the scheduler itself may be down, and an outage must never lose
  a Game.
- PV10 Contacts ship as protocol and Relay support only; the phone's Contact screens ("Play again
  sometime", Contact Invites) wait for the owner's design review. Decided overnight, owner to
  confirm.
- PV11 Find an opponent pairs first in, first out among Tickets with an identical Time Control (the
  same canonical JSON). No rating, no region, no other preference. Decided overnight, owner to
  confirm.
- PV12 The Matchmaker holds at most 1,000 waiting Tickets; past that, `429 matchmaker_full`.
  Decided overnight, owner to confirm.
- PV13 A Ticket expires 7 days after it was opened, and a matched Ticket is kept 7 days for the
  waiting phone to read. Decided overnight, owner to confirm.
- PV14 The public page loads nothing from a third party (no web fonts, no CDN; system fonts only), so
  a visitor's address reaches only the Relay. Decided overnight, owner to confirm.
- PV15 A v2 loss on time has no lone-king exception: the side that ran out loses. Decided overnight,
  owner to confirm. AMENDS V4 (FIDE 6.9, a claimant with a lone king draws) for v2 Games only. The
  brief said this matched today's claim; V4 says otherwise. Why keep it: the Relay can't see material,
  so the Public Log's projected `result` (PV8) would disagree with the phones' Result for those
  Games. The alternative is to keep V4 on the phones and have the log record `ending: "time"` with
  the phones' Result sent on a later entry. SUPERSEDED by PV36 (owner, 2026-12-04): that alternative
  is the ruling.
- PV16 Order of checks on a v2 append: the seat secret, `game_not_started`, `v` and the body's
  format, idempotent re-append, then, for every kind except the rematch kinds and `contactOffer`,
  `game_closed` on a log closed by resignation, agreement or a final Move and `time_up` on a log
  closed by time or an open log past its Deadline, then `seq_conflict`, `ply`, `not_your_turn` and
  the rules for each kind. A Move stored before the Deadline whose answer was lost is never refused
  on retry, a late Move on a resigned Game gets `game_closed`, and a log closed by time keeps
  answering `time_up` (same `deadline` and `side`). Decided overnight, owner to confirm.
- PV17 A Game's end time is its closing entry's `serverTime`, or for a loss on time the moment the
  Relay closed the log. An entry whose Log Day is already sealed when it reaches the PublicLog (a
  late alarm, say) goes in the earliest unsealed day. Decided overnight, owner to confirm. Why: a
  sealed day can never change.
- PV18 `deadline` on reads is the unextended Deadline until it passes, then the extended one (the
  Relay reads `Heartbeat` only then). A phone's Time Left can grow once. The live socket sends
  nothing for a close by time; the phone reads `GET events` when the Deadline it shows passes.
  Decided overnight, owner to confirm.
- PV19 `contactOffer`: once per Seat per Game (a second gets the new `409 contact_already_offered`),
  only on a started Game (`game_not_started` otherwise), accepted on a closed log even after the
  rematch answer, exempt from `time_up` and the 2,000-entry cap, and compared on idempotent
  re-append. Decided overnight, owner to confirm.
- PV20 The Relay counts a Seat as having received an entry once a `GET events` or `/sync` answer to
  that Seat included it, or once that Seat reads with `since` at or past it (a read with `since = s`
  says the phone holds every entry up to `s`, its own appends included). An append's answer and a
  live push don't count. Decided overnight, owner to confirm. Why: only a read proves the phone
  stored what it got; the `since` rule was added after code review found that a phone never reads
  its own `contactOffer` back, so without it the halves would stay until the Game is deleted.
- PV21 Contact secret and invite ids: the secret is SHA-256 of the two halves sorted as ASCII and
  joined with `"."`; `id(n)` is the lowercase hex HMAC-SHA256 keyed by the secret over the ASCII
  decimal of `n`, from 1. `n` goes up only when a Game starts through `id(n)`, so an expired or
  cancelled invite leaves it unchanged. Decided overnight, owner to confirm.
- PV22 Contact Invite answers: `PUT` is `201`, then `200` with the same body for a retry with the
  same secret; `GET` answers only while the invite is open, `404 invite_not_found` otherwise; a
  malformed id is `400 bad_request`; the Game is stored in the Durable Object `contact:<id>`.
  Decided overnight, owner to confirm.
- PV23 Matchmaker details: a repeated `POST /v2/match` with a known secret answers the Ticket's
  state and ignores the body's Time Control; a matched Game is pinned to the older Ticket's `v`;
  `matchmaker_full` sends `Retry-After: 60`; `GET` and `DELETE /v2/match` are not rate-limited; a
  secret whose Ticket expired or was forgotten may open a new one; `GET` and `DELETE /v2/match` with
  a missing or malformed bearer get `401 bad_seat_secret`. Decided overnight, owner to confirm.
- PV24 A Game Durable Object retries sending its Log Entry from its alarm until the PublicLog
  acknowledges it; the PublicLog stores one entry per `game` hash. Decided overnight, owner to
  confirm.
- PV25 Log API: anything that isn't a sealed day gets `404 not_found`; `Cache-Control` is sent on
  `200` only; no CORS headers, deliberately (the page is same-origin, and a verifier needs no
  browser). A witness file holds the day's Fingerprint and a newline, and the workflow fails if a
  day's existing witness file disagrees. Decided overnight, owner to confirm.
- PV26 Analytics count v1 requests too, under major `"v1"`, with the route names listed in
  docs/protocol.md. AMENDS the spec's "The Relay logs nothing about requests" with a sentence on
  these counts; C6's "Workers Logs off" and H8's "observability off" stand. This is the note against
  C6 that LEDGER.md "Strangers" asked for. Decided overnight, owner to confirm.
- PV27 A v2 Game is deleted 30 days after its latest entry or its close by time, whichever is later,
  so both phones have 30 days to read a loss on time. AMENDS the 30-day rule in LEDGER.md ("Who sees
  a Game"), ADR 0004 rule 3 and C6, for v2 Games. Decided overnight, owner to confirm.
- PV28 While Find an opponent is on screen the phone reads its Ticket every 15 seconds; otherwise
  the hourly sync job reads it. Decided overnight, owner to confirm.
- PV29 A v2 Game also closes by time on a read after its Deadline and from the Game Durable Object's
  alarm, set at the Deadline. Decided overnight, owner to confirm. DEPARTS from LEDGER.md "Time
  running out" ("a check when the request arrives, no timer"). Why: an abandoned Game must end and
  enter the Public Log without any request. The `time_up` check on arrival is unchanged. The spot
  check that the Heartbeat sees real gaps is still open (ADR 0006).
- PV30 docs/privacy.md says Games started with Chess 0.6.2 or older (protocol 1) are never
  published. Decided overnight, owner to confirm. AMENDS PV3's "no version cut-off is stated": it
  narrows the approved wording in the safe direction, telling players what PV5 already rules.
- PV31 The Public Log's `first` day is the UTC date of the first heartbeat after the first v2
  deploy: the 5-minute cron asks the PublicLog to write its `log_meta` row if absent. Until then
  `GET /v2/log` answers `first: null`, and the PublicLog acknowledges no entry (the Game retries,
  PV24); an entry whose Log Day is before `first` goes in the earliest unsealed day. Decided
  overnight, owner to confirm.
- Kept: the term Correspondence Game, though a Live Time Control is reserved. If live play is ever
  built, the term needs a pass. Decided overnight, owner to confirm.
- PV32 A rematch of a v1 Game is created on v1, so an opponent still on 0.6.x can accept it; like
  every v1 Game it is never published (PV5). A rematch of a v2 Game stays v2. Decided overnight
  (orchestrator, PR 53 review), owner to confirm.
- PV33 A Game from Find an opponent has no Invite Code, so its Opponent Label is the first four
  characters of its gameId in upper case (`Correspondence.matchedLabel`). Decided overnight, owner to
  confirm or rename.
- PV34 The Witness is the orphan branch `log-witness`, written only by
  `.github/workflows/log-witness.yml` through GitHub's contents API, outside the PR flow (it is data,
  not code). Decided overnight, owner to confirm.
- PV35 The Relay runs without its Analytics Engine binding until the owner enables Analytics Engine
  on the Cloudflare account (an account setting); the code writes nothing without it, and
  re-enabling is one `analytics_engine_datasets` entry per environment in `relay/wrangler.jsonc`.
  Decided overnight. AMENDED (owner, 2026-12-05): Analytics Engine is enabled on the account and
  both datasets are bound in `relay/wrangler.jsonc` (PR 60); the binding stays optional in the code.

## V4 for v2: the Result of a Game lost on time (owner, 2026-12-04)
Protocol 2.0 is amended in place: no v2 phone has shipped and production's Public Log holds no Game.
- PV36 RULING (owner, 2026-12-04): restore V4 for v2. SUPERSEDES PV15; AMENDS PV8 for time and
  ADR 0006. The Relay still decides that time ran out; a phone supplies the Result, as ADR 0002
  intends. Rule (rules core, `LostOnTime`): if the side that did not run out has only its king, the
  Game is drawn (`DrawReason.INSUFFICIENT_MATERIAL`), else it wins on time; V4's exact case, no
  helpmate search, the same as a v1 Timeout Claim. Wire: a new kind `timeResult` (`result` and the
  current Position's `hash`), accepted only on a v2 Game closed by time, from either Seat, once per
  Game; the Game's state is checked before `result` (another `timeResult` gets `409 game_closed`
  whatever its `result`); `result` must be the win of the side that did not run out or a draw
  (`400 bad_request` otherwise); exempt from `time_up` and the 2,000-entry cap; no new error code.
  `ended` for time carries `result` once one is stored. The phone that first reads the close appends
  it through the pending entry (saved first, sent with retry); the other phone, or one whose own
  `timeResult` gets `game_closed`, compares the stored `result` with its own, and a mismatch is "Out
  of sync" (C5). Only `ended.result` and the log entry are compared, never the Public Log's entry.
  A draw on time shows the copy a v1 claimant with a lone king already gets ("Draw: dead position").
- PV37 A Game closed by time sends its Public Log entry when a `timeResult` is stored, or 3 days
  (`TIME_RESULT_WAIT_MS`, counted from the close by time) after the close if none is, whichever
  comes first; without a report the entry's `result` is the plain projection. A `timeResult` that
  comes later is still accepted and sets `ended.result`, but the entry already sent never changes.
  `endDay` is the close's day number and the Log Day follows PV17 (the close's UTC date, or the
  earliest unsealed day if that date is sealed), so a 3-day wait often lands the entry on a later
  Log Day. Decided by the orchestrator from the owner's "a few days"; confirmed by the owner,
  2026-12-04. Why: long enough for a phone that is off for a weekend to read the close and report;
  short enough that the log is not held open for long. AMENDED by PV86: a Game the Relay judges
  is sent at the close with the time rule's Result; the wait holds for the others.
- PV38 RULING (owner, 2026-12-04): docs/privacy.md stops promising that published Games are kept
  indefinitely and stops pointing to a channel for requests about a published Game (AMENDS PV4; the
  Security tab stays, for security problems); a Game appears "as early as the day after it ends"
  (true for PV37's wait without naming it). It still says online Games are public and what a log
  entry shows. Why: the log is a technical display of the Relay's activity, not a record with
  removal terms, and the edge case does not need its own sentence. The in-Tool line
  (UiCopy.PRIVACY_FRIENDS) already said neither and is unchanged.

## Log codes (owner, 2026-12-04)
- PV39 RULING (owner, 2026-12-04; AMENDS N17, N21): log codes ship in 0.7.0. A finished v2 Game with
  at least one Move (PV5, PV6) shows a Log code, three words that find its entry in the Public Log,
  on the phone and on the public page (relay/public, its own PR). The words are the EFF short word
  list 1, verbatim, pinned by its SHA-256; the code is 3 words from the first 40 bits of the entry's
  `game` (docs/protocol.md "Log code", with the vectors). A presentation of `game`, not a wire
  field: no protocol version change. A label, not a secret (never called a key, password or secret),
  and never presented as a backup of the Game (PV38). Phone placement, decided in the PR (owner to
  confirm): the last line of the finished Game's Menu, grey and text only, after Pieces, as the
  Puzzle board's id lines (N18); and the same line in Games Review's Menu, since the Game leaves
  Play online 48 hours after it ends (V10), before its entry may appear. "Log code: ebay paper
  spout" fits one Menu line for nearly every code; the code's spaces are no-break spaces, so the
  rare code too wide breaks after "Log code:" and keeps its three words together. About and NOTICE
  credit the word list (EFF, CC BY 4.0).

## ChessFax (owner, 2026-12-05)
- PV40 RULING (owner, 2026-12-05; AMENDS W11): the service's name is ChessFax (one word), and its
  address is https://chessfax.com. Chess 0.7.0 ships it as `RelayConfig.URL`. The old address,
  https://chess-relay.yarosz.com, stays bound to the same Worker and served indefinitely: 0.6.x
  phones ship it, and old links name it. A Game's identity holds no host, so a Game started at one
  address continues at the other. "Relay" stays as the server's role (CONTEXT.md **Relay**, the
  ADRs, "the relay" in docs/privacy.md); "Chess Relay" as a product name goes. chessfax.com is a
  custom domain of the production Worker, bound through the Cloudflare API, with the same WAF
  rate-limiting rule as yarosz.com's (60 requests per 10 s per IP and data center, Block 10 s).
  The brief first kept the Worker script, Durable Object class, Analytics Engine dataset and branch
  names, because a renamed Worker script would start with empty Durable Objects; the owner then
  preferred to rename them ("I'd prefer to rename them if we can"), and a transfer migration moves
  the classes with their state. So: Workers `chess-relay` -> `chessfax` and `chess-relay-staging`
  -> `chessfax-staging`; Analytics Engine datasets `chess_relay` -> `chessfax` and
  `chess_relay_staging` -> `chessfax_staging`, started fresh (hours of history); classes
  CorrespondenceGame, Heartbeat, PublicLog and Matchmaker keep their names and move by a `v3`
  migration with `transferred_classes` from the old script. A new script's migrations list holds
  only `v3`: listing `v1` and `v2` again would create empty classes, and a transfer into an existing
  class is refused. Rate limiter `namespace_id`s stay (1001-1006, 2001-2006): bindings with the same
  id share counts across Workers, which carried the counts over. The `log-witness` branch and the
  repository keep their names. Staging was moved first, as a rehearsal, on 2026-12-05 (every
  namespace id, the Public Log and its Fingerprints unchanged); production moves by the runbook in
  relay/README.md "Renaming the Worker", never by a `relay-v*` tag.

## Outage wording (owner, 2026-12-05)
- PV41 RULING (owner, 2026-12-05; AMENDS W9, W10): during a ChessFax outage (a 5xx, Cloudflare's own
  429 for its daily limit, 1027, a timeout while the phone is online) nothing reads as the player's
  fault or as a loss. A Pending Entry (a Move, a draw offer, a resignation, a rematch answer, an
  invite cancel, a Ticket, a Seat) shows "Saved · sends when online" when the phone has no network,
  "Saved · sends when ChessFax answers" when the phone is online and ChessFax answered with something
  that isn't the protocol or didn't answer in time, and "Saved · will send" when the phone can't
  tell; Retry stays beside it, and sending is automatic either way. "Not sent" goes: no Pending
  Entry is left unsent without a retry (a Stopped Game shows its stop; a Seat refused for an update
  shows "Update Chess"); "Offer not sent", a draw offer the Game rolled back, stays. On a board the
  status is one title line (StripFitTest): "Saved · sends when ChessFax answers" doesn't fit, so the
  board shows "Saved · will send" for it, and the list, Find an opponent and the invite page show it
  whole. A request that needs an answer now (Find an opponent, Create code, Join game, an action on a
  Game) shows "No connection" with no network, "ChessFax can't be reached" when the phone is online,
  and "Couldn't reach ChessFax" when it can't tell (a request was tried; no cause named); a passed
  v2 Deadline the phone couldn't confirm shows the same words, never a loss. The phone tells the
  cases apart by whether a response arrived (`RelayClient.answered`: a 2xx JSON body or a 4xx in the
  error shape is an answer) and, with none, by light-sdk's `LightConnectivity` (Light's plugin
  blocks `getSystemService` and `Context`, but the SDK exposes the network state, and
  ACCESS_NETWORK_STATE is already merged into the APK by Light's SDK libraries: Chess declares no
  permission for it, and `ToolMetadataTest` still pins one, INTERNET). The network state only
  chooses words and is never sent. The public page's errors for a log it can't read add "Games in
  progress are safe; they continue when ChessFax is back." (not to "The log is not published yet.").
  Known limit (PR 63's review): `LightConnectivity`'s `isConnected` checks
  NET_CAPABILITY_INTERNET only, not that the network was validated, so on Wi-Fi without internet,
  or behind a captive portal that never answers, a request that times out reads as "ChessFax can't
  be reached" rather than "No connection". The words still promise nothing false (the Move is
  saved and sends), so it stays.

## Built to stand alone (owner, 2026-12-05)
- PV42 RULING (owner, 2026-12-05): ChessFax is built so that it could leave this repository, and the
  code shows it. Direction, not an ADR (owner's request): chessfax.com is the Commons, where any
  client that passes the vectors plays, the Tool being the first; `<name>.chessfax.com` may later
  host tenants, groups with their own Public Log, day chain and Matchmaker pool. No tenant or
  subdomain is ever named after Light (no permission). What changed:
  - `protocol/` holds what both sides read: the EFF word list (the single source; the phone's
    asset and the page's copy are checked byte-identical to it by `LogCodeTest`,
    `scripts/relay-page-test.mjs` and `scripts/boundary-check.sh`), the digest, Log Entry and Log
    code vectors as JSON, `limits.json` and `commons.json`. `docs/protocol.md` stays in `docs/`
    (about thirty files link to it there; `ProtocolTest` still reads its tables) and moves with
    `protocol/` if ChessFax moves.
  - `scripts/boundary-check.sh`: nothing under `relay/` (or the relay's scripts) reads `tool/`,
    nothing under `tool/` reads `relay/`. Two Tool tests read `relay/` before (`BoundaryTest` read
    `wrangler.jsonc` for the address, `ProtocolTest` read `src/protocol.ts` for two limits); both
    read `protocol/` now, and the Relay's tests hold `wrangler.jsonc` and `src/protocol.ts` to the
    same files. It runs in the `ci` and `relay` workflows and in `scripts/ci.sh`.
  - `community(url)` in relay/src/community.ts returns the Commons for every host. The PublicLog
    and Matchmaker Durable Object names come from it, and the Commons' are exactly `log` and
    `matchmaker`, the names stored data already lives under, so nothing moves (a test). The
    Heartbeat stays one for every community. A Game publishes to the Commons' log; a Game in a
    tenant would carry its community.
  - Reserved names: no tenant may be named play, www, api, staging, status, admin, mail, docs,
    help, blog, dev, test, app, cdn, assets, log, relay, light, or any name starting with
    "chessfax" (`RESERVED_NAMES`, with a test, and relay/README.md). A laptop web client's primary
    address would be chessfax.com/play, the API's origin (no CORS); play.chessfax.com may later
    redirect there.
  - docs/privacy.md (owner wording): "The relay may count totals, such as how many Games finished
    each day," becomes "The relay may count totals about how it is used, such as how many Games
    finished each day,"; nothing else in the sentence changes.

## A waiting Move on the board (owner, 2026-12-05)
- PV43 RULING (owner, 2026-12-05; AMENDS F11, PV41): on a Correspondence Game's board the user's
  Move that the Relay hasn't stored (chosen, "Sending", or a Pending Entry, "Saved · will send") is
  drawn as played: the Position after it, its capture in the Captured Pieces row, and the last
  Move's corner marks without the last-move shade (DESIGN.md "Marks"). Before it, a sent Move
  vanished from the board until the Relay stored it, which during an outage looked like a lost
  Move. The least-new mark was chosen over a dashed or lighter mark (new strokes or a new shade
  for `ShadesTest`) and over the selection's border (it would read as a piece picked up): the
  corners alone read as the last Move, not yet filled in, and every floor they need already holds
  (MARKER on the light and dark squares). A chosen Move takes the same mark, so every Move not yet
  stored looks one way; the strip's title tells them apart (its SAN with Send, "Sending", PV41's
  "Saved" words). Once stored, the shade comes in; a refusal (rolled back, `time_up`) returns the
  board to the Relay's Position, as before. The board takes no second Move while one waits (the
  Game is not the user's Move until the Relay stores it). A Stopped Game's board shows the
  Relay's Position, since it sends nothing. Undo is the chosen Move's only (F11); a Pending Entry
  has Retry, as before. Two smaller findings from PR 63's review: a rematch tapped while the
  phone's own `timeResult` (PV36) waits sends that entry first, and the refusal's words are that
  request's (PV41), so the copy is honest as it is (a test holds it); and no Relay route
  rate-limits an append (`rate_limited` comes from creating, redeeming and matching only; a WAF 429
  is Cloudflare's page, read as no answer and kept pending), so `flush`'s roll-back of a refusal
  the log doesn't explain has no retryable case to spare today.
  Confirmed (owner, 2026-12-05): the corner marks alone for a chosen Move that the Relay hasn't
  stored, after comparing screenshots of the same Move (1.d4 e5) in the build before PR 64 and the
  build after it. A unit test in `FriendOwnerTest` holds that a sent Move stays on the board
  in every state the owner publishes, from Send through "Sending", a failed send, "Saved · will
  send" and Retry to stored.

## "Update Chess" is lifted by an updated Tool (2026-12-05)
- PV44 (2026-12-05; AMENDS V6; from PR 67's review): a Correspondence Game stopped as "Update Chess
  to continue this game" (HaltReason NEEDS_UPDATE) kept its Pending Entry, but nothing ever cleared
  the stop, so after the user updated Chess the Game stayed Stopped and the entry never sent. Now
  the stop records the Tool's version that made it (`Halt.toolVersion`, `UiCopy.VERSION`, which
  `ToolMetadataTest` holds equal to `versionName` in `tool/lighttool.toml`). When `Correspondence`
  loads `correspondence.json`, it lifts every NEEDS_UPDATE stop whose version differs from its own;
  the next sync then sends the Pending Entry and reads the Game as for any other Game (V7 conflict
  recovery applies), and a Game this version still can't read stops again, recorded with this
  version. The same version opening again sends nothing and makes no request. Out of Sync, Gone and
  Seat lost stops are never lifted. A NEEDS_UPDATE stop saved before the field existed has no
  version, which counts as another version, so it is read again once. The Tool's version was chosen
  over the protocol majors it speaks: a release that learns a new entry kind or error code may keep
  the same majors. A rebuild with the same `versionName` does not lift the stop.

## The Public Log page: no hover text over the Games, one search box (2026-12-05)
- PV45 RULING (owner, 2026-12-05): on the ChessFax page, hover text covered too much of each Game
  and elsewhere repeated what was on screen (a review of every tooltip, at 1280 and 390 wide, with
  touch). Now:
  - Tooltips show for the mouse and the keyboard only, never after a tap. Game rows, calendar days,
    the strip's figures and the Games-per-day chart have none, and the figures are no longer Tab
    stops. The panel's chips keep theirs.
  - A Game row shows its Move count beside its days ("4 Moves · 2 days"). The time control and the
    Log code, labelled "Log code", show under the board.
  - "verified" (or "does not match", with its reason in words) in a day's heading goes to that
    day's Fingerprint chip. The day shown has its chip outlined, and a line under the row spells out
    its Fingerprint and the day before's in full. A chip opens its day.
  - In the search box one letter changes nothing yet ("N" may start Nf3 or a word).
  - One search box takes first Moves or a Log code. Text with a digit or castling is Moves; other
    text is a Log code. `?q=` and the older `?code=` both fill it. A search's heading is the number
    found ("1 Game"), not the typed text again.
  - The privacy note on the search boxes is gone; the panel says the search runs in the browser.
  - The strip's figure reads "70 days"; "Days sealed" stays the calendar's label (owner's).
  - The Games-per-day chart at the top right stays (owner: "I like it"), with no hover text.
  - Big numbers have a thousands separator; the calendar and the Fingerprints row fade at an edge
    with more beyond it; a tap shows no highlight flash.
  - The samples: a Game that ends on its last Move ends that day (it read one day later).

## The Public Log page: Games listed while a Log code is typed; search at scale (2026-12-05)
- PV46 RULING (owner, 2026-12-05): a Log code found nothing until all three words were typed, so
  after "tint" the page looked empty and gave no reason to type the rest. The owner: every start
  must work ("t", "ti", "tin", ...), and a start that a first Move also has ("e", "n") shows both kinds
  of match. Now:
  - A Log code search lists the Games whose code starts with what is typed, from the first letter
    on, and narrows as more is typed. A word ends at a separator; "yo" stays open for "yo-yo". A start
    that no listed word has turns the box red and names it ("not in the word list: zzz").
  - One word with no digit that can start a first Move (a file or a piece letter, then perhaps "x"
    and a file: "e", "n", "exd") lists two groups, labelled with their counts: "First Move" (any
    case: "n" finds Nf3 and Nc3), then "Log code". Each group shows at most 50 rows, so a common
    first Move cannot hide the codes, and a Game in both groups counts once in the heading. Text
    that is only separators ("-") searches nothing. This replaces PV45's one-letter wait.
  - The search box turns off autocorrect and auto-capitalisation, which on a phone changed list
    words ("ritzy") into other words.
  - Search by Moves replays only the typed number of Moves instead of every whole Game, and keeps
    openings of up to 8 plies (4 Moves) by their UCI; a longer typed opening is replayed for each
    Game, which past about 100,000 Games makes such a search take seconds (see Open below). A Game
    whose replay stops before the typed Moves no longer matches them; the browser gets a turn about every 50 ms instead of after every 1,000 entries.
  - `?sample=huge&times=N` (N up to 40) builds the stress sample with N times as many Games.
- Measured (headless Chrome on a Mac, `?sample=huge&times=N`):

  | Games | First search (reads the log) | Each later search | First-Move search, before | Memory |
  |---|---|---|---|---|
  | 25,350 | 0.4 s | 0.14 s | 5.8 s | 148 MB before |
  | 101,400 | 0.9 s | 0.07-0.11 s | 22.6 s | 220 MB (548 MB before) |
  | 1,014,000 | 9 s | 0.65-0.83 s | (not run) | 1.6 GB |

- Open: past about 100,000 Games the page should not read the whole log. The plan when the log
  nears that size: the Relay publishes, per sealed day, small search files derived from the day
  (Log code number and entry hash, grouped by the code's first word; first Moves with their counts),
  which anyone can rebuild from the log to check them. The page then reads one group's file and the
  days it names, never every day.

## Merkle day records and a restarted Public Log (owner, 2026-12-06)
- PV47 RULING (owner, 2026-12-06), ADR 0007: a day record listed every Entry Hash of its day, so
  showing that one Game is in a day needed the whole day (about 2 MB at 30,000 Games a day), and
  search read the whole log (PV46's Open). The owner approved ADR 0007: "we could essentially
  'start' the relay after we establish the merkle root... we dont ever need to show the old one".
  Resolves PV46's Open together with `/v2/find` (ADR 0007 section 3, the next PR). Now:
  - A day record is `{"day","prev","count","root"}`. `root` is the RFC 6962 Merkle Tree Hash
    (SHA-256) of the day's Entry Hashes in ascending order; `count` includes redacted entries. The
    Fingerprint is still `sha256hex` of the canonical record, and `prev` still chains the days.
  - An inclusion proof (RFC 6962's audit path, about log2(count) hashes) shows one entry is in a
    day without the rest of it. `GET /v2/log/{day}/{h}` serves one entry with its position, proof
    and the day's record and Fingerprint. `GET /v2/log` gives each day's `prev` and `root`, so the
    chain is checked with no entries.
  - RFC 6962 is used unchanged, so its published test vectors check the code, and its split rule
    duplicates no leaf.
  - The log restarts: the Commons' `PublicLog` is the Durable Object `log-2`, whose first day is
    the deploy's UTC day. The first log (Durable Object `log`, 2026-12-04 and 2026-12-05, no
    entries) is never served or sealed again; its witness files stay on `log-witness`. This was
    possible only because no Game had entered the log; once one has, a format change starts at a
    cutover day instead (ADR 0005: the log is permanent).
  - The page, the Worker and `scripts/verify-log.mjs` share one Merkle implementation,
    `relay/public/merkle.js`. The witness workflow still writes one Fingerprint per day.

## The 3-day wait in the privacy statement (owner, 2026-12-06)
- PV48 RULING (owner, 2026-12-06; AMENDS PV38): docs/privacy.md names PV37's wait. Its sentence
  "Because a Game appears after it ends, the log shows roughly when it was played." becomes "A Game
  appears in the log the day after it ends, or up to 3 days later if a player ran out of time, so the
  log shows roughly when it was played." Ships in 0.7.0. Why: the statement and the page said "the
  day after it ends", and a Game lost on time with no `timeResult` appears up to 3 days later; the
  owner accepted naming it ("That's fine honestly").

## About names ChessFax (owner, 2026-12-06)
- PV49 RULING (owner, 2026-12-06; AMENDS PV1): the privacy line (`UiCopy.PRIVACY_FRIENDS`, on About
  and in Play online's Menu) says where Games are published: "Chess will publish each finished game's
  moves and result on ChessFax (chessfax.com), without names or the time of day." The rest of PV1's
  wording is unchanged. Ships in 0.7.0. Why: since the service was named (PV40) only
  docs/privacy.md said where the log is; the phone said Games are published but not where.

## The Public Log page: who makes this, in the panel (2026-12-06)
- PV50 RULING (owner, 2026-12-06): the footer's two lines (ChessFax is independent of Light; the
  coffee link) ran together with the page above them. They move to the end of "What is this?",
  under "Who makes this", and the second line names the Tool "LightChess" with a link to its
  repository: "LightChess is free. If you enjoy it, you can buy me a coffee." The footer stays empty
  and hidden, and shows only on staging and local hosts, where it holds the sample switch. The owner
  chose "LightChess" after being told the name puts Light's name in the product's name beside the
  notice that Light does not make or endorse it; the notice's wording is unchanged.

## Test Games go to staging, at staging.chessfax.com (owner, 2026-12-06)
- PV58 RULING (owner, 2026-12-06; AMENDS W11, Y3): every test Game goes to the staging Relay. The
  owner: "can we make that the default for all testing? game logs go to staging with the exception
  of our famous games easter egg?" Production's Public Log on chessfax.com is permanent (ADR 0005),
  so it gets only real players' Games and the famous Games the owner plays on purpose, on Light-signed
  release builds.
  AMENDED by PV84 (2026-12-11): the remaining famous Games play on the two Chess emulators, still on
  Light's signed release build, paired by friend code.
  - Staging's address is `https://staging.chessfax.com`, a custom domain bound in the Cloudflare
    dashboard to the `chessfax-staging` Worker, like chessfax.com (wrangler.jsonc keeps no routes).
    The owner chose it over committing the workers.dev address, which carries the account name, and
    over a setting kept on each machine. "staging" is a reserved name (PV42), so no tenant can take it.
  - Only release, the build Light makes, talks to `RelayConfig.URL` (`https://chessfax.com`): its
    `BuildConfig.RELAY_URL` stays defaultConfig's `""`. Debug builds default to staging, and their
    `-Prelay.url` may name a local Worker; Gradle refuses any other URL, production included
    (chessfax.com, any `<name>.chessfax.com` but staging, chess-relay.yarosz.com). Benchmark builds
    use staging.
    One rule, the narrow one (review of PR 82): a test build's Relay is staging or a local Worker
    (`http://` to 127.0.0.1, localhost or 10.0.2.2, with an optional port), nothing else. It lives
    once, as `testRelayPattern` and `isTestRelay` in `tool/build.gradle.kts`, which travels with
    `tool/` into Light's builder (a root `buildSrc` would not); `isTestRelay` also requires a host
    that `java.net.URI` parses, so `https:///chessfax.com` is refused. The tests read that line and
    run it (`TestRelay` in tool/src/test): `BoundaryTest` runs the script's own pattern over
    production, look-alike and three-slash URLs, finds the script's `isTestRelay` word for word, and
    checks that a debug build resolves to a URL the rule allows and that the build script gives release
    no `RELAY_URL` of its own (the debug check is skipped under `testReleaseUnitTest`).
    `RelayEndToEndTest` (`-Drelay.e2e`) and `SecondPhoneTest` (`-Drelay.phone`), which play real
    Games, refuse any URL the rule refuses. `ToolMetadataTest` and
    `scripts/release-check.sh relay` (W8) still read the committed `RelayConfig.URL`, unchanged.
  - `relay/scripts/play-games.mjs` and `scripts/relay-smoke.mjs` default to staging, and still refuse
    production (relay-smoke without `--full` creates and cancels one v1 Game, which never enters the
    log, so it stays allowed there). `--full` now accepts staging.chessfax.com. The relay workflow's
    post-deploy check uses staging.chessfax.com instead of the workers.dev address it read from
    wrangler's output.
  - Not changed: the Relay itself. The page's sample switch still shows only on hostnames starting
    `chessfax-staging.` and on localhost, so not on staging.chessfax.com.

## IP addresses: scrambled in the Relay, and a true statement (2026-12-06)
- PV59 RULING (judge session for the owner, 2026-12-06; AMENDS docs/privacy.md of PV48): the Relay
  keys every rate limit and the Matchmaker's daily count by an HMAC-SHA256 of the grouped address
  (IPv4 whole, IPv6 /64 and /48) under a random key that the one `AddressKey` Durable Object holds in
  memory only, replaced on the first call of each UTC day and whenever the object is evicted.
  `clientKeys` in src/address-key.ts is the only reader of `CF-Connecting-IP`. The Matchmaker's
  stored daily salt is removed. Why: a SQLite-backed Durable Object's storage can be restored to any
  point in the last 30 days (Cloudflare's point-in-time recovery), so a key written there, even if
  deleted, could be read back for 30 days; a Worker secret combined with the day could be
  recomputed. docs/privacy.md now names Find an opponent, the scrambling, what Cloudflare records
  (request record and blocked-request record, 31 days by Cloudflare's documentation), the batched
  sync, the 30-day storage history, and a GDPR Article 13 section with privacy@chessfax.com as the
  private contact. Wording approved by the judge session; the owner sets the approval date. Open
  with the owner: a promise not to look up addresses in Cloudflare's record.

## Opening names by Position, and famous Games (owner, 2026-12-08)
- PV61 RULING (owner, 2026-12-08): the page's hand-written table of 35 opening names, matched on the
  first Moves in SAN, named a Game by its Move order: Byrne–Fischer 1956 (1. Nf3 Nf6 2. c4 g6 3. Nc3
  Bg7 4. d4) read "Réti Opening" and Fischer–Spassky 1972 game 6 (1. c4 e6 2. Nf3 d5 3. d4) "English
  Opening", though both reach well-known Positions of other openings. Now:
  - Names come from Lichess's chess-openings list (github.com/lichess-org/chess-openings, CC0-1.0),
    pinned to one commit and kept with its own spelling and names ("Sicilian Defense: Najdorf
    Variation"). `scripts/openings.mjs` builds `public/openings.json` from it, and `--check` holds
    the committed file to the pinned commit.
  - A Game's opening is the name of the last Position of the Game that the list names, by Position
    (placement, side to move, castling, a playable en passant), not by Move order. A Position a
    line of the list only passes through takes the name of the last named Position before it on
    that line. A Game that reaches none reads "Other first moves" (only a Game with no Move, since
    the list names every first Move); while the list cannot be read, "Opening not named".
  - The page reads `openings.json` and `famous.json` with the first Log Day it shows, never before.
  - A famous Game's label is shown when a Log Entry's Moves are its whole score, Move for Move, and
    the entry ended the same way: by checkmate for a score that ends in mate, by the same side's
    resignation otherwise, with the same Result. One ply more or less, or another ending, gives no
    label. The label is the Game's name, if it has one, then its players, place and year ("The
    Immortal Game: Anderssen–Kieseritzky, London 1851"; "Lasker–Bauer, Amsterdam 1889"). It
    replaces the opening name in the list of Games and heads the replay's first and last captions.
  - Famous Games are added to `public/famous.json` only by pull request, each score agreeing Move
    for Move with at least two published sources cited in the entry. Labels name only the
    historical players, never the Log's: a Log Entry still carries no name (ADR 0002, ADR 0005).
  - Not yet: a label for a Game that follows a famous score for some Moves and then leaves it. To be
    designed; `famousOf` finds a score by its Moves so that reading can be added. (PV63.)


## Famous Games followed (2026-12-08)
- PV63 RULING (owner, 2026-12-08; tried on staging, then confirmed with the 10-Move floor and the
  gold shading): a Log Entry that follows a famous Game for a while and then leaves it says so.
  Every famous Game opens with a well-known line, so sharing its opening is no claim at all.
  - A famous Game leaves the opening list at its first Position the list does not name
    (`famousLeaves`). A Log Entry follows it when, ply by ply, every Position is the famous score's
    Position at the same ply, from a ply no later than that exit (so a Game that reached the
    theory by another Move order, a transposition, still follows), to a depth at least
    `FOLLOW_PAST` = 4 plies (2 Moves) past that exit, and at least `FOLLOW_FLOOR` = 20 plies (10
    Moves) in all (owner, 2026-12-08). Without the floor, Lasker–Bauer and Ed. Lasker–Thomas, which
    leave the list at ply 3, were "followed" by any Game playing 1.f4 d5 2.e3 Nf6 3.b3 e6 4.Bb2, an
    ordinary start; matching a famous score Move for Move to move 10 is roughly one in millions per
    Game, so the label now means a deliberate replay or deep book. The floor changes nothing for
    Fischer–Spassky game 6, still in the list until ply 23. Opening theory alone never follows anything,
    and while the list cannot be read nothing does. An entry that replays the score whole and ends
    the same way keeps its famous label (PV61) instead.
  - When two famous Games qualify, the deeper match wins, then the older Game.
  - Shading: a famous Game's row and caption are gold (`--famous`), bright with a bar and a faint
    tint for a whole replay (PV61), muted with a fainter bar for a follow. Green and red keep their
    meanings (verified, failed), so gold cannot be read as either.
  - Wording: "Follows the Opera Game to 12…Rd8", naming the last shared Move with its number
    ("8.Nh4" for White, "12…Rd8" for Black); a Game with no name is named by its players ("Follows
    Lasker–Bauer to 38.Qxd3"); an entry that played the whole score and then went on or ended
    another way reads "Follows Lasker–Bauer to its last Move". It replaces the opening name in the
    list of Games and heads the replay's captions; the opening name stays in the first caption. The
    first Move off the score carries a mark in the replay's Moves and the caption "Leaves the Opera
    Game here".
  - Search: three letters or more of a famous Game's name or players ("Immortal", "opera",
    "Fischer"), read without case or accents, list the entries that replay or follow it, under
    "Famous Game", before any Log code starting the same way.

## Staging visible only to the owner (2026-12-08)
- PV62 RULING (owner, 2026-12-08; AMENDS PV58): staging.chessfax.com is behind a Cloudflare Access
  self-hosted application. Its policies: the owner's address (one-time PIN), and one service token
  for machines (Service Auth). chessfax-staging's workers.dev address is turned off, since it would
  bypass Access. Scripts, the relay workflow and the Tool's debug builds send the token's two
  headers to staging.chessfax.com only, read from the environment or a local Gradle property; never
  from a committed file, never to production, never in a release build. Why Access and not a
  tailnet: the Light Phone III cannot join one, and a Worker is not a host Tailscale can front. The
  page's sample switch now shows on staging.chessfax.com (it keyed on the workers.dev hostname).
## The referee (plan 2 phase A, coordinator defaults, 2026-12-08; owner may override)
- PV67 RULING (coordinator default under the owner's "get plan 2 to done without waiting on me",
  2026-12-08; AMENDS ADR 0002; protocol v3.1): the Relay judges every append before it stores it,
  by calling the rules module of the Game's kind (`src/rules/`); it holds no rules of its own. The
  chess module is the page's `public/chess.js`, held to `protocol/vectors` by
  `scripts/rules-conformance.mjs`, stepped from a state stored with the Game (the first four canonical
  FEN fields, the halfmove clock, the repetition keys since the last pawn Move or capture). It checks a
  Move's legality, its `end` and `result`, a `timeResult`'s `result` (the time rule), and every
  entry's `hash`. Rulings within it:
  1. A refused entry is not stored, the mover's clock keeps running, and the client gets `422`
     `illegal_move`, `wrong_result` (adds `result`) or `wrong_hash` (adds `hash`), in that order, after
     every 3.0 check. No other penalty in phase A; the conduct count (phase C) will count Games lost
     on time after a refusal.
  2. A stated Result the rules disagree with is refused the same way; the Game goes on.
  3. The `hash` is judged too: a false one freezes the honest phone as "Out of sync", which ends its
     play as surely as an illegal Move.
  4. A Game with no state (created before the referee) or a stale one (after a rollback to a Relay
     without it) is rebuilt from its entries when it has at most 150 Moves; otherwise, or when its
     stored entries are refused, it is marked not judged and keeps 3.0's checks.
  5. A module that throws never refuses: the entry gets 3.0's checks, and the next append rebuilds
     the state (rule 4), so one failure does not end judging for the Game. A state rebuilt for an
     entry that is then refused is kept, so a refused retry does not replay the Game again. Analytics counts `referee_refused:<code>`, `referee_unjudged` and `referee_failed`.
  6. The SHA-256 of the digest is computed synchronously (`src/rules/sha256.ts`), so no await splits
     a check from its write.
  Why: a public protocol invites hand-written clients, and a client that cannot check its Opponent
  (a fax machine, a gateway) cannot defend itself; the phones' own checks stay as a second line.
  Measured in workerd (`test/rules/cpu.test.ts`, 2,799 appends of games.json): judging one append
  takes p50 0.04 ms, p99 0.18 ms, max 0.72 ms of CPU; rebuilding 150 Moves takes about 7 ms, inside
  Workers Free's 10 ms per request, and runs once per Game at most.
- PV68 RULING (coordinator, 2026-12-08; AMENDS PV8 and PV36 for the Public Log; protocol v3.1): when
  a Game closed by time sends its Public Log entry with no `timeResult` stored, a Relay that judges
  the Game (PV67: a rules state at its latest entry) takes the entry's `result` from the rules
  module's time rule: the side that did not run out wins, or a draw if that side has only its king.
  A Game it does not judge keeps the old projection, the side that did not run out wins.
  Why: the old projection published `1-0` for a Game the rules call a draw (Black out of time
  against a lone king), and a Public Log entry is permanent. Found while migrating the tests to the
  referee (relay#31).

## Contacts by Diffie-Hellman (protocol v3.2, coordinator default, 2026-12-08; owner may override)
- PV70 RULING (coordinator default, 2026-12-08; owner may override; AMENDS PV20 for Contact keys;
  protocol v3.2): a `contactOffer` may carry `contactKey`, a P-256 public key (65 bytes, 0x04 then X
  and Y, as 87 canonical unpadded base64url characters), in place of v2's `contact` half; the phones
  derive the contact secret by ECDH and HKDF-SHA256, so the Relay, which carries and stores only the
  two public keys, cannot compute it. Rulings within it:
  1. The Relay checks the key's form only (step 3 of the order of checks, with the body's other
     format checks): exactly one of `contact` and `contactKey` on a `contactOffer`, neither on any
     other kind, else `400 bad_request`. No curve arithmetic: the phones check the point.
  2. One `contactOffer` per Seat per Game whichever field it carries (`409 contact_already_offered`),
     on every request major that appends to a Game pinned "2.0" or "3.0" (`/v2/` included).
  3. The Relay forgets a `contactKey` once both Seats have sent a read (events, sync, or their v3
     forms) whose `since` is at or past the offer, capped at the Game's latest seq; the seq returned
     in an answer does not count, since that answer can be lost. v2's `contact` keeps PV20's rule.
     Reads, sync and live pushes carry `contactKey` until then, `contactForgotten: true` after.
  4. An idempotent re-append compares `contactKey` too; a stored value the Relay has forgotten matches
     any value of the same field, never the other field.
  5. Storage: the value stays in the entries' `contact` column, and a new `contact_field` column says
     which field it is (null on rows from before 3.2: `contact`); each Seat's highest `since` is kept
     beside `readSeq` as `heldSeq`. Nothing new links the two Seats or later Contact Invites.
  Why: from what it stores, a Relay that held both v2 halves could compute the secret, and so link a
  Contact's later invites to the Game it came from; two public keys don't give it. Forgetting on
  `since` keeps a key until each phone has said it holds it, because a phone that loses the answer
  carrying the other Seat's key could never get it again. Measured in workerd
  (`test/v3/contact-key-cpu.test.ts`, 5 runs of 40 samples of 25 appends): one contactOffer append
  with a `contactKey` inside the Game takes p50 0.04 to 0.08 ms and p99 0.08 to 0.24 ms of wall time
  (an upper bound on CPU); the form check about 1 microsecond.
- Coordinator decision 7 (coordinator default, 2026-12-08; owner may override): new requests and
  fields ship as additive minors of protocol v3 (3.1, 3.2, ...): no new major, no new pin, and no v3.0
  client breaks. A Relay that serves a minor says so in `/health`'s `protocol`; a client checks it
  before relying on the addition.

## The rules as a gift (coordinator, owner's yes of 2026-12-08)
- PV71 RULING (owner's yes, 2026-12-08; AMENDS PV67 on where the chess module lives): the chess
  rules (`public/chess.js`), their vector runner (`scripts/rules-conformance.mjs`) and the mutation
  script (`scripts/rules-mutations.mjs`) move to chessfax/protocol under MIT, relicensed by their
  author, as `rules/chess.js`, `scripts/rules-vectors.mjs` and `scripts/rules-mutations.mjs`. Nothing
  else moves: the rules file imports nothing, and the referee's state and boundary (`src/rules/`)
  stay here under AGPL. The referee imports `protocol/rules/chess.js` from the pinned copy; the page
  serves `public/chess.js`, a byte copy that `scripts/protocol-check.sh` holds equal to it. The rules
  change only in chessfax/protocol, whose CI holds them to the vectors and to random Games from
  python-chess (`rules/check-games.mjs`; 200 per change, 20,000 nightly); yarosz/light-chess replays
  random Games of its Kotlin rules core through the same file.
  Why: the vectors cover only the Positions someone wrote down, and a bug anywhere else makes the
  referee refuse an honest Move; one MIT file lets any client writer run the same rules, and lets
  every rules book test itself against it on fresh Games.

## Error words and client words in the counts (owner, 2026-12-08)
- PV64 RULING (owner, 2026-12-08): a request point gains two blobs after its status class, never
  before it, so the counts written since launch in the dataset `chessfax` keep their columns: blob4,
  the error word (the `error.code` of a refused request's JSON body when the protocol lists that
  code, `other` for any other code, a body that is not JSON or a failure inside the Relay, `-` below
  400), and blob5, the client word (`chess-<x.y.z>` when `User-Agent` starts with `Chess/` and three
  numbers of up to three digits each, followed by a space or nothing; `chess-unversioned` when it
  starts with `okhttp/`, the Tool's own User-Agent until it names its version (0.7.6 and earlier); `other` for anything else, none, or more
  than 256 characters). A refusal point (index `refusal`) counts what a request's status cannot
  show, a sync answer's `ok:false` Game (`game`) and a live socket's error frame (`frame`), in the
  same columns. Both words come from closed sets in src/analytics.ts: never an error message, a Game,
  a Seat, an address or a client's own text. This keeps docs/privacy.md's "count totals" clause ("A
  total never includes an IP address, a Game or a side") true unchanged, and C6, H8 and PV26 stand:
  these are totals in Analytics Engine, not request logs, and Workers Logs and observability stay
  off. Why: launch counts showed 4xx but could not tell one error from another, or an old Tool from
  a new one.

## The rating note (protocol v3.4, plan 2 phase C, 2026-12-09)
- PV74 RULING (protocol v3.4, chessfax/protocol#14; the Relay's side is src/notes/): a player of Find
  an opponent gets a Glicko-2 rating carried by their phone as a note the Relay signs with Ed25519;
  the Relay keeps no record per player, only uses and holds of notes and results of tokens, each
  under a keyed hash with its contents sealed. v3.3 is reserved for the fax-number mailbox. Rulings
  within it:
  1. Owner rulings (owner ruling, 2026-12-09):
     a. The note carries its signing key's `kid`, so a key can be replaced, and up to 5 open tokens,
        one per open Game or waiting Ticket, which bind each Game's result to the one note that
        opened it.
     b. Self-play farming (one person pairing two notes and losing on purpose with one) is not
        prevented and no gain is capped: a known weakness, to revisit if it shows up in play.
     c. Rematches are unrated, as are Invite Code, Contact Invite and fax-number Games: two players
        who arrange a Game can arrange its Result.
     d. A result must be settled within 30 days (else the note is overdue for a Ticket or a renewal),
        and results are kept at most 211 days. The privacy statement must say so before ratings ship
        (docs/privacy.md is on chessfax/relay#33, not here).
  2. The phase's settled points (coordinator default, 2026-12-09; owner may override):
     a. Only Games from Find an opponent are rated. Contacts and fax-number Games, Invite Code Games,
        Play in person and a Game with no Move are unrated.
     b. The note carries the rating, its deviation and volatility (Glicko-2, start 1500 / 350 / 0.06),
        the number of rated Games, the conduct count, the day it was issued, a random id and the
        Relay's signature; besides 1a's `kid` and tokens, nothing else: no Seat, no Game id, no
        address, no time finer than a day.
     c. The conduct count counts rated Games lost on time after a referee refusal and rated Games
        abandoned (the Relay never sent the Seat the Opponent's latest Move). It is shown, not
        punished, in this phase.
     d. A player who throws a note away starts again at 1500, provisional. Nothing identifies a
        player to prevent it.
     e. Pairing is unchanged: no rating window. Each side sees the other's rating on the Game.
  3. Built here (2026-12-09, the relay's choices within the spec): one store of notes, the Durable
     Object `NoteStore` (migration v5), runs every operation one at a time, so two tries of one
     request get one answer. Opening a Ticket with a note is three calls from the Worker (hold,
     the Matchmaker's step, finish), each safe to repeat. A noted Ticket's `unrated` result is
     written by the request or alarm that ends it; the Matchmaker's alarm fires at the next expiry
     of a noted waiting Ticket. A Game decides at its close whether it is rated, each Seat's score and
     conduct point, and writes the results in the same request or alarm, retried by its alarm, which
     does not delete the Game before they are written. Settles and renewals share one pair of rate
     limiters (`NOTE_LIMITER`, `NOTE_WIDE_LIMITER`: 10 per address and 100 per /48 per 60 s). A late
     finish whose Ticket the Matchmaker has already forgotten answers `"status": "waiting"` with the
     note and token, as the vectors' model does.
  Why: a rating that follows a player needs some state, and the phone can carry it; a signed note
  and single-use tokens let the Relay check it without keeping any record that links one player's
  Games for someone who reads storage without the Worker's secrets.

## Beta feedback on the relay (coordinator default, 2026-12-08; owner may override)
- PV78 RULING (coordinator default, 2026-12-08): `POST /v3/feedback` takes a player's Beta feedback,
  `{"message", "version", "features"}` and nothing else, answers 204, and keeps a row of the
  message, the version, the beta features and the UTC day it arrived in the D1 database
  `chessfax-feedback` (staging `chessfax-feedback-staging`); the daily cron deletes a row once its
  day is more than 90 days old. It is not a protocol route: outside chessfax/protocol and the route
  table in src/wire.ts, documented only in docs/feedback.md, which tells other clients not to build
  on it. It takes only `Content-Type: application/json`, so a web page cannot post through its
  visitors' browsers. Limits: the per-minute limiters of every limited route (2 per address, 20 per
  /48), then day budgets of 6 per address, 30 per /48 and 500 for the Relay, counted under client
  keys (the Matchmaker's pattern, src/address-key.ts) and deleted the next day; no hourly budget,
  whose row would name the hour a message arrived. The owner reads it with `scripts/read-feedback.mjs` (`wrangler d1 execute`).
  Why D1 and not a Durable Object or KV: the owner reads D1 with wrangler under their own Cloudflare
  login, so the public Worker serves no read route and holds no reader secret; a Durable Object's
  storage can be read only through the Worker. KV is eventually consistent, so it can't count a
  budget, and lists every key's expiry to the second. D1 is in Workers Free (5 GB, 100,000 rows
  written a day), and `relay-day` keeps a flood under 300 MB. That cap is also a lever: a few dozen
  addresses can spend it and stop all feedback until the day ends; the event `feedback_relay_full`
  counts it, and the owner can raise it. wrangler.jsonc names the database, not
  its id, and the daily check compares the binding by name. Limits of this choice: D1's Time Travel
  keeps 7 days of history on Workers Free, in which a deleted row and a row's arrival within its day
  can be restored by the account's owner; a client's budgets start again early when the AddressKey
  object is evicted, while the per-minute limiters and `relay-day` hold. docs/privacy.md gains its
  line in a separate change before this reaches production.

## A cancelled Game (protocol v3.5, 2026-12-09)
- PV81 RULING (owner, 2026-12-09; chessfax/protocol#16, tag v3.5.0-rc.1): "Either player can use it,
  it frees the slot for both, and neither gets a win or a loss." Either Seat of a started Game may
  send `POST /v3/games/cancel` while its log is open and holds no Move. The Game ends with no Result,
  never enters the Public Log (PV6), and each token it holds gets `unrated`. Rulings within it:
  1. Rated Games (owner ruling, 2026-12-09, replacing the coordinator's default of half the
     Deadline): White can't cancel (`403 cancel_not_allowed`); Black can once White has gone
     min(24 h, half the first-move time) without moving, counted from the start, so 12 hours at 1 day
     per Move and 24 hours at 3 or 7 days. Before then Black gets `409 cancel_too_early` with
     `opensAt`. Both checks come after `move_played`. Unrated Games keep the rule above.
  2. Built here (2026-12-09, the relay's choices within the spec): the Game's Durable Object drops
     every table of the Game and keeps one `tombstone` row (when it was cancelled, when it goes, and
     the sealed tokens still to be written), written in one transaction with its alarm before any
     other call, so no Move is stored between the checks and the tombstone. The alarm retries the
     `unrated` results every minute and deletes the tombstone 30 days on, once none waits. A create
     or a Matchmaker's retry of `createMatched` on a tombstoned object makes nothing, so a retry can't
     bring the Game back. A Contact Invite open, read or redeem that reaches a cancelled Game gets
     `404 invite_not_found` with `cancelled: true`, as the spec says for a redeem.
  Why: a player at the cap of five, with a Game whose Opponent never moved, could free the slot only
  by resigning and taking a loss.

## Famous Games on the Chess emulators (owner, 2026-12-11)
- PV84 RULING (owner, 2026-12-11; AMENDS PV58): "on emulators from here on out". Every famous Game
  still to come plays on the two Chess emulators, not on Light Phone IIIs, against production's
  Relay. The owner allowed the emulators for one Game first (Rotlewi–Rubinstein, Log Day 2026-12-11),
  then for the rest.
  - The build is Light's signed release, as PV58 requires: before first use the APK is checked to be
    signed by Light's per-Tool certificate with Light's source stamp, its `light-trust.json` names the
    release tag's commit, its `versionName` is the release's, and it names production's Relay and no
    staging address or Access token. Rotlewi–Rubinstein ran on a locally built release of the same tag,
    with the same Relay checks; the Games after it use Light's APK.
  - The two sides pair by friend code (Create code on one, Join game on the other), never Find an
    opponent: a stranger searching at the same days per Move could take a seat in a Game whose Moves
    are scripted. The coordinator set this on 2026-12-11; it holds for any famous Game on any device.
  - Each emulator's test build and its data are put back after the Game, so test work there keeps
    talking to staging (PV58).
  Why: the phones were not always plugged in on the day (Rotlewi–Rubinstein missed 2026-12-10 for
  that and slipped every remaining Game one day). The emulators are always there, and the Log reads
  the same, since entries name no players or devices.

## Matchmaking reads (owner, 2026-12-11)
- PV85 RULING (owner, 2026-12-11; under PV64): Find an opponent's points in Analytics Engine say
  which Time Control each Ticket asked for and how long it waited, in fixed words only:
  1. `match_waiting`, `match_paired` and `match_switched` gain blob2, the Time Control word:
     `corr-1d`, `corr-3d` or `corr-7d` (`other` for any other Time Control, which the protocol
     refuses today). `match_waiting` carries the Ticket's own, the other two the Game's. Blob1 and
     index1 are unchanged, so counts since launch keep their columns.
  2. A new point, index `ticket_ended`, once per Ticket when it stops waiting: blob2 the Time
     Control word it was opened with, blob3 the outcome (`paired`, `switched` for the Ticket that
     switched, `cancelled` by its player, `expired` unpaired after 7 days, `retired` when the request
     major it was last heard on is retired), blob4 the wait bucket (`<1m`, `<10m`, `<1h`, `<6h`,
     `<24h`, `24h+`). A pairing writes two, one per Ticket. An expired Ticket is counted when a later
     request or alarm finds it, with the wait it had at its expiry.
  Every word comes from a closed set in src/analytics.ts. No point names a Seat, a Game, a Ticket, a
  source or an address, and none holds a time stamp or an exact duration: the wait is one of six
  buckets. A point's own write time is all Analytics Engine adds, as for every point since PV64, so
  docs/privacy.md's "count totals" clause stays true unchanged, and C6, H8 and PV26 stand.
  Why: through 2026-12-10, 76 of 262 Tickets (29%) were never paired, and the counts could not say
  at which Time Control or after how long a wait.

## A judged Game lost on time enters the Public Log at its close (protocol v3.6, 2026-12-11)
- PV86 RULING (owner's question "is this something we can have the relay claim for the player now
  that ... we added a referee?", 2026-12-11; the coordinators chose this form, "Option B"; AMENDS
  PV37 for judged Games; protocol v3.6, text only): when a Game the Relay judges (PV67: a rules state
  at its latest entry, rebuilt as the referee would when it is missing or stale) closes by time, the
  Relay takes the time rule's Result at the close (PV68) and sends the Public Log entry with it at
  once, by the normal path, so it lands on the Log Day of the close (PV17). Nothing else changes:
  `ended` carries no `result` until a phone's `timeResult` is stored, the phones report and compare
  as PV36 has them, and a second `timeResult` gets `409 game_closed`. The referee refuses a
  `timeResult` that is not the time rule's (`422 wrong_result`, PV67), so a stored one always
  matches the entry already sent, and storing it sends nothing again. A Game the Relay does not
  judge (more than 150 Moves to rebuild, entries the rules refuse, marked not judged, or a module
  that fails at the close) keeps PV37's wait. No new field, kind or error code; `/health` says
  `"3.6"`; analytics unchanged; Chess unchanged.
  Rejected, "Option A": setting `ended.result` at the close and answering the phone's `timeResult`
  with `game_closed`. Chess on main compares `ended.result` with the `timeResult` entry in its own
  log (`Correspondence.kt` `disagreement()`, `GameLog.timeResult`), so every judged time loss would
  freeze as "Out of sync" on phones already in the field.
  Why: since the referee (PV68) the entry's `result` was already the rules' for a judged Game, so
  the wait only put the entry on a later Log Day.

## The replay's Move list, its pieces and a short glide (owner, 2026-12-12)
- PV102 RULING (owner, 2026-12-12): "the relay page should change the move history scroll to a basic
  scroll + tap to go to move. the board can keep the scroll the game." Also: pieces must not vanish
  for a moment at a fast scroll, and a piece may travel to its square. Now:
  - The Move list scrolls as any list does (wheel, trackpad, finger). A click or tap on a Move or a
    Move number goes to it. The board alone steps through time (wheel, trackpad, finger, keys). The
    list moves only when the Move changes, by as little as brings the Move into view; opening a Game
    still lands on its Move at once.
  - The pieces come from pieces.svg's symbols placed in the page once, not from the file per piece.
    Safari asked for pieces.svg again for every new piece (it is served `max-age=0,
    must-revalidate`) and drew the board without pieces until the answer came: 105 of 135 frames
    empty at a fast scroll before, none after.
  - A step of one ply glides the piece moved from its old square in 120 ms, ease-out: the rook too
    when castling, a promoted piece from the pawn's square, the reverse when stepping back. A captured
    piece just goes. A step within 120 ms of the last lands at once, so a fast scroll or a held key
    never waits. None under `prefers-reduced-motion: reduce`.
  Why 120 ms: about the 0.1 s perceptual processing cycle under which a change reads as instant (Card,
  Moran and Newell 1983; Card, Robertson and Mackinlay 1991; Nielsen 1993). Just over it, the travel
  shows without slowing a reader down.

## The web client at /play, hidden (coordinator for the owner, 2026-12-06)
- PV60 RULING (pending the owner's confirmation; first written as PV57 in yarosz/light-chess draft
  PR #81, renumbered here; the owner asked for the work, hidden, and the coordinator took the
  recommended option on each choice below while the owner was away): ChessFax gets a browser client
  at https://chessfax.com/play (`public/play/`), for Correspondence Games with no protocol change:
  first over protocol v2, and since 2026-12-09 over protocol v3 as the Relay serves it (every request
  through `/v3/` with its ids in the body, the referee's `422` rolled back, routes in the fragment;
  protocol/migration-v3.md "The web client"). It is hidden: no link from any page, `noindex, nofollow` in the page and in
  `X-Robots-Tag` (`public/_headers`), no `robots.txt` (a Disallow would publish the path, and a
  crawler that obeyed it would never see the `noindex`), not announced. In: Share or enter a code,
  Moves, "Send and offer draw", draw answers, resign, the Result of a Game lost on time
  (`timeResult`), rematches, the Log code, and since v3 presence ("Live"). Out: Find an opponent (a
  web Ticket would pair with phones: the owner's call), Contacts (parked, PV10). Choices:
  - Live updates by the v3 live socket for the Game on screen while the page is visible (a ticket
    from `POST /v3/live/ticket`, offered in `Sec-WebSocket-Protocol`, with the close rules of
    protocol.md "The live socket (v3)"), and polling `POST /v3/sync` as the complete fallback (10 s
    visible, 1 min while the socket is open, 2 min hidden). Under v2 it polled only, because a browser
    can't set `Authorization` on a WebSocket upgrade; v3's ticket removed that reason.
  - Seats in `localStorage` (key `chessfax-play`): a days-per-Move Game outlives a tab. Clearing site
    data loses the Seat, with no recovery (E6); the page says so where a Game starts. Alternative:
    `sessionStorage`, unfit for Correspondence.
  - One rules module: `public/chess.js`, the byte copy of chessfax/protocol's `rules/chess.js` that
    the referee runs (PV71), with what the web client needs beyond it in `public/play/rules.js`, built
    on its exports (UCI, the digest through Web Crypto, the automatic end and its Result).
    `scripts/relay-play-test.mjs` fails if anything under `src/` imports `public/chess.js`,
    `public/board.js` or `public/play/`: the Worker's rules come from `protocol/`. Alternative: the
    old extended `public/chess.js`, which `scripts/protocol-check.sh` now refuses.
  - No third-party chess library; the code is this repository's own, under its licence; nothing loads
    from another host.
  - The notice before a Game, adapted from PV49 because the page isn't the Tool: "Online games are
    public. Each finished game's moves and result are published on ChessFax (chessfax.com), without
    names or the time of day."
  - docs/privacy.md is unchanged while the page is hidden (naming it there would announce it). Before
    any announcement it gains, in the owner's wording, a paragraph like: "**Playing in a browser.**
    ChessFax's web page keeps your Games, and the secret that proves your side, in your browser's
    storage for that site. Clearing the site's data deletes them, and they can't be recovered. The
    page contacts the relay only while it is open: it holds a live connection for the game you look
    at, checks every 10 seconds while you look at it (every minute while that connection is open), and
    every 2 minutes while it is in the background. Everything else above applies to Games played there."
