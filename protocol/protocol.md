# Relay protocol, v1.0, v2.0, v2.1, v3.0, v3.1, v3.2, v3.4, v3.5 and v3.6

The contract between the Chess Tool and the Relay (ADR 0002). The Relay keeps each Correspondence
Game's Game Events in order, stamps them with its own time, and passes them between the two Seats.
Each phone checks every Game Event with its own rules core and derives the Result itself. Until
v3.1 the Relay had no chess logic: it never checked a Move, never read a Position and never derived
a Result, and in v2 it kept the Result a phone sent (on a final Move or a `timeResult`) without
judging it. From v3.1 the Relay also judges every entry by calling a rules module it does not
contain, before the Opponent sees it (see "v3.1").

The Relay serves three majors. v1.0 is the protocol of Chess 0.6.x and earlier, and every Game
created with it keeps speaking it. v2.0 is the protocol of the Play online release (Chess 0.7.0): a
typed Time Control, losing on time without a claim (ADR 0006), Find an opponent, Contacts, and the
Public Log (ADR 0005). v2.1 adds one thing to Find an opponent: a waiting Ticket hears which other
Time Controls have a Ticket waiting, and may switch to one of them (see "Switching Time Control
(v2.1)"); nothing a 2.0 client sends or reads changes. v3.0 is v2.1 with no id in any request path
or query string, so that no id a v3 client sends appears in Cloudflare's record of requests; "What
the record still shows (v3)" lists what that record still holds. v3.1 adds the referee: the Relay checks every
entry against the rules before it stores it (see "v3.1"); nothing a client sends changes. v3.2 sets up a Contact
by a Diffie-Hellman exchange, so a Relay that only passes on what it is sent can't compute the contact secret (see "v3.2"). v3.4 adds a rating for Games from Find an opponent,
carried by the phone as a note the Relay signs, with no record per player on the Relay (see "v3.4");
v3.3 is reserved. v3.5 lets either player cancel a Game before its
first Move, with no Result (see "v3.5"). v3.6 sends a Game lost on time that the referee judges to
the Public Log at its close, with no wait for a `timeResult`; nothing a client sends or reads
changes (see "v3.6"). A Game keeps its pin whichever
major a request is sent on. The "Conventions", "Versions", "Errors" and "Endpoints" sections apply
to all of them. The "v1.0" section is unchanged from the v1.0 spec. The "v2.0" section says what v2.0
changes and adds, and the "v3.0" section what v3.0 changes.

The implementation is chessfax/relay (a Cloudflare Worker with one SQLite-backed Durable Object per
Game, and in v2.0 three singleton Durable Objects: `Heartbeat`, `Matchmaker` and `PublicLog`). The
Kotlin client implements this document. Decision-log ids are cited in brackets.

The deployed Relay is ChessFax. Its base URL is `https://chessfax.com`, the one Chess ships from
0.7.0 (`RelayConfig.URL`); `https://chess-relay.yarosz.com`, the one Chess 0.6.x ships, serves the
same Relay [W11, PV40]. Every path below is relative to the base URL.

## Conventions

- HTTPS only. A request over plain HTTP, to any endpoint (`/health`, every `/v<n>/` path, and any
  path with no file of the public page), gets `426 upgrade_required` (with
  `Upgrade: TLS/1.0, HTTP/1.1` and `Connection: Upgrade`, as RFC 9110 requires of a 426) before
  any other check or rate limit. It is never redirected: a redirected POST can arrive as a GET, and a
  secret sent in the clear has already been sent [L3]. The one exception is a local `wrangler dev`
  reached as `localhost`, `127.0.0.1`, `[::1]` or `10.0.2.2` (the Android emulator's alias for the
  host); the deployed Relay answers at none of those [W11]. The public page's files are not
  endpoints: they are served over plain HTTP too ("`GET /`: the public page" below).
  Request and response bodies are JSON (`Content-Type: application/json`).
- A request body is at most 4,096 bytes. A larger one gets `413 body_too_large`. The Relay checks
  `Content-Length` and also counts the bytes it reads, so a chunked body is capped too [R5].
- Times are integers: milliseconds since the Unix epoch, from the Relay's clock (`serverTime`).
  Timeouts are computed from these stamps, never from a phone's clock [C2].
- A side is `"white"` or `"black"`.
- A **seat secret** is 32 random bytes in unpadded base64url (43 characters). The creator's is made
  by the Relay and returned once, in the create response. The joining Seat's is chosen by the phone
  and sent with the redeem or join, so a retry after a lost response takes the same Seat again [W9].
  The phone keeps it out of backup paths [C3, F10]. The Relay stores only its SHA-256. There is no
  seat recovery [E6]. A request that acts as a Seat sends `Authorization: Bearer <seat secret>`.
- A **digest** (`hash`) is the rules core's `Position.digest`: SHA-256, lowercase hex, of the first
  four fields of the canonical FEN (en passant square only when a legal en passant capture exists,
  castling in KQkq order) [C4, contradiction 8]. The Relay checks only that it is 64 lowercase hex
  characters.
- The Relay logs nothing about requests (Workers Logs off) [C6]. It stores no names, no chat and no
  ratings. From v2.0 it counts requests per route in Workers Analytics Engine, with no address, Seat,
  Game, ticket or contact id (see "Analytics"), for v1 and v2 requests alike [PV26].

## Versions [E9]

- The protocol version is `major.minor`, written `v` (for example `"1.0"`). Minor versions only add
  optional fields, kinds or endpoints; a client ignores fields it does not know.
- The path carries the major: every endpoint except `/health` lives under `/v<major>/`.
- A Game is pinned to the `v` it was created with. Every append sends `v`, and its major must be the
  Game's major.
- Under `/v1/` and `/v2/`: a request to a major the Relay doesn't serve, or whose body `v`
  disagrees with the path's major, gets `400 unsupported_version`. A request whose major is served
  but isn't the Game's pinned major gets `409 version_mismatch` with the Game's `v`. Either way the
  phone shows "Update Chess to continue this game". `/v3/` has its own rules for `v`, and serves a
  Game of every pin (see "Versions in v3").
- The pin is stored with every Game now, and appends check it now. On `GET events`, `/sync`,
  `/join` and `/live` the `version_mismatch` check is enforced from the second major: while the
  Relay serves one major, a request to a served major can't disagree with a Game's pin [R6].
- The phone handles `400 unsupported_version` and `409 version_mismatch` on every endpoint, not
  only on appends [R6].
- Before v3.0, the Relay kept serving every major pinned by a live Game, and `/health` listed them.
  From v3.0 the Relay keeps serving every pin a live Game holds, through `/v3/`, and `/health` lists
  the request majors it serves: a request major can be retired while Games of that pin live on
  (see "Retiring a major").
- From v2.0 the Relay serves majors 1 and 2. Under `/v1/` and `/v2/`, a v1 Game answers only under
  `/v1/` and a v2 Game only under `/v2/`. Since there are two majors, the `version_mismatch` check runs on `GET events`, `/sync`,
  `/join` and `/live` too [R6]. Before v3, a 0.6.x phone never met a v2 Game. From v3 it can be
  offered one (a rematch or an Invite Code from a v3 client), and gets `409 version_mismatch` when
  it redeems or joins it.
- From v3.0 the Relay serves majors 1, 2 and 3. The path still carries the major, which is not an id.
  A `/v3/` request can act on a Game of any pin, so a major can be retired without migrating a Game,
  under the rule in "Retiring a major". A phone that has not updated by then sees "Update Chess", and
  its Games' Deadlines keep running.

## Errors

Every error has one shape:

```json
{ "error": { "code": "seq_conflict", "message": "Entry 7 already exists; fetch events since 6" } }
```

`message` is for logs and debugging; phones branch on `code` only. Some errors add fields next to
`code` (listed with the error).

| Status | `code` | Meaning |
|---|---|---|
| 400 | `bad_request` | The body, query or path is malformed. v3: any query string, and a body `v` of a served major other than 3, appends excepted (see "Versions in v3"). |
| 400 | `unsupported_version` | The Relay doesn't serve this major. Under `/v1/` and `/v2/`, also a body `v` that disagrees with the path. Adds `majors`. |
| 400 | `unsupported_time_control` | v2: a `timeControl` whose `kind` the Relay doesn't play (`live`, or any unknown kind). |
| 401 | `bad_seat_secret` | No bearer seat secret, or it belongs to neither Seat of this Game. On `GET` and `DELETE /v2/match`, (v2.1) `POST /v2/match/switch` and (v3) `POST /v3/match/switch`, a missing or malformed bearer. |
| 401 | `bad_live_ticket` | v3: a live ticket that is forged, expired, already used or made under a replaced key. |
| 401 | `bad_note` | v3.4: a note whose key is not accepted or whose signature does not verify (see "v3.4"). |
| 403 | `not_your_turn` | The ply parity says the other side moves (or claims, or offers a draw, or answers a rematch). |
| 404 | `not_found` | No such endpoint, or (v2) no such sealed log day. |
| 404 | `game_not_found` | No such Game: never created, cancelled, expired or deleted. v3.5: a Game cancelled by `POST /v3/games/cancel` adds `cancelled: true` for 30 days (see "v3.5"). A Game deleted by an invite cancel does not. |
| 404 | `invite_not_found` | No such Invite Code, or it expired, or it was cancelled. In v2, also no such open Contact Invite. |
| 404 | `ticket_not_found` | v2: no Ticket for this seat secret, or it expired or was cancelled. |
| 405 | `method_not_allowed` | The endpoint exists but not with this method. |
| 409 | `version_mismatch` | The Game is pinned to another major. Adds `gameV`. |
| 409 | `invite_used` | The Invite Code or join token was already redeemed. |
| 409 | `invite_redeemed` | Cancel came too late: the other Seat is already taken. |
| 409 | `game_not_started` | Nobody has redeemed the invite yet. |
| 409 | `seq_conflict` | `seq` is not the next entry, and no stored entry matches. Adds `latestSeq`. |
| 409 | `game_closed` | The log is closed to this kind (see "After the end"). |
| 409 | `rematch_already_offered` | A Game gets one rematch offer. |
| 409 | `no_rematch_offer` | Nothing to accept or decline. |
| 409 | `rematch_answered` | The rematch offer has already been answered. |
| 409 | `claim_too_early` | The time for the Move has not run out. Adds `deadline`. |
| 409 | `draw_already_offered` | The sender's own draw offer is still open. |
| 409 | `no_draw_offer` | No open draw offer from the other Seat to accept or decline. |
| 409 | `game_not_over` | A `rematchOffer` on an open log, (v2) a `timeResult` on a log open before its Deadline, or (v3.4) a settle of a token whose Game or Ticket has not ended. |
| 409 | `log_full` | The Game already holds 2,000 entries (only `move`, `drawOffer` and `drawDecline`). |
| 409 | `time_up` | v2: the side to move's Deadline has passed, so the Game is lost on time. Adds `deadline` and `side` (the side that ran out). |
| 409 | `ticket_matched` | v2: cancel (or, v2.1, a switch) came too late, the Ticket is already matched. Adds, inside `error`, the matched answer's `status`, `gameId`, `side`, `timeControl`, `startedAt` and `serverTime`. A Relay that serves v3 also adds the Game's pin, `v`, on every request major, `/v2/` included. |
| 409 | `no_ticket_waiting` | v2.1: a switch (`POST /v2/match/switch`, or `POST /v3/match/switch` in v3) named a Time Control at which no Ticket opened before the caller's waits. The caller's Ticket keeps waiting at its own Time Control, unchanged. |
| 409 | `contact_already_offered` | v2: this Seat has already sent its `contactOffer` in this Game. |
| 409 | `note_expired` | v3.4: the note is past its `day` + 180. |
| 409 | `note_spent` | v3.4: the note was already used, or is held, for another request. |
| 409 | `note_full` | v3.4: the note already holds 5 open Games. |
| 409 | `note_overdue` | v3.4: the note holds a token whose result was written more than 30 days ago. |
| 409 | `move_played` | v3.5: a cancel came too late. The Game's log holds a Move. |
| 403 | `cancel_not_allowed` | v3.5: White cancelled a rated Game, which only Black may cancel. |
| 409 | `cancel_too_early` | v3.5: Black cancelled a rated Game before White had gone the wait without moving. Adds `opensAt`. |
| 413 | `body_too_large` | The request body is over 4,096 bytes. |
| 422 | `illegal_move` | v3.1: the `uci` of a `move` is not a legal Move in the Game's Position (see "v3.1"). |
| 422 | `wrong_result` | v3.1: a `move`'s `end` or `result`, or a `timeResult`'s `result`, disagrees with the rules. Adds `result`, the Result the rules give, or `null`. |
| 422 | `wrong_hash` | v3.1: the `hash` is not the digest of the Game's Position (after the Move, for a `move`). Adds `hash`, the digest the rules give. |
| 426 | `upgrade_required` | The request came over plain HTTP (use HTTPS), or the live endpoint needs a WebSocket upgrade. Sends `Upgrade`. |
| 429 | `rate_limited` | Too many invite redemptions, Games created or Tickets from this address, (v3) too many `/v3/find` and `/v3/log/entry` reads, or (v3.4) too many note settles or renewals. Sends `Retry-After`. |
| 429 | `matchmaker_full` | v2: the Matchmaker already holds 1,000 open Tickets. Sends `Retry-After: 60`. |

A v2 request never gets `claim_too_early`: v2 has no `claim` kind.

### Rate limits are approximate

The Relay counts its rate limits with Cloudflare's rate-limiting binding, which counts per location
and is eventually consistent. A limit stated below as N requests per 60 seconds is therefore
approximate: the Relay can let a few requests past N through before it refuses. Measured on a
deployed Relay, the first `429` came on request N + 2.

- A client handles `429 rate_limited` with `Retry-After` on every rate-limited request, at any
  point. It never counts its own requests to predict the refusal, and never takes a request that
  got through as proof that the limit is higher.
- The conformance vectors hold on a deployed Relay as well as on a test runtime that counts
  exactly. A rate-limit case in `vectors/requests-v3.json` sends the request up to N +
  RATE_LIMIT_MARGIN times from one client address within 60 seconds, and expects a `429
  rate_limited` with `Retry-After: 60` by the last of them, not on an exact request.
  RATE_LIMIT_MARGIN = 3.
- A Relay's own tests, on a runtime that counts exactly, may still expect the refusal on request
  N + 1.

## Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Liveness and the served majors. |
| `POST /v1/games` | none, rate-limited | Create a Game and its invite. The Relay makes the creator's seat secret. |
| `POST /v1/invites/{code}/redeem` | none, rate-limited | Take the other Seat with an Invite Code and the phone's own seat secret. |
| `POST /v1/games/{gameId}/join` | none | Take the other Seat with a rematch join token and the phone's own seat secret. |
| `DELETE /v1/games/{gameId}/invite` | creator's seat | Cancel an unredeemed invite. |
| `GET /v1/games/{gameId}/events?since={seq}` | seat | The Game and its entries after `seq`. |
| `POST /v1/games/{gameId}/events` | seat | Append one entry. |
| `POST /v1/sync` | a seat per Game | Up to 5 Games' events at once. |
| `GET /v1/games/{gameId}/live` | seat | WebSocket for presence and pushed entries. |
| `POST /v2/games` | none, rate-limited | As v1, with `timeControl`. |
| `POST /v2/invites/{code}/redeem` | none, rate-limited | As v1. |
| `POST /v2/games/{gameId}/join` | none | As v1. |
| `DELETE /v2/games/{gameId}/invite` | creator's seat | As v1. |
| `GET /v2/games/{gameId}/events?since={seq}` | seat | As v1, with `timeControl`, `ended` and the extended `deadline`. |
| `POST /v2/games/{gameId}/events` | seat | As v1, with v2's kinds and `time_up`. |
| `POST /v2/sync` | a seat per Game | As v1, for v2 Games. |
| `GET /v2/games/{gameId}/live` | seat | As v1. |
| `POST /v2/match` | none, rate-limited | Find an opponent: open a Ticket, or read it again. |
| `GET /v2/match` | the Ticket's seat secret | The Ticket's state. |
| `DELETE /v2/match` | the Ticket's seat secret | Cancel a waiting Ticket. |
| `POST /v2/match/switch` | the Ticket's seat secret | v2.1: pair a waiting Ticket with an older Ticket waiting at another Time Control. |
| `PUT /v2/contact-invites/{id}` | none, rate-limited | Open a Contact Invite at a derived id. |
| `GET /v2/contact-invites/{id}` | none | Read an open Contact Invite. |
| `POST /v2/contact-invites/{id}/redeem` | none | Take the other Seat of a Contact Invite. |
| `DELETE /v2/contact-invites/{id}` | creator's seat | Cancel an unredeemed Contact Invite. |
| `GET /v2/log` | none | The Public Log's sealed days. |
| `GET /v2/log/{YYYY-MM-DD}` | none | One sealed day's record and entries. |
| `GET /v2/log/{YYYY-MM-DD}/{h}` | none | One entry of a sealed day, with its inclusion proof. |
| v3: see "Request shapes (v3)" | | Every v2 endpoint at a fixed path, with its ids in the body; a live ticket; the entry read and search of the Public Log. |
| `GET /` | none | The public page (static assets). |

### `GET /health`

```json
{ "status": "ok", "protocol": "3.2", "majors": [1, 2, 3], "commit": "9f2c1e0…" }
```

`majors` lists every major the Relay serves [E9, C7]. Until the Relay that serves v3 is deployed, it
answers `"majors": [1, 2]`, with `"protocol": "2.0"`, or `"2.1"` once it serves
`POST /v2/match/switch`. `protocol` is the highest version it serves, and is never older than a
route it serves: a Relay that serves a v3.1 route answers `"3.1"`, and one that accepts
`contactKey` answers `"3.2"`. `commit` is the deployed git
commit, from the `RELAY_COMMIT` variable, or `"unknown"` when it is unset. A 0.6.x phone ignores the
keys it doesn't know.

### `GET /`: the public page

The Relay serves a static page from Workers static assets (chessfax/relay `public/`). Its files are served
without running the Worker (`assets.run_worker_first: ["/health", "/v*"]`), so a file needs no
Worker request, and over plain HTTP it is served rather than refused: it carries no secret, and the
page's own requests to `/health` and `/v2/log` still need HTTPS. Every file has the page's
`Content-Security-Policy`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`
(chessfax/relay `public/_headers`). `/health` and every `/v<n>/` path always run the Worker first, so no file
can shadow the API. Because the files come first, a request with another method to a page file,
such as a POST to `/` or `/page.js`, gets the platform's `405` with an empty body, not a JSON error.
The page reads `/health` (for `commit`) and `/v2/log`; from v3, `/v3/log` and the v3 log reads,
and its own URLs follow "The page's own URLs" in "The Public Log (v3)". It loads nothing from any
other host: no fonts, scripts or images from a third party, so a visitor's address reaches only the
Relay [PV14].

## v1.0

### The entry

A Game is its list of entries, in order. Each entry is one Game Event:

```json
{
  "v": "1.0",
  "gameId": "5f0c…",
  "seq": 3,
  "ply": 2,
  "side": "black",
  "kind": "move",
  "uci": "e7e5",
  "hash": "9c1b…",
  "serverTime": 1790000000000
}
```

| Field | Set by | Meaning |
|---|---|---|
| `v` | phone | The sender's protocol version. |
| `gameId` | Relay | The Game. |
| `seq` | phone, checked | The entry's place in the log, from 1. The compare-and-swap key and the sync cursor. |
| `ply` | phone, checked | The number of Moves played once this entry is applied. A `move` adds one; every other kind repeats the previous entry's `ply` (0 before the first Move). |
| `side` | Relay | The Seat that appended it, from the seat secret. |
| `kind` | phone | See below. |
| `uci` | phone | The Move in UCI (`e2e4`, `e7e8q`). Present only for `move`. |
| `end` | phone | Only on a `move`, and only `true`: the mover's rules core found that this Move ends the Game (checkmate, stalemate, threefold repetition, the 50-move rule or a dead position). Closes the log. Absent otherwise [R2]. |
| `hash` | phone | The digest of the Position after this entry. For every kind but `move` it is the digest of the current Position. |
| `rematch` | phone | Only on `rematchOffer`: `{ "gameId", "joinToken" }` of the new Game. |
| `serverTime` | Relay | When the Relay stored it. |

Kinds [C4, E8, contradiction 9]:

| `kind` | Meaning | Who may append |
|---|---|---|
| `move` | One Move. With `end: true`, it also ends the Game and closes the log. | The side to move: odd `ply` is White (ply 1 is White's first Move), even is Black. |
| `resign` | The sender resigns. Closes the log. | Either Seat. |
| `drawOffer` | The sender offers a draw, FIDE style: sent after the sender's own Move. | The side not to move (it has just moved), from ply 1, when no offer is open. |
| `drawAccept` | The sender accepts the open draw offer. Closes the log. | The side to move, when the other side's offer is open. |
| `drawDecline` | The sender refuses the open draw offer. (A Move also refuses it implicitly.) | The side to move, when the other side's offer is open. |
| `claim` | A timeout claim: the side to move let its time run out. Closes the log. | The side not to move, once the deadline has passed. |
| `rematchOffer` | Offers a rematch in a new Game. | Either Seat, once per Game, once the log is closed. |
| `rematchAccept` | Accepts the rematch offer. | The Seat that did not offer. |
| `rematchDecline` | Declines the rematch offer. | The Seat that did not offer. |

There is no takeback kind: a Correspondence Game has no takeback [contradiction 6]. `claim` is a
timeout claim only; threefold repetition and the 50-move rule are automatic draws that each phone
derives, so no one claims them [contradiction 9].

The Relay checks only what it can without chess: the seat secret, `seq`, `ply` arithmetic, ply
parity for `move`, `claim` and the draw kinds, the timeout deadline for `claim`, the draw-offer and
rematch bookkeeping, and the field formats. Whether a Move is legal, and whether a Move really
ends the Game as its `end` flag says, are for the phones. A phone that finds an entry its rules
core refuses, a `hash` that doesn't match its own digest, or an `end` flag that doesn't match the
Result its rules core derives, freezes the Game as "Out of sync" [C5].

#### Draw offers [R1]

The Relay tracks the open draw offer from the kinds alone, as `openDrawBy` (`null`, `"white"` or
`"black"`, returned by `GET events`):

- `drawOffer` comes from the side not to move, which has just moved ("offer with your move",
  G3), once at least one Move has been played (`ply` 1 or more). From the side to move, or at
  `ply` 0, it gets `403 not_your_turn`. While the sender's offer is still open it gets
  `409 draw_already_offered`. It sets `openDrawBy` to the sender's side.
- `drawAccept` and `drawDecline` come from the side to move, and only while the other side's offer
  is open. Anything else gets `409 no_draw_offer`.
- A `move` or a `drawDecline` clears `openDrawBy`. A `drawAccept` closes the log, and a closed log
  has no open offer, so `openDrawBy` is `null` on every closed log.

#### The timeout deadline [C2]

`deadline = T + daysPerMove × 86,400,000`, where `T` is the `serverTime` of the latest `move` entry,
or the Game's `startedAt` before the first Move. Draw offers and their answers don't reset it. A
`claim` before the deadline gets `409 claim_too_early` with `deadline`. The Relay checks this only
so that it never closes a log on a claim both phones would refuse; the phones still derive the
Result. `GET events` returns the side to move's `deadline`, so both phones show the same time
left.

Late Moves are accepted [H3, R3]: a Game is lost on time only through a `claim`. The claim window
opens at the deadline and closes as soon as a `move` from the late side is stored; the other
side's clock then runs from that Move's `serverTime`. After the deadline, `resign`, `drawAccept`,
`drawDecline` and a late `move` with `end` are all still accepted.

#### After the end [C5, E8]

The log closes at the first `resign`, `drawAccept`, `claim`, or `move` with `end: true` [R2].
A closed log accepts only the rematch kinds:

1. One `rematchOffer`, by either Seat. A second gets `rematch_already_offered`.
2. Then one `rematchAccept` or `rematchDecline`, by the other Seat (the offering Seat gets
   `not_your_turn`). A second answer gets `rematch_answered`; an answer with no offer gets
   `no_rematch_offer`.
3. After the answer the log takes nothing more: another offer gets `rematch_already_offered`,
   another answer `rematch_answered`, and any other kind `game_closed`.

Any other kind on a closed log gets `game_closed`. A `rematchOffer` on an open log gets
`409 game_not_over` [R2]. The Relay cannot see a checkmate, a stalemate or an automatic draw, so
the Move that ends the Game carries `end: true`, set by the mover's rules core, and that closes the
log before any rematch.

#### Appending

`POST /v1/games/{gameId}/events`, with the bearer seat secret:

```json
{ "v": "1.0", "seq": 3, "ply": 2, "kind": "move", "uci": "e7e5", "hash": "9c1b…" }
```

- Compare-and-swap: `seq` must be `latestSeq + 1`. `ply` must be the previous entry's `ply`
  plus one for a `move`, and equal to it otherwise; a wrong `ply` with the right `seq` is a
  `bad_request`.
- Idempotent re-append: If `seq` names an entry that already exists and that entry has the
  same `side`, `kind`, `ply`, `uci`, `end`, `hash` and `rematch`, the Relay returns it unchanged with
  `200` (its original `serverTime`). A retry after a lost response is therefore safe [C8].
- Otherwise a taken or skipped `seq` gets `409 seq_conflict` with `latestSeq`: fetch the events
  since your last `seq`, replay them, and decide again. The pending entry is rolled back if it no
  longer makes sense [C8].
- A new entry returns `201 { "entry": {…} }`; a matching retry returns `200 { "entry": {…} }`.
- The entry cap [R4]: once the log holds 2,000 entries, a `move`, `drawOffer` or `drawDecline`
  gets `409 log_full`. `resign`, `drawAccept`, `claim` and the rematch kinds are exempt, so a full
  Game can still end and be followed by a rematch; each of them can appear only a few times, since
  the first three close the log. The Relay has no N-ply draw rule.

### Endpoints

#### `POST /v1/games`: create

```json
{ "v": "1.0", "side": "white", "daysPerMove": 3, "invite": "code" }
```

- `side`: the creator's side, fixed for the Game [C3]. The other Seat gets the other side.
- `daysPerMove`: `1`, `3` or `7` [C2]. The Relay uses it only for the `claim` deadline.
- `invite`: `"code"` (default) for an Invite Code passed by hand, or `"token"` for a rematch join
  token passed through the old Game's log.

`201`:

```json
{
  "v": "1.0", "gameId": "5f0c…", "side": "white", "daysPerMove": 3,
  "seatSecret": "q3…", "inviteCode": "ABCD-EFGH", "inviteExpiresAt": 1790172800000,
  "serverTime": 1790000000000
}
```

With `"invite": "token"`, `joinToken` (43 base64url characters) replaces `inviteCode`.

**Invite Codes** [C3]: 8 characters of Crockford base32 (`0-9 A-Z` without `I L O U`), 40 random
bits, shown as `ABCD-EFGH`. The Relay reads a code case-insensitively, ignores `-` and spaces, and
reads `O` as `0` and `I`/`L` as `1`. A code works once and expires 48 hours after creation. A Game
whose invite expires unredeemed is deleted, and the code may later be issued again.

A lost create response leaves an invite nobody holds; it expires unredeemed after 48 hours [W9].

The Relay has no accounts, so the cap of 5 Games (outstanding invites and outgoing rematch offers
included) is the phone's to enforce [E7, F9].

Rate limit [L2]: creates are limited to 10 per 60 seconds per client address, and 100 per IPv6
/48 [L5], keyed as for redemptions below, and counted before the body is read. Past it: `429 rate_limited` with
`Retry-After: 60`. A phone creates one Game per invite or rematch offer and holds at most 5, so
10 a minute leaves room for all 5 at once plus a retry of each after lost responses.

#### `POST /v1/invites/{code}/redeem` and `POST /v1/games/{gameId}/join`: redeem

Body `{ "v": "1.0", "seatSecret": "…" }` for a code; `{ "v": "1.0", "seatSecret": "…", "joinToken":
"…" }` for a join token. `seatSecret` is the joining Seat's secret: 32 random bytes the phone chose,
in unpadded base64url (43 characters), written to its own file before the request is sent [W9].

`200`:

```json
{
  "v": "1.0", "gameId": "5f0c…", "side": "black", "daysPerMove": 3,
  "startedAt": 1790000500000, "serverTime": 1790000500000
}
```

`v` is the Game's pinned version. `startedAt` starts White's clock. The secret is not returned: the
phone has it.

- Idempotent retry [W9]: the same code or join token with the same `seatSecret` answers `200` again
  with the same Seat and `startedAt`, however far the Game has gone on since. That is how a phone
  recovers a lost response. The same code or token with another secret gets `409 invite_used`.
- A `seatSecret` missing or not 43 base64url characters, or equal to the creator's own, gets
  `400 bad_request`.

- An unknown, expired or cancelled code: `404 invite_not_found`. A used one: `409 invite_used`.
- A wrong join token, or a Game that no longer exists: `404 invite_not_found`. A used one:
  `409 invite_used`. A malformed `gameId`: `404 game_not_found`. A `joinToken` that isn't 43
  base64url characters: `400 bad_request` (so an Invite Code can't be redeemed here, around the
  rate limit).
- Rate limit [F11]: redemptions by code are limited to 10 per 60 seconds per client address,
  counted before the code is read. Past it: `429 rate_limited` with `Retry-After: 60`. Join tokens
  carry 256 bits and are not limited.
- The client address [L1] is `CF-Connecting-IP`: an IPv4 address whole, an IPv6 address by its /64
  (a subscriber holds at least a whole /64, so keying on the full address would give one client
  2^64 budgets). An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) counts as its IPv4 address. A
  missing or unreadable header puts the request under one key shared by all such requests. Both
  limits (this one and create's) key the same way.
- Wide limit [L5]: an IPv6 /48 (the first three hextets) may also send at most 100 redemptions and
  100 creates per 60 seconds, however many /64s they come from, since a subscriber may hold a /56
  or a /48. A request must pass both its address's limit and its /48's; one its address's limit
  refuses is not counted against the /48. For IPv4 the two limits count the same address. Past it:
  `429 rate_limited` with `Retry-After: 60`, as above.
- Every limit is approximate ("Rate limits are approximate").

#### `DELETE /v1/games/{gameId}/invite`: cancel [G2]

With the creator's seat secret. Cancelling and redeeming are serialised by the Game's Durable
Object, so exactly one of them wins:

- Still open: `200 { "cancelled": true, "gameId": "…" }`, and the Game is deleted. Only now does
  the phone free the slot.
- Already redeemed: `409 invite_redeemed`. The phone turns the invite row into the Game.
- Already expired or cancelled: `404 game_not_found`. The phone drops the row.
- The joining Seat's secret, or any other: `401 bad_seat_secret`.

#### `GET /v1/games/{gameId}/events?since={seq}`: read

`since` defaults to 0. `200`:

```json
{
  "v": "1.0", "gameId": "5f0c…", "status": "active", "side": "white", "daysPerMove": 3,
  "createdAt": 1790000000000, "startedAt": 1790000500000, "inviteExpiresAt": null,
  "latestSeq": 3, "latestPly": 2, "openDrawBy": null, "deadline": 1790259700000,
  "rematch": null, "serverTime": 1790001000000,
  "entries": [ … entries with seq > since, in order … ]
}
```

- `status`: `"waiting"` until the invite is redeemed (the creator can poll this), `"active"`, or
  `"closed"` once the log has closed.
- `side`: the caller's own Seat.
- `openDrawBy`: `null`, or the side whose draw offer is open (see "Draw offers") [R1].
- `deadline`: the `serverTime` at which the side to move's time runs out (see "The timeout
  deadline"), or `null` while `waiting` and once `closed`.
- `rematch`: `null`, or `{ "offeredBy": "white", "gameId": "…", "answer": null | "accept" | "decline" }`.

#### `POST /v1/sync`: batched read [E7]

```json
{ "v": "1.0", "games": [ { "gameId": "…", "seatSecret": "…", "since": 3 } ] }
```

One to 5 Games, each with its own seat secret (a batch spans Games with different secrets, so they
travel in the body). `200`:

```json
{ "results": [
  { "gameId": "…", "ok": true, "game": { …the same object as GET events… } },
  { "gameId": "…", "ok": false, "error": { "code": "game_not_found", "message": "…" } }
] }
```

Results come in request order. One Game's error doesn't fail the batch. More than 5 Games, or a
`seatSecret` that isn't 43 base64url characters, is a `400 bad_request` for the whole batch.

#### `GET /v1/games/{gameId}/live`: WebSocket [C1, G3]

A WebSocket upgrade with the bearer seat secret in `Authorization` (OkHttp sets it on the upgrade
request). Allowed once the Game has started. A Seat has at most one live socket: a new one closes
the old one with code `4001`.

The socket is for presence and pushed entries only. Appends still go through
`POST /events`, so HTTPS stays the single write path.

- The phone sends `{ "type": "ping" }` every 5 seconds while the Game is on screen.
- The Relay answers each ping, and also tells both sockets whenever a socket opens or closes:

  ```json
  { "type": "presence", "live": true, "opponent": "here", "serverTime": 1790001000000 }
  ```

  A Seat is **here** while it has an open socket that the Relay has heard from (open or ping)
  within the last 10 seconds. `opponent` is `"here"` or `"gone"`. `live` is true only when both
  Seats are here. The phone shows "Live · Your move" only on `live: true`, and drops "Live" when
  the Relay reports the opponent gone, that is after 10 seconds without hearing from it.
- After every append, the Relay pushes `{ "type": "entry", "entry": {…} }` to both sockets. A
  phone that misses a push catches up with `GET /events`.
- A message is at most 256 bytes [R5]. A larger one, even a ping, gets
  `{ "type": "error", "code": "bad_request" }`.
- Any other message gets `{ "type": "error", "code": "bad_request" }`.
- When the Game is deleted, the Relay closes its sockets with code `4004`.

The Durable Object uses the WebSocket Hibernation API, so an idle socket costs no duration.

### Retention [C6]

- An invite unredeemed after 48 hours: the Game is deleted.
- A started Game is deleted 30 days after its last entry (or 30 days after it started, if it has
  none). Each append moves the date. A Durable Object alarm does the deleting; after it, every
  request about the Game gets `game_not_found`.
- A cancelled invite deletes its Game at once.

### What the phone does with this

Not part of the wire format, but it is why the format looks the way it does [C2, C8]:

- Write the pending entry to its file first, show it as saved and waiting ("Saved · will send", PV41) until it is stored, and send it from a
  `LightWork` job with Retry. One pending entry per Game.
- Write a redeem's or join's chosen seat secret to its file before sending, and send the same secret
  again until the Relay answers, so a lost response never loses the Seat [W9].
- Poll `/v1/sync` every hour only while waiting on the opponent [W7].
- Open `/live` only while a started Game's board is on screen, ping every 5 seconds, and read
  `GET /events` on every open and after every pushed entry, never applying a pushed entry as it
  came [G3, U1-U6].
- Keep every Game Event, check each with the rules core, compare `hash` with its own digest after
  each one, and derive the Result, timeouts included, from `serverTime`.
- Set `end: true` on the Move whose Position the rules core finds ends the Game. An `end` flag,
  sent or received, that doesn't match the rules core's own derived Result freezes the Game as
  "Out of sync" [C5].
- A timeout claim is a one-tap "Claim win on time" button, shown once `deadline` has passed. The
  phone never claims by itself.
- Show time left from `deadline` and `serverTime`, so both phones agree.
- Handle `400 unsupported_version` and `409 version_mismatch` on every endpoint [R6].

## v2.0

v2.0 keeps everything in v1.0 that this section doesn't change: the entry, `seq` and `ply`,
appending and idempotent re-append, draw offers, rematches, Invite Codes, seat secrets, rate limits,
`/sync`, the live socket and its messages. Every v1 endpoint exists under `/v2/` with the same
rules. The differences:

- `timeControl` replaces `daysPerMove` in every body and response (see "Time Control").
- There is no `claim` kind. The Relay decides when a Deadline has passed, and a Game whose side to
  move runs out of time is lost on time with no claim (ADR 0006, see "Losing on time"). R3's
  late-Move acceptance does not apply to v2 Games. A new kind, `timeResult`, carries a phone's
  Result for a Game lost on time [PV36].
- A `move` with `end: true` carries `result`, and a v2 read carries `ended` (see "The end of a
  Game").
- A new kind, `contactOffer`, and Contact Invites (see "Contacts").
- Find an opponent: `/v2/match` and the Matchmaker (see "Find an opponent"). v2.1 adds
  `waitingTimeControls` and `POST /v2/match/switch` (see "Switching Time Control (v2.1)").
- Every v2 Game with at least one Move enters the Public Log when it ends (ADR 0005, see "The Public
  Log"). v1 Games never do [PV5].

### Time Control

```json
{ "kind": "correspondence", "days": 3 }
```

- `kind: "correspondence"`: each side has `days` per Move. `days` is `1`, `3` or `7` [C2]. Any other
  value gets `400 bad_request`.
- `kind: "live"` is reserved: `{ "kind": "live", "base": <seconds>, "increment": <seconds> }`. The
  2.0 Relay refuses it with `400 unsupported_time_control`. A `timeControl` with any other `kind`
  gets the same error.
- A `timeControl` that isn't an object with a string `kind` gets `400 bad_request`.
- A phone refuses any Game, Ticket or log entry whose `kind` it doesn't know, and shows "Update
  Chess".
- Canonical form (used in log entries, and to compare two Tickets): keys in the order `kind`, then
  `days` (or `base`, then `increment`), written as "Canonical JSON" below says.

### The entry

A v2 entry has every v1 field, with `v: "2.0"`, plus:

| Field | Set by | Meaning |
|---|---|---|
| `result` | phone | Only on a `move` with `end: true` and on `timeResult`, and required on both: `"1-0"`, `"0-1"` or `"1/2-1/2"`, the Result the sender's rules core derived. |
| `contact` | phone | Only on `contactOffer`: the sender's half of a Contact, 43 base64url characters. Absent once the Relay has forgotten it. |
| `contactForgotten` | Relay | Only on a `contactOffer` whose `contact` (from v3.2, `contactKey`) the Relay has forgotten: `true`. |

Kinds: v1's kinds without `claim`, plus `contactOffer` and `timeResult`. A `claim` on a v2 Game gets
`400 bad_request`, and so does a `contactOffer` or a `timeResult` on a v1 Game.

| `kind` | Meaning | Who may append |
|---|---|---|
| `contactOffer` | The sender's half of a Contact. Neither closes nor reopens the log. | Either Seat, once per Game, at any time after the Game has started, the log open or closed. |
| `timeResult` | The Result of a Game the Relay closed by time, as the sender's rules core derives it. Neither closes nor reopens the log. | Either Seat, once per Game, only once the Game is closed by time. |

On a `move`, the Relay checks only that `result` is a win for the mover or a draw: White's `move`
may carry `"1-0"` or `"1/2-1/2"`, Black's `"0-1"` or `"1/2-1/2"`. Anything else, `result` on any
kind but `move` and `timeResult`, a `move` with `end: true` and no `result`, or a `timeResult` with
no `result`, gets `400 bad_request`. The other phone compares `result` with the Result its own rules
core derives; a mismatch freezes the Game as "Out of sync" [C5]. `resign` and `drawAccept` carry no
`result`. A `timeResult`'s `result` has its own rule (below).

`contactOffer` rules [PV19]:

- `contact` must be 43 base64url characters. `contact` on any other kind gets `400 bad_request`.
- It repeats the previous entry's `ply`, takes the next `seq`, and is exempt from `time_up` and from
  the 2,000-entry cap. It doesn't change the Deadline or `openDrawBy`.
- A second `contactOffer` from the same Seat gets `409 contact_already_offered`. On a Game that
  hasn't started it gets `409 game_not_started`, as every append does.
- It is accepted on a closed log, after the rematch answer included. The rest of v1's "After the
  end" holds: any kind other than `contactOffer`, `timeResult` and the rematch kinds gets
  `game_closed` on a closed log.
- Idempotent re-append compares `contact` and `result` too, with v1's fields.

`timeResult` rules [PV36]:

```json
{ "v": "2.0", "seq": 41, "ply": 38, "kind": "timeResult", "result": "1/2-1/2", "hash": "9c1b…" }
```

- It repeats the previous entry's `ply`, takes the next `seq`, and its `hash` is the digest of the
  current Position, as for every kind but `move`. It is exempt from `time_up` and from the
  2,000-entry cap. It doesn't move the Deadline or reopen the log.
- It is accepted only on a Game closed by time (`ended.reason` is `"time"`), from either Seat, once
  per Game. An append that arrives at or past the Deadline of an open Game first closes it by time
  (see "Closed by time"), then is judged as on a Game closed by time.
- The Game's state is checked before `result`. On an open log before its Deadline it gets
  `409 game_not_over`. On a log closed by `resign`, `drawAccept` or a `move` with `end: true` it gets
  `409 game_closed`. On a Game that already holds a `timeResult`, another one (any `seq`, from either
  Seat) gets `409 game_closed`, whatever its `result`. An identical re-append at the same `seq` is
  answered from the log (`200`), as for every kind.
- Then `result` must be the win of the side that did not run out (`"1-0"` when Black ran out,
  `"0-1"` when White did) or `"1/2-1/2"`. Anything else gets `400 bad_request`. The Relay can't tell
  which of the two is right: the phones can.
- Once stored, its `result` is copied into `ended.result` (see "The end of a Game").
- The rematch kinds and `contactOffer` are accepted before it and after it.
- No error code is new.

### Losing on time [ADR 0006]

The **Deadline** of the side to move:

```
Deadline = turnStart + days × 86,400,000 + extension
```

`turnStart` is the `serverTime` of the latest `move`, or the Game's `startedAt` before the first
Move. Draw offers, their answers and `contactOffer` don't move it. `extension` is the Outage Grace
below. A Game that hasn't started has no Deadline.

**time_up.** A v2 append of any kind except `rematchOffer`, `rematchAccept`, `rematchDecline`,
`contactOffer` and `timeResult`, arriving at or after the Deadline (checked when the request arrives, by the Relay's
clock), gets:

```json
{ "error": { "code": "time_up", "message": "…", "deadline": 1790259700000, "side": "black" } }
```

`deadline` is the Deadline that passed, extension included. `side` is the side that ran out: the
side to move.

The order of checks on a v2 append [PV16]:

1. The seat secret: `401 bad_seat_secret`.
2. A Game that hasn't started: `409 game_not_started`.
3. `v` (`400 unsupported_version`, `409 version_mismatch`), then the body's format
   (`400 bad_request`).
4. Idempotent re-append: an existing entry at `seq` with the same content answers `200`, even after
   the Deadline or on a closed log, so a retry of an entry stored in time is never refused.
5. For every kind except the rematch kinds, `contactOffer` and `timeResult`: a log closed by
   `resign`, `drawAccept` or a `move` with `end: true` answers `409 game_closed`; a log closed by
   time, or an open log at or past its Deadline, answers `409 time_up` (and an open log closes by
   time). For `timeResult` [PV36]: an open log at or past its Deadline closes by time first; then a
   log closed by `resign`, `drawAccept` or a `move` with `end: true`, or closed by time with a
   `timeResult` already stored, answers `409 game_closed`, and an open log answers
   `409 game_not_over`; then a `result` that is neither the win of the side that did not run out
   nor `"1/2-1/2"` answers `400 bad_request`.
6. `seq_conflict`, then `ply`, `not_your_turn` and the rules for each kind (the closed-log rules
   for the rematch kinds, `contact_already_offered`, `log_full`).

So a late Move on a Game the other side has resigned gets `game_closed`, not `time_up`, and a
`timeResult` from the second phone gets `game_closed`, not `seq_conflict`, even at the `seq` the
first phone's took.

**Closed by time.** When the Relay finds the Deadline has passed, it closes the Game's log and
records `ended: { "reason": "time", "side": "<side that ran out>" }`. It adds no entry: `latestSeq`
doesn't change. It finds this:

- on an append, at the moment it answers `time_up`;
- on any read of the Game (`GET events`, `/sync`, opening `/live`) after the Deadline;
- from the Game Durable Object's alarm, set at the Deadline, so an abandoned Game ends without any
  request [PV29].

From then on a read returns `status: "closed"` and `ended`, and every append of a kind that would get
`time_up` keeps getting `time_up` with the same `deadline` and `side`, so a retry sees the same
answer [PV16]. The rematch kinds and `contactOffer` follow the closed-log rules, and `timeResult`
its own. The live socket sends no message for a close by time; a phone reads `GET events` when the
Deadline it shows has passed.

The Relay decides only that time ran out; a phone supplies the Result [PV36]. Each phone derives it
with its rules core: the side that did not run out wins on time, unless it has only its king left,
which can never give checkmate: then the Game is drawn (V4, FIDE 6.9, the exact case only; the same
rule as a v1 Timeout Claim). The first phone to read the close appends it as a `timeResult`; the
other compares the stored `result` with its own, and a mismatch freezes the Game as "Out of sync"
[C5].

**Heartbeat.** A Cron Trigger every 5 minutes (`*/5 * * * *`) records a beat, the Relay's time, in
the singleton `Heartbeat` Durable Object (a SQLite table of beat times, kept 60 days). A **gap** is
two consecutive beats more than 15 minutes (900,000 ms) apart. Its length is the time between them.

**Outage Grace.** `extension` is the sum of the lengths of every gap that overlaps
`[turnStart, Deadline + 6 h)`. A gap between beats `a` and `b` overlaps it when
`a < Deadline + 21,600,000` and `b > turnStart`. Adding a gap moves the Deadline, which can bring
another gap into range, so the Relay computes it to a fixed point:

```
D0 = turnStart + days × 86,400,000
E  = 0
repeat:
  E' = sum of (b − a) over gaps (a, b) with a < D0 + E + 21,600,000 and b > turnStart
  if E' == E: stop
  E = E'
Deadline = D0 + E
```

The loop ends: `E` only grows, and `Heartbeat` holds finitely many gaps.

The Relay reads `Heartbeat` only when `now` is at or past `D0`. Before that it uses `D0` and answers
no `time_up`.

**Fail-safe** [PV9]. When a time decision is due (`now` at or past `D0`) and the latest beat in
`Heartbeat` is more than 15 minutes old, or `Heartbeat` can't be reached, the Relay treats the
Deadline as not passed: the append is accepted, the read doesn't close the Game, and the alarm is
set again 15 minutes later. The scheduler itself may be down, so an outage never loses a Game. Once
beats resume, the outage is a gap and extends the Deadline.

**`deadline` on reads** [PV18]: `GET events` and `/sync` return the side to move's Deadline. Before
`now` reaches `D0` this is `D0`. From then on it is the extended Deadline as of the latest beat. It
is `null` while `waiting` and once `closed`. A phone's Time Left can therefore grow once, when the
Relay first applies an extension.

### The end of a Game

A v2 read carries `ended`: `null` while the log is open, and once it closes one of:

```json
{ "reason": "final-move", "result": "1-0" }
{ "reason": "resignation", "side": "black" }
{ "reason": "agreement" }
{ "reason": "time", "side": "white" }
{ "reason": "time", "side": "white", "result": "1/2-1/2" }
```

| `reason` | Closed by | `side` | `result` |
|---|---|---|---|
| `final-move` | a `move` with `end: true` | absent | copied from that entry |
| `resignation` | `resign` | the side that resigned | absent |
| `agreement` | `drawAccept` | absent | absent |
| `time` | the Deadline passing | the side that ran out | copied from the `timeResult` once one is stored; absent before [PV36] |

The Game's **end time** is the `serverTime` of the closing entry, or, for `time`, the moment the
Relay closed the log [PV17]; a `timeResult` doesn't change it. It is not returned; the Public Log
uses it.

### Endpoints (v2)

Every v1 endpoint under `/v2/` behaves as its v1 section says, with these differences.

#### `POST /v2/games`: create

```json
{ "v": "2.0", "side": "white", "timeControl": { "kind": "correspondence", "days": 3 }, "invite": "code" }
```

`201` as v1, with `timeControl` in place of `daysPerMove`:

```json
{
  "v": "2.0", "gameId": "5f0c…", "side": "white",
  "timeControl": { "kind": "correspondence", "days": 3 },
  "seatSecret": "q3…", "inviteCode": "ABCD-EFGH", "inviteExpiresAt": 1790172800000,
  "serverTime": 1790000000000
}
```

A missing or malformed `timeControl` gets `400 bad_request`; a live or unknown kind,
`400 unsupported_time_control`. A rematch (`"invite": "token"`) uses the old Game's `timeControl`,
which the phone copies into the body.

#### Redeem and join

`POST /v2/invites/{code}/redeem` and `POST /v2/games/{gameId}/join` take v1's bodies with
`v: "2.0"` and answer as v1, with `timeControl` in place of `daysPerMove`.

#### `GET /v2/games/{gameId}/events?since={seq}`: read

As v1, with `timeControl` in place of `daysPerMove`, plus `ended`:

```json
{
  "v": "2.0", "gameId": "5f0c…", "status": "active", "side": "white",
  "timeControl": { "kind": "correspondence", "days": 3 },
  "createdAt": 1790000000000, "startedAt": 1790000500000, "inviteExpiresAt": null,
  "latestSeq": 3, "latestPly": 2, "openDrawBy": null, "deadline": 1790259700000,
  "ended": null, "rematch": null, "serverTime": 1790001000000,
  "entries": [ … ]
}
```

A matched Game has `createdAt` equal to `startedAt` and `inviteExpiresAt: null`. A read after the
Deadline closes the Game first (see "Losing on time"). A read also records the highest `seq` this
Seat has received (see "Forgetting").

#### `POST /v2/sync` and `GET /v2/games/{gameId}/live`

As v1, for v2 Games. Each `/v2/sync` result's `game` is the object `GET /v2/games/{gameId}/events`
returns: `timeControl` in place of `daysPerMove`, plus `ended`, with the same `deadline`. A read
through `/sync` after the Deadline closes the Game too. A `/v2/sync` result for a v1 Game is
`409 version_mismatch`, and a `/v1/sync` result for a v2 Game too.

The live socket's messages are v1's: `ping`, `presence`, `entry` and `error`, with the close codes
`4001` and `4004`. An `entry` push carries the v2 entry, with `result`, `contact` (from v3.2, `contactKey`) or
`contactForgotten` where they apply. A close by time sends no message [PV18].

### Find an opponent

The singleton `Matchmaker` Durable Object pairs two waiting phones. A **Ticket** is one phone's
request to be paired, keyed by the SHA-256 of the seat secret the phone chose for the Game to come.

#### `POST /v2/match`

```json
{ "v": "2.0", "timeControl": { "kind": "correspondence", "days": 3 }, "seatSecret": "<43 base64url>" }
```

- `seatSecret` is chosen by the phone and written to its file before the request is sent, as for a
  redeem [W9]. It becomes the phone's seat secret in the Game. It must be 43 base64url characters,
  or `400 bad_request`.
- Rate limit: 10 per 60 seconds per client address (`MATCH_LIMITER`) and 100 per 60 seconds per
  IPv6 /48 (`MATCH_WIDE_LIMITER`), keyed as for creates and counted before the body is read [L1,
  L5]. Past it: `429 rate_limited` with `Retry-After: 60`.
- Idempotent per `seatSecret` [W9]: if a Ticket with this secret exists, the Relay answers its
  current state and ignores the body's `timeControl` [PV23].
- Otherwise the Relay opens a Ticket. If 1,000 Tickets are already waiting: `429 matchmaker_full`
  with `Retry-After: 60` [PV12]. If a waiting Ticket has the same `timeControl`, the two are paired
  at once.

Answers, both `200`:

```json
{ "status": "waiting", "ticketExpiresAt": 1790604800000 }
```

From v2.1 a waiting answer may also carry `waitingTimeControls` (see "Switching Time Control
(v2.1)"):

```json
{
  "status": "waiting", "ticketExpiresAt": 1790604800000,
  "waitingTimeControls": [{ "kind": "correspondence", "days": 1 }, { "kind": "correspondence", "days": 7 }]
}
```

```json
{
  "status": "matched", "gameId": "5f0c…", "side": "black",
  "timeControl": { "kind": "correspondence", "days": 3 },
  "startedAt": 1790000500000, "serverTime": 1790000600000
}
```

`side` is this phone's side.

#### `GET /v2/match`

With `Authorization: Bearer <seatSecret>`. Answers as `POST`, or `404 ticket_not_found` when there is
no Ticket for this secret (never opened, expired, or cancelled). A missing bearer, or one that isn't
43 base64url characters, gets `401 bad_seat_secret` [PV23]. Not rate-limited: the secret carries
256 bits.

#### `DELETE /v2/match`

With the bearer seat secret (`401 bad_seat_secret` if it is missing or malformed, as for `GET`).
Cancelling and pairing are serialised by the Matchmaker, so exactly one wins:

- Still waiting: `200 { "cancelled": true }`, and the Ticket is gone.
- Already matched: `409 ticket_matched`. Inside `error`, next to `code` and `message`, it carries
  the matched answer's fields: `status` (`"matched"`), `gameId`, `side`, `timeControl`, `startedAt`
  and `serverTime`. The phone turns the Ticket into the Game.
- No Ticket: `404 ticket_not_found`.

#### Pairing

- First in, first out among waiting Tickets whose `timeControl` is identical (the same canonical
  JSON) [PV11]. A new Ticket pairs with the oldest such Ticket.
- The two secret hashes become the two Seats of a new Game Durable Object (`newUniqueId`). Sides are
  random. `startedAt` is now, so White's time starts at once. The Game has no invite. Before v3.0 it
  was pinned to the `v` of the older Ticket [PV23]. From the Relay that serves v3.0, it gets the
  default pin of "Versions in v3", `"2.0"` while major 2 is served, whichever major either Ticket
  came through.
- A Ticket expires 7 days after it was opened (`ticketExpiresAt`) [PV13]. A matched Ticket is kept 7
  days from the pairing, so the waiting phone can read it, then forgotten. After either, the same
  secret may open a new Ticket.
- One Ticket per seat-secret hash. The Relay can't tell that two Tickets come from one phone. A phone
  holds at most one Ticket, and a waiting Ticket counts toward its 5 Games [E7].
- From v2.1 a waiting Ticket may also be paired by a switch (below): a Ticket that arrived later
  joins the oldest Ticket waiting at the Time Control it names.

#### Switching Time Control (v2.1)

Tickets wait apart by Time Control, so in a small pool two players waiting at 1 and 7 days never
meet. v2.1 tells the player who arrives where a Ticket already waits, and lets them switch there.
Only the arriving player is offered a switch. The Ticket that was waiting first gets exactly the
Time Control it asked for, and its phone is never told or asked anything: the Relay lists, and lets
a switch join, only Tickets opened before the caller's. A 2.0 phone that waits is therefore paired
by a switch exactly as by a new Ticket, and reads the same `matched` answer with its own Time
Control.

**`waitingTimeControls`.** A `waiting` answer of `POST` and `GET /v2/match` carries
`waitingTimeControls` when a Ticket opened before the caller's waits at another Time Control:

- Each element is a Time Control in canonical form, at most once, in offer order (below). A client
  that offers a switch offers the first element first.
- It counts only Tickets opened before the caller's (first in, first out, as in "Pairing"). So the
  phone that arrives sees the Tickets already waiting, on its `POST` answer and on every `GET` while
  it waits, and a phone that was waiting first is never told of a later Ticket.
- It never counts the caller's own Ticket, and never lists the caller's own Time Control: a Ticket
  waiting there would already have been paired.
- When there is nothing to list the key is absent, so the answer is byte for byte the 2.0 answer. It
  is never an empty list.
- It is a reading at the moment of the answer. A Ticket listed may be paired, cancelled or expire
  before the phone acts on it; a switch then gets `409 no_ticket_waiting`.
- A `matched` answer, `409 ticket_matched` and every other answer are unchanged.
- A 2.0 client ignores the key, as it ignores every key it does not know (see "Versions").

**Offer order.** The Relay orders `waitingTimeControls` for the caller's Ticket, whose Time Control
has `days` = *own*: the longest wait first, then the nearest `days` when two have waited a similar
time (owner, 2026-12-08). For each Time Control listed, let *opened* be when its oldest waiting
Ticket was opened (counting only Tickets opened before the caller's, as above), and let
SIMILAR_WAIT_MS = 3,600,000 (1 hour).

1. Sort the Time Controls by *opened*, oldest first; equal *opened* by (|`days` − *own*|, `days`).
2. Cut that list into groups, in order: a group starts at the first Time Control not yet in a group
   and takes every following one whose *opened* is at most SIMILAR_WAIT_MS after the group's first
   *opened*. The next Time Control, if any, starts the next group.
3. Within each group, order by |`days` − *own*|, smallest first, then by `days`, shortest first. The
   groups keep their order.

Each group is measured from its own first Time Control, never from a neighbour, so "within an hour"
never chains: three Time Controls opened at 0, 50 and 100 minutes form the groups {0, 50} and {100}.
Example: a caller at 7 days, with Tickets waiting at 1 day (opened at 0) and at 3 days (opened 59
minutes later), gets 3 days first: a similar wait, and 3 is nearer 7. Had the 3-day Ticket been
opened 61 minutes later, 1 day would come first: it has waited longest. With the correspondence Time
Controls of v2 (1, 3, 7) two listed Time Controls are never equally near the caller's, so the last
key (`days`) only makes the rule total.

Privacy: `waitingTimeControls` names the Time Controls at which a Ticket opened before the caller's
waits, and its order says which of them waited longest when the waits differ by more than an hour.
It holds no Ticket, seat-secret hash, time, count or address. (A second Ticket at a Time Control
pairs at once, so at most one Ticket waits at each.) Over several answers a caller learns more:

- A caller who reads its Ticket again with `GET /v2/match` sees an entry vanish when the older
  Ticket at that Time Control is paired, cancelled or expires, so it learns when that happened.
- A caller who opens, reads and cancels Tickets again and again sees an entry appear in the first
  list after that Ticket was opened, so it learns when that wait began, to within the limit on
  opening Tickets. With the above, it learns how long the wait lasted.
- Anyone can do this: a Ticket opened only to read the list is paired only if someone arrives at its
  Time Control before it is cancelled.

**`POST /v2/match/switch`.** With `Authorization: Bearer <seatSecret>`, the secret of the caller's
waiting Ticket:

```json
{ "v": "2.1", "timeControl": { "kind": "correspondence", "days": 7 } }
```

- `v` is any minor of major 2 (`"2.0"` is accepted too), as in every v2 body. It is not stored: the
  Ticket keeps the `v` it was opened with.
- `timeControl` is the Time Control to switch to, read as in `POST /v2/match`.
- Not rate-limited: like `GET` and `DELETE /v2/match`, it needs the secret of a Ticket, which
  carries 256 bits, and opening a Ticket is rate-limited.

The Matchmaker serialises it with every other Ticket request, so of two switches toward one waiting
Ticket exactly one pairs with it, and of a switch and a cancel, or a switch and a new Ticket,
exactly one takes it. The order of checks:

1. The bearer: `401 bad_seat_secret` when it is missing or isn't 43 base64url characters.
2. The body's size: `413 body_too_large`; a body that isn't a JSON object: `400 bad_request`.
3. `v`: `400 bad_request`, `400 unsupported_version`.
4. `timeControl`: `400 bad_request`, `400 unsupported_time_control`.
5. No Ticket for this secret (never opened, expired or cancelled): `404 ticket_not_found`.
6. The Ticket is already matched (paired before the switch arrived, or by an earlier switch whose
   answer was lost): `409 ticket_matched`, with the matched answer's fields inside `error`, as for
   `DELETE /v2/match`. The phone turns the Ticket into the Game; its `timeControl` says which Time
   Control the Game has.
7. No Ticket opened before the caller's waits at `timeControl` (none waits there, the one there
   arrived later, or it is the caller's own Time Control): `409 no_ticket_waiting` ("That player was
   just matched"). Nothing changes: the Ticket keeps waiting at its own Time Control, with the same
   `ticketExpiresAt`.
8. Otherwise the Ticket takes `timeControl` and pairs with the oldest Ticket waiting there, first in
   first out as in "Pairing" (in practice the only one: a second Ticket at one Time Control pairs at
   once). The answer is `200` and the `matched` answer of `POST /v2/match`, with the new
   `timeControl`. The other Ticket's next read gets the same Game, with the Time Control it asked
   for.

The Game is made as every paired Game is (see "Pairing"): sides at random, `startedAt` now, no
invite, and pinned as "Pairing" says. A switch opens no Ticket, so it adds nothing to the
Matchmaker's daily count of Tickets.

`vectors/match-v2.1.json` holds the answers and refusals above as cases a client and the Relay can
replay. A Relay that also serves v3 answers these cases with the additions of "Versions in v3": `v`
after `status` in each `matched` answer and inside each `409 ticket_matched`, and `majors`
`[1, 2, 3]` in `400 unsupported_version`. A replay against such a Relay expects them.

v3.0 carries the switch as `POST /v3/match/switch` (bearer, body `v` and `timeControl`), answering
as here with v3's `v` (see "Request shapes (v3)"). `waitingTimeControls` comes on the waiting answers
of `POST` and `GET /v3/match`, as here.

### Contacts

A **Contact** lets two players who have played once play again, with no identity beyond a secret
the two phones share. The Relay passes the two halves through a Game and then forgets them. The
phone's Contact screens are parked [PV10]; the protocol below ships with v2.0. From v3.2 the halves
are replaced by Contact keys, and what follows about halves holds only for v2's `contact` (see "v3.2"); the Contact Invites
below are unchanged.

- Each phone makes its half: 32 random bytes, 43 base64url characters. It sends it in a
  `contactOffer` entry. A phone sends its half automatically once a code Game (Share or enter a code)
  has started; after a matched Game, only when the user taps "Play again sometime". A Contact exists
  only if both halves were sent.
- The **contact secret** is computed by the phones only: sort the two halves as ASCII strings, join
  them with `"."`, and take the SHA-256 of those bytes (32 raw bytes).

#### Forgetting [PV20]

The Relay tracks, per Seat, the highest `seq` that Seat has received: the highest `seq` returned to
it in a `GET events` or `/sync` answer, or the `since` of such a read when that is higher (capped at
`latestSeq`), since a read with `since = s` says the phone already holds every entry up to `s`, its
own appends included. An append's own answer and a live push don't count. Once both Seats' highest `seq` is
at or past a `contactOffer`, the Relay blanks that entry's `contact` in storage. Every read after
that returns the entry without `contact` and with `contactForgotten: true`. A `contact` never
enters the Public Log.

Until then the Relay holds both halves, at most until the Game is deleted (see "Retention (v2)"),
and could compute the contact secret and link later Contact Invites to this Game. Once it has
forgotten them it can't: to the Relay a Contact Invite is an ordinary invite at an id it can't
trace.

#### Contact Invite ids [PV21]

A **Contact Invite** is an invite at an id both phones derive from the contact secret:

```
id(n) = lowercase hex of HMAC-SHA256(key = contact secret, message = ASCII decimal of n)
```

`n` starts at 1 (message `"1"`). Both phones keep the same `n`: it goes up by one each time a Game
starts through the Contact Invite at `id(n)`, and only then. An invite that expires or is cancelled
leaves `n` as it is, and `id(n)` can be opened again. To invite, a phone opens `id(n)`. To find an
invite, the other phone reads `id(n)` on each sync. To the Relay, an id is 64 lowercase hex
characters and nothing more.

#### `PUT /v2/contact-invites/{id}`

```json
{ "v": "2.0", "side": "white", "timeControl": { "kind": "correspondence", "days": 3 }, "seatSecret": "<43 base64url>" }
```

- `side` is the creator's side. `seatSecret` is the creator's, chosen by the phone (unlike a code
  create, where the Relay makes it) and written to its file first [W9].
- Rate-limited as `POST /v2/games` (the create limits).
- The Game is stored in the Durable Object named `contact:<id>`, so opening, redeeming and
  cancelling one id are serialised [H6].
- `201`, then `200` with the same body for a retry with the same `seatSecret`, however far the Game
  has gone on since [PV22]:

  ```json
  {
    "v": "2.0", "gameId": "7a1d…", "side": "white",
    "timeControl": { "kind": "correspondence", "days": 3 },
    "inviteExpiresAt": 1790172800000, "serverTime": 1790000000000
  }
  ```

- Another `seatSecret` while the invite is open or after it was redeemed: `409 invite_used`. A phone
  that gets it reads the id and redeems it if it is open: the other phone invited first.
- An `id` that isn't 64 lowercase hex characters: `400 bad_request`.
- The invite expires 48 hours after it was opened. An unredeemed invite's Game is then deleted, as
  for an Invite Code.

#### `GET /v2/contact-invites/{id}`

No auth, not rate-limited (an id carries 256 bits). While the invite is open:

```json
{ "timeControl": { "kind": "correspondence", "days": 3 }, "side": "black", "inviteExpiresAt": 1790172800000 }
```

`side` is the joiner's side. Anything else (never opened, redeemed, expired, cancelled):
`404 invite_not_found` [PV22].

#### `POST /v2/contact-invites/{id}/redeem`

Body `{ "v": "2.0", "seatSecret": "…" }`. Answers as a code redeem: `200` with `v`, `gameId`, `side`,
`timeControl`, `startedAt` and `serverTime`, idempotent for the same secret, `409 invite_used` for
another, `404 invite_not_found` for none. Not rate-limited.

#### `DELETE /v2/contact-invites/{id}`

With the creator's bearer seat secret. As v1's cancel: `200 { "cancelled": true, "gameId": "…" }`,
`409 invite_redeemed`, `404 game_not_found` or `401 bad_seat_secret`.

### The Public Log [ADR 0005]

Every v2 Game with at least one Move enters the Public Log when its log closes, whatever the reason
[PV6]; a Game closed by time enters it once its Result is known or the wait for it is over (see
"Log Day and sealing"), and from v3.6 at once if the Relay judges it (see "v3.6"). A v2 Game that ends before White's first Move (resigned, or White ran out of
time) does not. The singleton `PublicLog` Durable Object (SQLite) holds it. v1 Games never enter it [PV5].

**The restart [ADR 0007, PV47].** The log started again, on the deploy of ADR 0007, in a new
`PublicLog` Durable Object named `log-2`, with the day record below. Its first day is the deploy's
UTC day, written by the first heartbeat after it, and its first `prev` is 64 `0` characters. The
first log (Durable Object `log`, sealed days 2026-12-04 and 2026-12-05, no entries) is retired: it
is never served or sealed again, and its witness files stay on the `log-witness` branch as history.
The first log's day records listed every Entry Hash (`{"day","prev","entries"}`); no Log Day is
served in that form any more.

#### Canonical JSON

Log entries and day records are hashed as canonical JSON:

- Keys appear in exactly the order this section gives, every key present, no other key.
- No whitespace anywhere outside strings.
- Strings hold only the characters their field allows (lowercase hex, UCI, the fixed words below,
  `YYYY-MM-DD` dates), so no string ever needs an escape.
- Integers are written in decimal with no sign, no leading zero, no fraction and no exponent.
- Arrays keep their order.
- The bytes hashed are the UTF-8 encoding, which for these characters is ASCII. `sha256hex` is
  SHA-256 written as 64 lowercase hex characters.

#### Log Entry

```
{"game":"<hex>","timeControl":{"kind":"correspondence","days":3},"moves":["e2e4","e7e5"],"days":[1,1],"endDay":2,"ending":"resignation","result":"0-1"}
```

| Key | Value |
|---|---|
| `game` | `sha256hex` of the `gameId` string (its UTF-8 bytes). |
| `timeControl` | The Game's Time Control, in canonical form. |
| `moves` | Every Move in order, in UCI, as the `move` entries carry them. At least one. |
| `days` | One per Move: `days[i]` is the day number of Move i+1. |
| `endDay` | The day number of the Game's end time. |
| `ending` | `ended.reason`: `"final-move"`, `"resignation"`, `"agreement"` or `"time"`. |
| `result` | `"1-0"`, `"0-1"` or `"1/2-1/2"`, projected from the ending (below). |

A **day number** is (the UTC date of the time − the UTC date of the first Move's `serverTime`) + 1,
counted in whole calendar days. The first Move is on day 1.

`result` [PV8, amended by PV36 and, from v3.1, PV68]: `resignation` → the side that didn't resign
wins; `time` → the stored `timeResult`'s `result`, or, if none was stored when the entry is sent, the
side that didn't run out wins (from v3.1, the time rule's Result when the Relay judges the Game: see
"A Game closed by time with no timeResult (v3.1)"); `agreement` → `"1/2-1/2"`; `final-move` → the
closing Move's `result`.

An entry never holds a time of day, a Seat or seat secret, which phone played which side, how the
players met (code, Contact or Find an opponent), the rematch link, a `contact`, or draw offers.

**Entry Hash**: `h = sha256hex(canonical entry JSON)`. The Relay stores the entry's fields beside
`h`.

#### Log Day and sealing

- The Game Durable Object sends its entry to the `PublicLog` when its log closes. It retries, from its
  alarm, until the `PublicLog` acknowledges. The `PublicLog` stores one entry per `game`; a repeat is
  acknowledged and ignored [PV24].
- A Game closed by time that the Relay does not judge (v3.6: a judged one sends its entry at the
  close) sends its entry when a `timeResult` is stored, or `TIME_RESULT_WAIT_MS`
  (3 × 86,400,000 ms, counted from the close by time) after the close if none has been stored by
  then, whichever comes first [PV37]. `ending` stays `"time"` and `endDay` is still the day number of
  the close by time. A `timeResult` that arrives after the entry was sent is still accepted, once,
  and sets `ended.result`, but the entry already sent never changes: the log is permanent. The Game
  is never deleted before its entry is acknowledged [PV24].
- An entry's **Log Day** is the UTC date of the Game's end time [PV7] (for a Game closed by time,
  the date of the close, not of the send). If that day is already sealed, or is before `first`,
  when the entry arrives, it goes in the earliest unsealed day [PV17]. A Game closed by time that the
  Relay does not judge can wait up to 3 days for its `timeResult`, so its entry often lands in a later
  Log Day than its end date; the entry itself carries only day numbers.
- The first Log Day, `first`, is written by the first heartbeat after the first v2 deploy: each run
  of the 5-minute Cron Trigger, after recording its beat, asks the `PublicLog` to write its
  `log_meta` row if it has none, with that beat's UTC date [PV31]. Until the row exists the
  `PublicLog` acknowledges no entry, and the Game retries from its alarm [PV24].
- A Cron Trigger at 00:05 UTC (`5 0 * * *`) seals every unsealed day up to yesterday, in date order,
  never skipping a day, empty days included. If the trigger missed days, the next run seals them all.
- A day's entries are served only once it is sealed.

**Day record** (canonical JSON) [ADR 0007]:

```
{"day":"2026-12-07","prev":"<fingerprint of the day before>","count":2,"root":"<hex>"}
```

- `prev` is the Fingerprint of the day before, or 64 `0` characters for the first day.
- `count` is the number of entries in the day, redacted ones included.
- `root` is the day's **Merkle root**: the Merkle Tree Hash of RFC 6962 section 2.1, with SHA-256,
  over the day's Entry Hashes sorted ascending (as strings, which for lowercase hex is numeric
  order), in lowercase hex. For entries `h[0..n)`, each leaf is the Entry Hash's 32 bytes, not its
  hex:
  - one entry: `SHA-256(0x00 || h[0])`;
  - n > 1 entries: `SHA-256(0x01 || MTH(h[0..k)) || MTH(h[k..n)))`, where `k` is the largest power
    of two smaller than `n`. No entry is duplicated;
  - no entries: `SHA-256` of no bytes,
    `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.

The **Fingerprint** of a day is `sha256hex(canonical day record JSON)`. Each Fingerprint covers the
day before, so the days form one chain, and covers the day's entries through `root`.

An **inclusion proof** for the entry at position `i` (from 0, in ascending order of `h`) is its
audit path, RFC 6962 section 2.1.1: the hashes of the sibling subtrees from the entry's leaf up to
the root, leaf first, each in lowercase hex. It has at most ceil(log2(`count`)) hashes, none for a
day of one entry. From `h`, `i`, `count` and the proof, a reader rebuilds `root` with the algorithm
of RFC 9162 section 2.1.3.2 (the same check, written as steps), then the Fingerprint, without the
rest of the day. RFC 6962's rules are used unchanged so that its published test vectors check an
implementation. The Relay, the page and chessfax/relay `scripts/verify-log.mjs` share one implementation,
chessfax/relay `public/merkle.js`.

#### Redaction

The operator alone can redact an entry, for a Game published by mistake or under a legal order. It
is not reachable over HTTP: the operator calls the `PublicLog` Durable Object directly. Redaction
deletes the entry's fields and keeps `h`, so the day's `root`, every Fingerprint and every inclusion
proof still verify. A
redacted entry is served as:

```json
{ "h": "<hex>", "redacted": true }
```

There is no user-facing removal (ADR 0005).

#### `GET /v2/log`

```json
{
  "first": "2026-12-04",
  "latest": "2026-12-05",
  "days": [
    { "day": "2026-12-04", "prev": "000…000", "count": 0, "root": "e3b0…b855", "fingerprint": "…" },
    { "day": "2026-12-05", "prev": "…", "count": 2, "root": "…", "fingerprint": "…" }
  ]
}
```

Sealed days only, ascending. `first` is the first Log Day, or `null` until the first heartbeat has
written it [PV31]. `latest` is the latest sealed day, or `null` before the first seal (then `days`
is empty). Each day carries its whole day record (`day`, `prev`, `count`, `root`) and its
`fingerprint`, so the chain can be checked from this answer alone, without any entries. `count`
counts redacted entries too.

#### `GET /v2/log/{YYYY-MM-DD}`

For a sealed day:

```json
{
  "day": "2026-12-05",
  "prev": "…",
  "count": 2,
  "root": "…",
  "fingerprint": "…",
  "entries": [
    { "h": "…", "game": "…", "timeControl": { "kind": "correspondence", "days": 3 },
      "moves": ["e2e4", "e7e5"], "days": [1, 1], "endDay": 2, "ending": "resignation", "result": "0-1" },
    { "h": "…", "redacted": true }
  ]
}
```

`entries` is in the day record's order (ascending `h`). Anything that isn't a sealed day (an
unsealed or future day, a day before `first`, a malformed date) gets `404 not_found` [PV25].

#### `GET /v2/log/{YYYY-MM-DD}/{h}` [ADR 0007]

One entry of a sealed day, with its inclusion proof: a link to one Game that proves itself.

```json
{
  "day": "2026-12-05",
  "prev": "…",
  "count": 5,
  "root": "…",
  "fingerprint": "…",
  "i": 3,
  "proof": ["…", "…", "…"],
  "entry": { "h": "…", "game": "…", "timeControl": { "kind": "correspondence", "days": 3 },
             "moves": ["e2e4", "e7e5"], "days": [1, 1], "endDay": 2, "ending": "resignation", "result": "0-1" }
}
```

`h` is the entry's Entry Hash, 64 lowercase hex characters. `i` is the entry's position in the day,
from 0, in ascending order of `h`; `proof` is its inclusion proof; `entry` is the entry as
`GET /v2/log/{YYYY-MM-DD}` serves it (`{ "h": "…", "redacted": true }` once redacted). The other
fields are the day's, as in `GET /v2/log`. Anything that isn't an entry of a sealed day (an `h` the
day does not hold, an unsealed or future day, a malformed date or hash) gets `404 not_found`.

The three log endpoints are `GET` only, need no auth, and send `Cache-Control: public, max-age=300` on
a `200`. They send no CORS headers, deliberately: the page is served from the same origin, and a
verifier runs outside a browser [PV25].

#### Verifying

A verifier (chessfax/relay `scripts/verify-log.mjs`) needs only `GET /v2/log` and `GET /v2/log/{day}`:

1. Read `GET /v2/log`. The days must run from `first` to `latest` with no date missing. For each
   listed day, `sha256hex` of its day record (`day`, `prev`, `count`, `root`) must be its
   `fingerprint`, and its `prev` must be 64 `0` characters for `first` and the day before's
   Fingerprint otherwise.
2. For each day, read `GET /v2/log/{day}`. For each entry that isn't redacted, rebuild its
   canonical JSON from the served fields (without `h`) and check that its `sha256hex` is `h`.
3. Check that `entries` is sorted ascending by `h`, with no repeat.
4. Rebuild `root` from the list of `h`, and the day record from `day`, `prev`, the number of
   entries and that root. Check that the served `count` and `root` are those, that the record's
   `sha256hex` equals the served `fingerprint`, and that the day agrees with its row in the index
   on `prev`, `count`, `root` and `fingerprint`.
5. Check that the day's `prev` is the day before's Fingerprint (64 `0` characters for `first`).

To check one entry without its day: read `GET /v2/log/{day}/{h}`, check that `entry.h` is the `h`
asked for, rebuild `h` from `entry` as in step 2, rebuild `root` from `h`, `i`, `count` and `proof`
with the algorithm of RFC 9162 section 2.1.3.2 (which itself rejects an `i` outside the day and a
proof of the wrong length), then the Fingerprint from `day`, `prev`, `count` and that root, and check
it against `GET /v2/log`, whose chain step 1 checks. A proof alone does not fix `count`: the same
path can fit a day of another size. `count` is trusted only because the Fingerprint covers it.

The Relay stores every level of each day's tree when it seals the day (each level is the one below
hashed in pairs, a lone last hash carried up unchanged, which builds the same tree as RFC 6962's
split rule), so it reads a proof rather than recomputing it.

A phone finds its own Game by `game`, the `sha256hex` of its `gameId`, in the Log Day of its end
time or a later day.

Test vector (`protocol/vectors/log-entry.json`). A Game with `gameId` of 64 `a` characters, played
on days 1, 1 and 2, resigned by Black on day 3, as the only entry of a first day `2026-12-05`:

```
game        = ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb
entry       = {"game":"ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb","timeControl":{"kind":"correspondence","days":3},"moves":["e2e4","e7e5","d1h5"],"days":[1,1,2],"endDay":3,"ending":"resignation","result":"1-0"}
h           = f7b3d7728729b22f8d8fa2ec956a5a47292e9bfd868a2c6dc449b8073841df14
root        = a7e264f802a5ce5a54ea880590e79c8e9ae76ef015b8fa8d0a84f4ac58216577   (SHA-256 of 0x00 then h's 32 bytes)
day record  = {"day":"2026-12-05","prev":"0000000000000000000000000000000000000000000000000000000000000000","count":1,"root":"a7e264f802a5ce5a54ea880590e79c8e9ae76ef015b8fa8d0a84f4ac58216577"}
fingerprint = b355e4796ad451b7ab4219202db9f033da6069ce4d2d3d2b6e8a7eff4a801307
i, proof    = 0, []
```

The empty day after it, `2026-12-06`, has `root` = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
and Fingerprint `225d5a65f673b3953b61bac381ec6caf22f7d8534224897d6e1bc4ac317d446b`. For roots and
audit paths of more entries, use RFC 6962's published test vectors (the Certificate Transparency
code carries them; chessfax/relay `test/v2/merkle.test.ts` lists the ones the Relay passes).

#### Log code [PV39]

A **Log code** is three words that find a Log Entry: a presentation of the entry's `game`, computed
by the phone and by the public page. It is not a wire field: no request or response carries it, and
it changes no protocol version. It is a label, not a secret, and not a backup of the Game [PV38].

- Input: `game`, the entry's `sha256hex` of the `gameId` (lowercase hex, as in the entry).
- `n40` = the first 10 hex characters of `game` read as an unsigned integer (40 bits).
- `n` = `n40 mod 1296^3` (1296^3 = 2,176,782,336).
- Write `n` in base 1296 as three digits `a, b, c` (`a = n div 1296^2`, `b = (n div 1296) mod 1296`,
  `c = n mod 1296`), and take words `a`, `b`, `c` (0-based) of the word list.
- The code is the three words, lowercase, separated by single spaces: `ebay paper spout`.
- Word list: the EFF short word list 1 (eff.org, 2016), unchanged: 1,296 lines `dddd<TAB>word`, LF
  line endings, final LF; word i is line i+1's second field. Its SHA-256 is
  `8f5ca830b8bffb6fe39c9736c024a00a6a6411adb3f83a9be8bfeeb6e067ae69`. The list never changes once a
  phone ships; English only. The phone ships it as yarosz/light-chess `tool/src/main/assets/logcode/eff_short_wordlist_1.txt`
  and shows no code if the bytes it reads have another SHA-256.
- Matching (the page): normalise the input (trim, lowercase, any run of whitespace or punctuation is
  one separator), require 3 words in the list, compute `n`, and list every entry whose `game` gives
  the same `n`. Several matches are possible; show all. The list's one hyphenated word, `yo-yo`, is
  matched whole: a hyphen or space between `yo` and `yo` does not separate words. The page computes
  no code when the list it fetched has another SHA-256 (in a browser that can compute one).
- The phone shows a code only for a finished v2 Game with at least one Move, the Games that enter the
  log [PV5, PV6].

Test vectors (the phone and the page both pass them):

```
gameId Vq3kR8wLx2NfT6yHc0PzaJ
game   3aef130f1bc12b823d883aea278bcd4561e0aff4cfa062f3d14f150da672a43b
n40    253119106843
n      612355867
words  [364, 752, 1051]
code   ebay paper spout

gameId Vq3kR8wLx2NfT6yHc0PzaK
game   e6c07409a91eae9529c85d1961a3d90880d9f084369ea892d132b5f977595d72
words  [378, 347, 761]
code   elves duct penny

n40 = 0             -> [0, 0, 0]          -> acid acid acid
n40 = 1296^3 - 1    -> [1295, 1295, 1295] -> zoom zoom zoom
n40 = 1296^3        -> n = 0, [0, 0, 0]   -> acid acid acid
```

#### Witness

A GitHub Actions workflow runs daily at 01:00 UTC. It runs the verifier against `/v2/log`, then
writes `witness/<day>.txt` for each newly sealed day on the branch `log-witness`, through GitHub's
contents API (so the commits are verified). The file holds the day's Fingerprint and a newline
[PV25]. If a day's witness file already exists with another Fingerprint, the workflow fails: the
served chain has changed since it was witnessed.

### Analytics [PV26]

The Relay writes to Workers Analytics Engine (binding `ANALYTICS`; dataset `chessfax` in
production, `chessfax_staging` in staging, each started fresh in the rename of 2026-12-05 [PV40];
before it, `chess_relay` and `chess_relay_staging`). Analytics Engine keeps data 3 months. A write
failure never fails a request. Workers observability stays off [H8].

- One data point per request: `blobs = [major, route, status class]`, `doubles = [1]`,
  `indexes = [route]`. `major` is `"v1"`, `"v2"` or `"-"` (for `/health`, the page and unknown
  paths). The status class is `"1xx"` (a `/live` upgrade), `"2xx"`, `"3xx"`, `"4xx"` or `"5xx"`.
- Route names: `health`, `page`, `games_create`, `invite_redeem`, `game_join`, `invite_cancel`,
  `events_read`, `events_append`, `sync`, `live`, `match_open`, `match_read`, `match_cancel`,
  `contact_invite_open`, `contact_invite_read`, `contact_invite_redeem`, `contact_invite_cancel`,
  `log_index`, `log_day`, `log_entry`, (v2.1) `match_switch`, and `unknown` for a path that matches
  no route.
- One data point per event, `blobs = [event]`, `doubles = [1]`, `indexes = [event]`:
  `game_created`, `invite_redeemed`, `match_waiting`, `match_paired`, `game_ended:<reason>` (the
  `ended.reason`), `log_day_sealed`, and (v2.1) `match_switched` for a pairing made by a switch,
  written with its `match_paired`.
- No address, Seat, seat secret, Game id, Ticket or contact id is ever written.
- No endpoint or page reads Analytics Engine; its data and timestamps stay with the operator.

**Daily Matchmaker summary.** The Matchmaker counts the Tickets it opens per source, keyed by
`HMAC-SHA256(salt, clientKey)`, where `salt` is 32 random bytes made at the start of each UTC day
and `clientKey` is the rate-limit key [L1]. Both live only in the Matchmaker's storage. At 00:05 UTC
the cron asks it to write one data point for the day that ended: `blobs = ["matchmaker_daily",
"<YYYY-MM-DD>"]`, `doubles = [tickets, distinct sources, top-source share]`, where the share is the
largest source's Tickets over all Tickets (0 when there were none). Then it deletes the counters and
the salt. Neither the salt nor any key leaves the Durable Object.

### Retention (v2)

- A v2 Game is deleted 30 days after its latest entry or its close by time, whichever is later
  [C6, PV27]. Its log entry is not deleted: the Public Log keeps it.
- An unredeemed invite (Invite Code or Contact Invite) is deleted after 48 hours, as in v1.
- A Ticket is forgotten 7 days after it was opened if it is still waiting, and 7 days after it was
  matched otherwise.
- `Heartbeat` keeps beats 60 days. The Matchmaker's per-source counters and salt last one UTC day.

### What the phone does with this (v2)

v1's list holds, with these changes:

- Create every new Game as v2. A Game created as v1 keeps speaking v1 [E9].
- Never offer a timeout claim on a v2 Game. Learn a close by time from `ended`, and read
  `GET events` when the shown Deadline passes.
- Derive the Result of a Game closed by time with the rules core, the lone-king draw included
  [PV36]. If `ended` has no `result`, append it as a `timeResult` through the pending entry: saved
  first, sent with retry like any other [C8]. If `ended` has a `result` (the other phone's), or the
  phone's own `timeResult` gets `409 game_closed` (the other phone's came first), read the Game and
  compare the stored `result` with its own; a mismatch freezes the Game as "Out of sync" [C5]. The
  Public Log's entry is not compared: it may have been sent before any `timeResult` arrived.
- Treat `time_up` on a pending entry as the Game's end: drop the pending entry and read the Game.
- Set `result` on the Move that ends the Game. Compare a received `result` with the rules core's own
  Result; a mismatch freezes the Game as "Out of sync" [C5].
- While Find an opponent is on screen, read `GET /v2/match` every 15 seconds; otherwise read it from
  the hourly sync job while a Ticket waits [PV28].
- Refuse a Game, Ticket or log entry whose `timeControl.kind` it doesn't know.
- A phone that can't reach the Relay shows that, never a loss.

## v3.0

v3.0 is v2.1 with new request shapes. No request path or query string carries a Game id, an Invite
Code, a join token, a Contact Invite id, a Log Day, an Entry Hash, a Log code, a seat secret, or
anything derived from one. Every v3 path is one of the fixed strings in the table below. The ids
travel in the JSON body. The live socket carries a one-use ticket instead of any id.

v3.0 changes how requests are shaped. It does not change what a Game's entries mean. A Game keeps
its pin, and a Game created through `/v3/` is pinned `"2.0"` for as long as the Relay serves major 2
(see "Versions in v3").

The reason is what Cloudflare keeps. Its zone analytics give the account holder a record of
requests, the **default analytics record**: the client address, the path and the query string, the
time to the second, the status, the size of the response and the user agent. The record is sampled:
at high volume it holds a share of the requests, each standing for several. Cloudflare's
documentation says that record ("adaptive" datasets such as HTTP requests) is kept "at least 31
days" on every plan. Under v2 a path such as `/v2/games/<gameId>/events` ties an address to a Game
in that record. "What the record still shows (v3)" says exactly what remains under v3.

v3 hides ids from that record, not from Cloudflare. Cloudflare carries every request, ends its TLS,
and can read the whole request, body and headers included, in transit.

These hold for v3.0 as v2.0 states them: the entry and its kinds, `seq` and `ply`, appending and
idempotent re-append, draw offers, rematches, Time Control, losing on time and the Outage Grace,
`ended`, Contacts and Forgetting, Find an opponent with v2.1's Switching Time Control (except the
pin of a pairing), the Public Log's entries, day records, Merkle roots and Fingerprints, the rate
limits and the retention rules. So a `waiting` answer of `POST` and `GET /v3/match` carries
`waitingTimeControls` as in v2.1, in the same offer order, and without the key when there is nothing
to list; `POST /v3/match/switch` takes the place of `POST /v2/match/switch`. The v2 errors hold
too, with the additions this section names (`bad_live_ticket`, the `v` rules and the query string).
Where a v2 rule names a v2 path, the v3 request in the table below takes its place.

### Request shapes (v3)

Every v3 request is `GET` or `POST`. A client never sends `PUT` or `DELETE`. Every `POST` has a JSON
body with `v` of major 3, any minor (`"3.0"` from a v3.0 client), except an append, whose `v` is the
Game's pin (see "Versions in v3"). A `GET` has no body.

| Method and path | Auth | Body (besides `v`) | Replaces (v2) |
|---|---|---|---|
| `GET /health` | none | none | unchanged |
| `POST /v3/games` | none, rate-limited | `side`, `timeControl`, `invite`, optional `gameV` | `POST /v2/games` |
| `POST /v3/invites/redeem` | none, rate-limited | `inviteCode`, `seatSecret` | `POST /v2/invites/{code}/redeem` |
| `POST /v3/games/join` | none | `gameId`, `joinToken`, `seatSecret` | `POST /v2/games/{gameId}/join` |
| `POST /v3/invites/cancel` | creator's seat (bearer) | `gameId` | `DELETE /v2/games/{gameId}/invite` |
| `POST /v3/games/cancel` | seat (bearer) | `gameId` | none (new, v3.5) |
| `POST /v3/sync` | a seat per Game (in the body) | `games`: 1 to 5 of `{ gameId, seatSecret, since }` | `POST /v2/sync` and `GET /v2/games/{gameId}/events` |
| `POST /v3/events` | seat (bearer) | `gameId`, then the append body of the Game's pin | `POST /v2/games/{gameId}/events` |
| `POST /v3/live/ticket` | seat (bearer) | `gameId` | none (new) |
| `GET /v3/live` | a live ticket (`Sec-WebSocket-Protocol`) | none: a WebSocket upgrade | `GET /v2/games/{gameId}/live` |
| `POST /v3/match` | none, rate-limited | `timeControl`, `seatSecret` | `POST /v2/match` |
| `GET /v3/match` | the Ticket's seat (bearer) | none | `GET /v2/match` |
| `POST /v3/match/cancel` | the Ticket's seat (bearer) | none | `DELETE /v2/match` |
| `POST /v3/match/switch` | the Ticket's seat (bearer) | `timeControl` | `POST /v2/match/switch` |
| `POST /v3/contact-invites/open` | none, rate-limited | `contactInviteId`, `side`, `timeControl`, `seatSecret` | `PUT /v2/contact-invites/{id}` |
| `POST /v3/contact-invites/read` | none | `contactInviteId` | `GET /v2/contact-invites/{id}` |
| `POST /v3/contact-invites/redeem` | none | `contactInviteId`, `seatSecret` | `POST /v2/contact-invites/{id}/redeem` |
| `POST /v3/contact-invites/cancel` | creator's seat (bearer) | `contactInviteId` | `DELETE /v2/contact-invites/{id}` |
| `GET /v3/log` | none | none | `GET /v2/log` |
| `POST /v3/log/day` | none | `day` | `GET /v2/log/{YYYY-MM-DD}` |
| `POST /v3/log/entry` | none, rate-limited | `day`, `h` | `GET /v2/log/{YYYY-MM-DD}/{h}` |
| `POST /v3/find` | none, rate-limited | `code` or `open`, optional `before` | none (ADR 0007 section 3) |

"Bearer" means `Authorization: Bearer <seat secret>`, as in v2. The default analytics record holds
no request header but the user agent and the referring host, and the bearer already carries the
seat secret in v2, so v3 keeps it where a request acts as one Seat. `POST /v3/sync` keeps its secrets in the body, as v2's does,
because one batch spans several Seats.

Each request answers exactly as the v2 request it replaces, with these rules for the fields that
moved:

- The fields that moved into the body have the formats v2 gave them in the path: `gameId` 64
  lowercase hex characters, `inviteCode` read as v1 reads a code (case-insensitive, `-` and spaces
  ignored, `O` as `0`, `I` and `L` as `1`), `contactInviteId` 64 lowercase hex characters, `day`
  `YYYY-MM-DD`, `h` 64 lowercase hex characters.
- A missing field gets `400 bad_request`. A malformed one gets the error v2 gave the same value in
  the path: a `gameId` that isn't 64 lowercase hex characters gets `404 game_not_found`; an
  `inviteCode` that can't be a code and a `contactInviteId` that isn't 64 lowercase hex characters
  get `400 bad_request`; a `day` that isn't a sealed day, malformed or not, gets `404 not_found`, and
  so does an `h` that isn't an entry of that day, malformed or not.
- The rate limits of `POST /v3/games`, `/v3/invites/redeem`, `/v3/match` and
  `/v3/contact-invites/open` are v2's limits on the same requests, under the same limiter bindings,
  and are counted before the body is read, as in v2. `/v3/find` and `/v3/log/entry` have a new
  limit ("The Public Log (v3)").
- `POST /v3/sync` is also the single-Game read: a read of one Game is a batch of one. Each result's
  `game` is the object v2's `GET events` returns for a v2 Game and v1's for a v1 Game, with the
  Game's own `v`. A read through it counts for Forgetting as v2's `GET events` and `/sync` both do.
  As in v1 and v2, one Game's error is a result with `ok: false` inside a `200`, and never fails the
  batch.
- `POST /v3/contact-invites/read` answers as `GET /v2/contact-invites/{id}`: `200` with
  `timeControl`, `side` and `inviteExpiresAt` while the invite is open, otherwise
  `404 invite_not_found`. It is not rate-limited.
- `POST /v3/match/cancel` and `POST /v3/invites/cancel` answer as the v2 `DELETE` they replace,
  `409 ticket_matched` and `409 invite_redeemed` included.
- `POST /v3/match/switch` answers as `POST /v2/match/switch` ("Switching Time Control (v2.1)"):
  `200` with the `matched` answer and the new `timeControl`, `409 ticket_matched`,
  `409 no_ticket_waiting` (the Ticket keeps waiting, unchanged) and `404 ticket_not_found`. Its
  `matched` answer and the fields inside its `409 ticket_matched` carry `v`, the Game's pin. The Game
  a switch makes gets the default pin, as every v3 pairing does ("Versions in v3"), not the `v` of
  either Ticket. It is not rate-limited.
- Every answer that hands a client a Game says the Game's pin in `v`: create, redeem, join, Contact
  Invite open and redeem (as in v2), and, new in v3, the `matched` answer of `POST` and
  `GET /v3/match` and `POST /v3/match/switch`, and the fields inside a `409 ticket_matched`. The
  Matchmaker gives `/v2/match` the same answer: a v2 client ignores a field it does not know.
- A path that matches no v3 path gets `404 not_found`, and a v3 path with a method it doesn't take
  gets `405 method_not_allowed`, as in v2.
- **No query string.** A `/v3/` request with a query string, even an empty one (`?`), gets
  `400 bad_request`. A client bug that puts an id there is then refused on staging, before it can
  leak on production. The Relay tests the raw request URL (`request.url`) for a `?`, not the parsed
  URL: a parsed URL's `search` is empty for both `/v3/log` and `/v3/log?`, so it hides a bare `?`.
- **Unknown fields are ignored.** The Relay ignores a body field it does not know, as a client does
  (see "Versions"). A later minor adds fields without breaking a v3.0 Relay or client.
- **A place for an anonymous token.** The six rate-limited requests carry no bearer. They may
  carry `Authorization: PrivateToken token="…"` (RFC 9577 section 2.2, Privacy Pass), which a later
  minor may use in place of the address for the rate limits. A v3.0 Relay reads the header, if
  present, before the body and before the limits, and ignores it.

An append, for example:

```
POST /v3/events
Authorization: Bearer qIuq…

{ "v": "2.0", "gameId": "5f0c…", "seq": 3, "ply": 2, "kind": "move", "uci": "e7e5", "hash": "9c1b…" }
```

`gameId` names the Game. It is not part of the entry the phone appends, and idempotent re-append does
not compare it: the entry's `gameId` is still set by the Relay. A `rematchOffer` carries two Game
ids, both in the body: `gameId` (the Game it is appended to) and `rematch.gameId` (the new Game).

A create, for the rematch of a v2 Game: `gameV` is the old Game's pin (see "Versions in v3").

```
POST /v3/games

{ "v": "3.0", "gameV": "2.0", "side": "black", "timeControl": { "kind": "correspondence", "days": 3 }, "invite": "token" }
```

#### Order of checks (v3)

A `/v3/` request is checked in this order. The first check that fails gives the answer.

1. Plain HTTP: `426 upgrade_required`, before anything else, as for every path.
2. The path and the method: `404 not_found`, `405 method_not_allowed`.
3. A query string: `400 bad_request`.
4. `PrivateToken`, if present: read and ignored in v3.0.
5. The rate limit, on the six rate-limited requests (v3.4: and on a note settle or renewal): `429 rate_limited`.
6. The body's size: `413 body_too_large`.
7. The body is a JSON object: `400 bad_request`.
8. `v` (see "Versions in v3"): `400 bad_request`, `400 unsupported_version`.
9. The ids in the body: `400 bad_request` when missing, else the error v2 gave a malformed id in
   the path (above). In `POST /v3/sync`, as in v2's, each Game's id is checked per Game: a
   malformed `gameId` is that Game's `ok: false` result with `game_not_found` inside the `200`.
   Only the batch's shape (1 to 5 Games, each `seatSecret` 43 base64url characters) fails the whole
   request.
10. The body's other fields: `400 bad_request`, `400 unsupported_time_control`. An append is read
    by the parser of the pin in its `v` (v1's for `"1.0"`, v2's for `"2.0"` and `"3.0"`), and a
    create by v2's parser whatever its `gameV`. The Game then checks that pin against its own at
    step 12 (`409 version_mismatch`), so an append with `v: "1.0"` and a kind only v2 has gets
    `400 bad_request` before the Game is asked.
11. The bearer, where the request takes one: `401 bad_seat_secret` when missing.
12. The Game's Durable Object, in v2's order: `404 game_not_found`, `401 bad_seat_secret`, then the
    checks of the request (`409 game_not_started`, `409 version_mismatch`, `409 time_up`, …).

`POST /v3/match/switch` takes steps 1 to 3 and 6 to 8, then its `timeControl` at step 10
(`400 bad_request`, `400 unsupported_time_control`), then the bearer at step 11
(`401 bad_seat_secret` when it is missing or isn't 43 base64url characters), then the Matchmaker in
place of the Game: `404 ticket_not_found`, `409 ticket_matched`, `409 no_ticket_waiting`, in the
order of "Switching Time Control (v2.1)".

This is not v2's order, because in v2 some ids were checked as part of the path. The differences,
each of which changes which error a malformed request gets:

- v2 reads the bearer before the body and before the `gameId`'s format, on cancel, read and append.
  A v2 append with no bearer and an oversized body gets `401`; the v3 one gets `413`. A malformed
  `gameId` with no bearer gets `401` in v2 and `404 game_not_found` in v3.
- v2 checks a Contact Invite id, in the path, before the body. An oversized body with a malformed id
  gets `400` in v2 and `413` in v3.
- v2's documented append order [PV16] puts `game_not_started` before `v` and the body's format. In
  v3 the Worker reads `v` and the body before it asks the Game, so a malformed append on a Game
  nobody has joined gets `400` in v3. Steps 4 and 5 of that order, inside the Game, are kept.
- v2.1's switch reads the bearer before the body. A switch with no bearer and a malformed
  `timeControl` gets `401` in v2.1 and `400` in v3.

A request that is well formed gets the same answer in v2 and v3. `/v1/` and `/v2/` requests keep
their own order unchanged.

### The live socket (v3)

A browser can't set `Authorization` or any header of its own on a WebSocket upgrade. It can set only
the list of subprotocols (`new WebSocket(url, protocols)`), which it sends as
`Sec-WebSocket-Protocol` (RFC 6455 section 4.1). That header is not in the default analytics
record, but it is in the Worker's live tail (`wrangler tail`), in clear: the tail replaces `Authorization`
and a long hex or base64 run in the URL with `REDACTED`, and replaces no other header (Cloudflare's
documentation, "Tail Workers", `TailRequest`). So the header carries neither the Game id nor the seat
secret. It carries a one-use ticket.

1. The phone asks for a ticket:

   ```
   POST /v3/live/ticket
   Authorization: Bearer qIuq…

   { "v": "3.0", "gameId": "5f0c…" }
   ```

   The Relay checks the Game and the Seat as v2's `/live` did (`404 game_not_found`,
   `401 bad_seat_secret`, `409 game_not_started`) and answers `200`:

   ```json
   { "ticket": "x-q5…", "expiresAt": 1790000060000 }
   ```

2. Within 60 seconds it opens the socket with the ticket, once:

   ```
   GET /v3/live
   Upgrade: websocket
   Sec-WebSocket-Protocol: chessfax.v3, ticket.x-q5…
   ```

**The ticket.** A client treats the ticket as an opaque string. The Relay makes it as
base64url(`nonce` ‖ AES-256-GCM(`key`, `nonce`, `plaintext`, `aad`)), unpadded, where `nonce` is 12
random bytes, `plaintext` is the Game id's 32 bytes, the SHA-256 of the seat secret (32 bytes) and
`expiresAt` (8 bytes, unsigned big-endian milliseconds), and `aad` is the ASCII string
`chessfax.v3 live ticket`. That is 100 bytes, written as 134 base64url characters. `expiresAt` is at
most 60 seconds after the ticket is made. 100 bytes leave 4 spare bits in the last character, so the
Relay writes only canonical tickets (spare bits zero: the last character is `A`, `Q`, `g` or `w`)
and refuses any other as malformed (`400 bad_request`, below). A client sends the ticket exactly as
it got it.

**The ticket key.** The Relay stores no secret on disk. Like the key that scrambles addresses, the
ticket key is 32 random bytes held in memory only by an instance of the `AddressKey` Durable Object
class, which never writes it to its storage. It is its own instance, named `live-ticket`, never the
instance (`today`) that scrambles addresses, so a failure or a flood of tickets cannot slow, evict or
reset the address keys that the rate limits use. The key is made when the instance starts and is
replaced when the instance is evicted. Cloudflare may evict an instance that has had no request for
about 10 seconds, so on an idle Relay a ticket can fail to open a few seconds after it was made; the
client then asks for a new ticket (below). A replaced key fails only tickets made before it. The
same instance opens each ticket for the Worker and keeps, in memory, the nonce of each ticket it has
opened until that ticket expires, so a second use fails. The list holds at most the tickets opened
in the last 60 seconds; a forged ticket fails its tag check and never enters it.

**What a forged `GET /v3/live` costs.** A list that doesn't parse is refused by the Worker and costs
one Worker request. A well-formed forged ticket costs one Worker request and one request to the
`live-ticket` instance, which tries one AES-GCM open, fails, and reads and writes no storage. No
limit is keyed on the source of an upgrade, so a flood is bounded by the plan's daily totals: on
the Workers Free plan, 100,000 Worker requests and 100,000 Durable Object requests a day
(Cloudflare's documentation, "Limits" and "Durable Objects pricing"), which every route shares.
Because the instance is separate, such a flood can delay other tickets but never the address keys.

**The upgrade.** The Worker:

- Answers `426 upgrade_required` to a request without `Upgrade: websocket`, as in v2.
- Parses the list. It holds exactly two values, in any order: `chessfax.v3`, and `ticket.` followed
  by 134 base64url characters whose last is canonical (above). Values are compared as written:
  `Chessfax.v3` is not `chessfax.v3`. Any other list (another number of values, a repeat, an empty
  value, a value of another length or alphabet, a ticket whose last character is not canonical)
  gets `400 bad_request` before the upgrade.
- Asks the `live-ticket` instance to open the ticket. A ticket that is forged, expired, already used or
  made under a replaced key gets `401 bad_live_ticket`.
- Removes `Sec-WebSocket-Protocol`, `Authorization` and `Cookie` from the request it passes on,
  sets its internal headers `X-Relay-Major: 3` and `X-Relay-Seat-Hash` (the hash from the ticket),
  and hands the upgrade to the Game's Durable Object, which checks the Game and the Seat as v2's
  `/live` did. The Durable Object never sees a ticket or a seat secret.
- On success answers `101` with `Sec-WebSocket-Protocol: chessfax.v3`, the one value it selects.

Once open, the socket is v2's: `ping`, `presence`, `entry` and `error` messages, the close codes
`4001` and `4004`, at most 256 bytes a message, and no message for a close by time. A Seat opens
`/v3/live` for a Game of any pin.

**The internal headers.** On every request, on every path and every major, the Worker first deletes
any `X-Relay-Major` and `X-Relay-Seat-Hash` the request carried. It sets them only when it forwards
a `/v3/live` upgrade, as above (and `X-Relay-Major` alone on a v1 or v2 upgrade, as today). The
Game's Durable Object reads `X-Relay-Seat-Hash` only when `X-Relay-Major` is `3`; on any other
request it identifies the Seat by the bearer, as in v2. So no client can name a Seat by its hash.

**What a client does when the socket closes or fails.** A browser can't read the body of a refused
upgrade: it sees the socket close. So a client follows these rules:

- **Close code `4001`** (another socket took the Seat): do not reconnect until the player acts (for
  example opens the Game again). Two clients of one Seat would otherwise take the socket from each
  other in a loop.
- **A refused or failed open** (`bad_live_ticket`, or any close before the socket opened): ask for
  one new ticket at once and open again. If that fails too, poll `POST /v3/sync` and try the socket
  again after 5 seconds, doubling the wait each time up to 60 seconds. A socket that opens resets
  the wait.
- **Any other close:** read the Game with `POST /v3/sync`, which says why (a Game that is gone, for
  example), then ask for a new ticket.
- **`expiresAt`** is the Relay's clock. Never compare it with the client's clock, which may be wrong.
  Use a ticket at once, and when it fails ask for another.

**Polling is a complete substitute.** Everything the socket pushes, `POST /v3/sync` returns. A
client with no WebSocket (the Playdate client) and a client behind a forwarder (Oblivious HTTP
carries requests and their answers, not sockets) poll `POST /v3/sync` and miss nothing but
presence.

Evidence, 2026-12-06, on a local HTTPS server that serves chessfax/relay `public/_headers` unchanged (so the
page has its `Content-Security-Policy` with `connect-src 'self'`), Chromium 138, Firefox 139 and
WebKit 18.5 under Playwright 1.53:

| Case | Chromium 138 | Firefox 139 | WebKit 18.5 |
|---|---|---|---|
| `wss:` to the page's own origin, offering `chessfax.v3` and a 134-character ticket; the server selects `chessfax.v3` | opens | opens | opens |
| The same, the server selects no value | fails | opens | opens |
| The same, the server selects a value not offered | fails | fails | fails |
| `wss:` to another origin (the CSP must refuse it) | refused, no request sent | refused, no request sent | refused, no request sent |

The server received the two values unchanged in every case that reached it. So the Relay always
selects `chessfax.v3`.

### The Public Log (v3)

The Public Log's entries, day records, Fingerprints, inclusion proofs, Witness and Log codes are v2's.
Only the reads change.

- `GET /v3/log` answers as `GET /v2/log`, with `Cache-Control: public, max-age=300`. It names no day
  and no Game.
- `POST /v3/log/entry` with `{ "v": "3.0", "day": "2026-12-05", "h": "f7b3…" }` answers as
  `GET /v2/log/2026-12-05/f7b3…`: one entry, its position and its inclusion proof, and the day's
  record and Fingerprint. A phone or a page that checks one Game uses this read, never a whole-day
  read. **Its size is not constant.** The answer holds the entry, and an entry holds the Game's
  Moves, so its size grows with the length of the Game; the proof adds up to ceil(log2(`count`))
  hashes of 64 characters. The size therefore says roughly how long the Game was, and, with the
  Moves published, can narrow which Game of the day it was. No padding is added.
- `POST /v3/log/day` with `{ "v": "3.0", "day": "2026-12-05" }` answers as `GET /v2/log/2026-12-05`.
  It is for the page's list of recent days and for a full audit. **Reading a day shows the day.**
  The day is not in the default analytics record, but the size of the answer is, and on most days that size
  is the day's alone.
- `POST /v3/find` is ADR 0007 section 3's search, with its keys in the body: `{ "v": "3.0",
  "code": { "lo": 612000000, "hi": 612400000 } }` for a range of Log code numbers, or `{ "v": "3.0",
  "open": ["e2e4 e7e5 g1f3", "e2e4 e7e5 b1c3"] }` for at most 20 opening prefixes in UCI, either with
  an optional `before` (the `next` of an earlier answer). It answers as that section says: `through`,
  `count`, `rows` (each with `day`, `i`, `proof` and `entry`), `days` and `next`. A body with both
  `code` and `open`, or neither, gets `400 bad_request`. There is no `/v2/find`: a query string would
  put the typed code in the default analytics record. **Its size is not constant either**: it grows with the
  number of rows and their entries, so a search that finds one Game answers with a size near that
  Game's entry. No padding is added.
- **The cache.** A sealed day's Fingerprint never changes, and its answers change only when an
  entry is redacted. The Worker caches the answers of `/v3/log/day`, `/v3/log/entry` and `/v3/find`
  with the Workers Cache API, so a repeated read costs no Durable Object request.
  - **The key** is `https://log-cache.invalid/<kind>/<hash>`, where `<kind>` is `day`, `entry` or
    `find`, and `<hash>` is the lowercase hex SHA-256 of the canonical JSON ("Canonical JSON", above:
    keys sorted, no spaces, UTF-8) of an object of the fields the Relay parsed from the body, after
    their parsing: `community` (the Relay's own), and `day` and `h`, or `code` (`lo` and `hi` as
    numbers) or `open` (the prefixes in the order sent) and `before`, each only when present. `v`
    and unknown fields are never in it, so a reader cannot skip the cache by varying them. The
    `.invalid` host (RFC 6761) never receives a request, so the key never appears in one.
  - **What is stored:** only a `200` answer, and only for sealed days. A `404` (an unsealed or
    unknown day, an unknown entry) and every error are never stored. A `/v3/find` answer covers only
    sealed days (its `through`), so it is stored, and a newly sealed day shows in it within 300
    seconds.
  - **How long:** the stored copy carries `Cache-Control: max-age=300`, so a redaction shows within
    5 minutes. The copy sent to the client carries no `Cache-Control`, so no browser or proxy keeps
    it.
  - The Cache API is per data center and works on the Relay's custom domains only (not on a
    `workers.dev` address), so the staging check runs on `staging.chessfax.com`.
- **An abusive reader.** The cache helps only a reader who repeats a key. A reader who sends a new
  key each time (another `h`, another `code` range, another `before`) misses the cache every time,
  and each read costs one Worker request and one Durable Object request. Across many sources that
  is bounded only by the plan's daily totals: on the Workers Free plan, 100,000 Worker requests and
  100,000 Durable Object requests a day (Cloudflare's documentation, "Limits" and "Durable Objects
  pricing"), which every route shares. `/v3/log/day` has one key per sealed day, so the cache bounds
  it. `/v3/find` and `/v3/log/entry` therefore get a **per-source limit**:
  - 30 requests per 60 seconds per client address (`LOG_LIMITER`), and 300 per 60 seconds per IPv6
    /48 (`LOG_WIDE_LIMITER`), the two requests counted together, keyed by the scrambled address as
    for creates [L1, L5], and counted before the body is read and before the cache is asked. Past
    it: `429 rate_limited` with `Retry-After: 60`.
  - A page that checks one Game sends one `/v3/log/entry`; a search sends one `/v3/find` per page
    of rows. 30 a minute is far above either.
  - The limit costs one request to the address-key instance per read, as every limited request
    does.
- The answers send no CORS headers, as in v2 [PV25].
- A verifier follows "Verifying" with `GET /v3/log` and `POST /v3/log/day`, and checks one entry
  with `POST /v3/log/entry`.

#### The page's own URLs

The rule covers the public page and the web client, not only their requests: a Log code, a Game id,
an Entry Hash, an Invite Code, a Contact Invite id, or anything derived from one goes in the URL's
fragment, after `#`, never in the path or the query string. A browser never sends the fragment
(RFC 3986 section 3.5), and the page sends `Referrer-Policy: no-referrer`.

- A link to one Game: `https://chessfax.com/#2026-12-05/f7b3d7728729` (the day and the start of the
  Entry Hash), as the page already writes.
- A search: `https://chessfax.com/#q=ebay%20paper%20spout`.
- The page's paths are `/` and `/play/`. `/play/` is the web client. The web client keeps its routes
  in the fragment too, for example `/play/#invite=ABCD-EFGH`, and keeps each Game's id and seat
  secret in the browser's storage.
- The query string holds only these words, none of which names a Game: `sample` with one of `full`, `short`, `empty`, `lone-king`, `huge`; `times` with a whole number from 1 to 40; `about` with `1`; `check` with `1`.
- No path or query string of a link holds a run of 7 or more digits or of 8 or more hex characters.
  A Log code's number has 9 digits and a Game id or Entry Hash is hex, so a link that holds one is
  refused even when it is cut short.
- Old links keep working: the page still reads `?q=` and `?code=` and fills the search box. Such a
  link has already put the code in the default analytics record of the request that loaded the page. New
  links use the fragment, and the page replaces an old link's query with the fragment
  (`history.replaceState`), so a reload or a copied address does not send the code again.

`vectors/requests-v3.json` lists the page's link forms, and `scripts/check.mjs` checks them.

### Versions in v3

In v3 two version numbers say different things, and the Relay keeps two separate lists.

- The **request major** is the major in the path: how a request is sent. The Relay serves request
  majors 1, 2 and 3, and `/health` lists them in `majors`: `[1, 2, 3]`, with `protocol` `"3.0"` (`"3.1"` from v3.1, `"3.2"` from v3.2, `"3.4"` from v3.4, `"3.5"` from v3.5, `"3.6"` from v3.6).
  Retiring a request major removes it from this list ("Retiring a major").
- The **pin** is a Game's `v`: what the Game is, its entry format and its rules. A Game may be pinned
  `"1.0"`, `"2.0"` or `"3.0"`. A Game pinned `"3.0"` has v2's entries and rules: v3.0 changes only
  how requests are sent. A pin never changes, and it stays valid after the request major of the same
  number is retired: a `"2.0"` Game goes on through `/v3/` once `/v2/` is gone.

The rules that join the two:

- **`/v3/` serves a Game of every pin.** The Game's pin picks the parser of an append and the shape
  of the Game in an answer: a v1 Game is read and appended to through `/v3/` with v1's fields, a v2
  or v3 Game with v2's. A v3 client never sends a request to `/v1/` or `/v2/`, so its own requests
  never carry an id in a path. A `/v3/` request never changes a pin.
- **An append carries the Game's pin** in `v`: `"1.0"` in a v1 Game, `"2.0"` in a v2 Game, `"3.0"`
  in a v3 Game, whichever request major it is sent on. A `v` of no pin (any major but 1, 2 and 3)
  gets `400 unsupported_version` with `majors`. A pin that isn't the Game's gets
  `409 version_mismatch` with `gameV`, from the Game. So a Game's entries all carry its own `v`, and
  Chess 0.7.0 never reads an entry of another pin.
- **The pin of a new Game.** `POST /v3/games` takes an optional `gameV`, the pin asked for:
  `"2.0"` or `"3.0"`. Without it the Game gets the **default pin**: `"2.0"` while the Relay serves
  request major 2, `"3.0"` after. Any other `gameV`, `"1.0"` included, gets `400 bad_request`. A
  Contact Invite (`POST /v3/contact-invites/open`) and a pairing by the Matchmaker get the default
  pin.
- **A rematch sends the old Game's pin** in `gameV` [PV32]. A rematch of a `"2.0"` Game is `"2.0"`,
  also after the default flips to `"3.0"`, so a rematch never moves a pair of phones to a new pin.
- **No new v1 Game through `/v3/`.** The Relay cannot tell a rematch from a plain create, and v1
  Games are never published in the Public Log and cannot be lost on time, so a `gameV` of `"1.0"`
  would let any client opt a Game out of both. A v3 client that rematches a v1 Game creates a
  `"2.0"` Game (it omits `gameV`); an Opponent on Chess 0.6.x then sees "Update Chess" (table below).
- **`v` in a v3 body other than an append** is of request major 3, any minor. A `v` that isn't
  `major.minor` gets `400 bad_request`. A `v` of a major the Relay doesn't serve gets
  `400 unsupported_version` with `majors`. A `v` of a major it serves, but not 3, gets
  `400 bad_request`. These are the only `v` errors of a v3 body.
- **Every answer that hands a client a Game says its pin** in `v`: create, redeem, join, Contact
  Invite open and redeem, each `/v3/sync` result's `game`, the `matched` answer of `POST` and
  `GET /v3/match` and `POST /v3/match/switch`, and the fields inside a `409 ticket_matched`.
- A redeem, join or Contact Invite redeem through `/v3/` takes the Seat of a Game of any pin and
  answers with the Game's `v`.
- **Find an opponent pairs across request majors.** A Ticket opened through `/v3/` and one opened
  through `/v2/` on the same Time Control are paired, and the Game gets the default pin, `"2.0"`
  while major 2 is served, so both phones can play it. (v2.0 pinned a Game to the older Ticket's
  `v` [PV23]; a Ticket's `v` is now a request major, not a pin.) A pairing made by a switch gets
  the default pin too. `GET /v3/match`, `POST /v3/match/cancel` and `POST /v3/match/switch` find a
  Ticket opened through `/v2/` too, since a Ticket is found by its seat secret.
- Under `/v1/` and `/v2/` the requests, their answers and their errors are unchanged, with these
  additions a v1 or v2 client ignores: the `v` in a `matched` answer and inside a
  `409 ticket_matched` (`DELETE /v2/match` and `POST /v2/match/switch` included), `3` in the
  `majors` of `400 unsupported_version` and `/health`, the pin of a pairing (above), and from v3.2
  the `contactKey` a `contactOffer` may carry and the reads return (see "v3.2"). A
  request acts only on a Game whose pin is its own major, and any other Game gets
  `409 version_mismatch` with `gameV`. A Game pinned `"3.0"` exists before the flip only if a client
  asked for it with `gameV`; a v3 client does so only to rematch a `"3.0"` Game, so a v2 Opponent
  never meets one in play.

**What a phone on an older Chess sees.** The owner's two phones may be one updated phone and one on
0.7.0, so every 0.7.0 row below must work. Chess 0.6.x speaks major 1 only.

| Case | What happens |
|---|---|
| 0.7.0: a v2 Game, and the other phone updates to a client that speaks v3. | Nothing changes for 0.7.0. The updated phone sends `"2.0"` entries through `/v3/`, and 0.7.0 still reads a v2 Game with v2 entries. The updated phone's requests name no Game; 0.7.0's own requests still carry the Game id in the path. |
| 0.7.0: the updated phone offers a rematch of a v2 Game. | It creates the rematch through `POST /v3/games` with `"gameV": "2.0"` and `"invite": "token"`. The new Game is pinned `"2.0"`. 0.7.0 accepts with `POST /v2/games/{gameId}/join` and plays it. |
| 0.7.0 offers a rematch. | It creates a v2 Game through `/v2/`. The updated phone joins with `POST /v3/games/join` and plays it through `/v3/`. |
| 0.7.0: the updated phone opens a Contact Invite. | It gets the default pin, `"2.0"`. 0.7.0 reads it with `GET /v2/contact-invites/{id}` and redeems it through `/v2/`. The reverse works the same way. |
| 0.7.0: the updated phone shares an Invite Code for a new Game. | The Game gets the default pin, `"2.0"`. 0.7.0 redeems it with `POST /v2/invites/{code}/redeem` and plays it. |
| 0.7.0: Find an opponent with the updated phone. | The Game gets the default pin, `"2.0"`, and both phones play it. |
| 0.6.x: a v1 Game, and the other phone updates. | Nothing changes for 0.6.x. The updated phone sends `"1.0"` entries through `/v3/`. |
| 0.6.x: the updated phone offers a rematch of a v1 Game. | The rematch is pinned `"2.0"` (a v3 client cannot create a v1 Game). 0.6.x tries to join through `/v1/`, gets `409 version_mismatch`, and shows "Update Chess to continue this game". |
| 0.6.x offers a rematch. | It creates a v1 Game through `/v1/`. The updated phone joins with `POST /v3/games/join` and plays it through `/v3/` with v1's entries. |
| 0.6.x: the updated phone shares an Invite Code for a new Game. | The Game is pinned `"2.0"`. 0.6.x redeems through `/v1/`, gets `409 version_mismatch`, and shows "Update Chess". |
| 0.6.x shares an Invite Code. | The Game is pinned `"1.0"`. The updated phone redeems it with `POST /v3/invites/redeem` and plays it through `/v3/`. |
| 0.6.x: Contact Invites and Find an opponent. | 0.6.x has neither (both are v2), so no case arises. |
| Major 2 is retired (see "Retiring a major"). | Every `/v2/` request but the two public log reads gets `400 unsupported_version`, and 0.7.0 shows "Update Chess to continue this game" on every Game. After the update, every Game continues through `/v3/` with the same Seat and the same pin. Until then the Deadline keeps running. New Games get the pin `"3.0"`; a rematch of a `"2.0"` Game stays `"2.0"`. |
| Major 1 is retired. | The same for 0.6.x: "Update Chess" on every Game, which continue through `/v3/` with pin `"1.0"`. |

### Retiring a major

A major stays on the Relay until the operator retires it, and only under a rule the Relay can check.

**What the Relay records.** Each Game's Durable Object records, per Seat, the last request major it
heard from that Seat: the major of the last request that named the Seat, by its bearer or by its
secret in `/sync` (create, redeem, join, append, read, cancel, live ticket or `/live`). It records
no address and no time. It writes the row only when the major changes, so it costs one row write per
Seat per change of client, not one per request. A Seat with no record, in a Game created before the
Relay began recording, counts as last heard on the Game's pin's major. A Game made by the
Matchmaker gives each Seat the major its Ticket was last opened, read or switched on.

**What the totals count.** While the Relay serves a request major older than 3, every open Game (it
exists and its log is not closed, a waiting invite included) writes one Analytics Engine data point
per UTC day: `blobs = ["seat_major"]`, `doubles = [s1, s2, s3]`, where `s1`, `s2` and `s3` are the
number of the Game's Seats (0, 1 or 2) last heard on major 1, 2 and 3. It writes no Game id.

- **The count to retire a major** is the number of Games with a Seat on it: for major 2, the Games
  whose `s2` is above 0.
- **The positive control** is the same day's Seats on the current major, the sum of `s3`. A zero for
  major 2 means "no Seat on major 2" only when the control for the same day is above zero. A zero
  control means the count is broken (the recording, the alarm, or a missing `ANALYTICS` binding),
  and the day says nothing.
- **Sampling.** Analytics Engine may sample what it stores; each stored row carries
  `_sample_interval`, the number of data points it stands for. Every total weights each row by it:
  `SUM(_sample_interval)` for Games, `SUM(_sample_interval * double3)` for the control, and
  `SUM(IF(double2 > 0, _sample_interval, 0))` for the Games with a Seat on major 2. A sampled total
  is an estimate; at the volume of one data point per open Game per day it is expected to be exact,
  and the rule below does not depend on it being exact for any count but zero.
- **One point per Game per day.** The Game keeps, in its storage, the UTC day of its last data point
  (`countedDay`). It writes a point only when today is later than `countedDay`, then sets
  `countedDay` to today. A Game woken twice in one day (by its alarm and by a request) is counted
  once.

The Game has one Durable Object alarm, which already serves retention, the v2 time decision and a
pending publish: it is set to the soonest of them. The count is a fourth time in that same choice
(the next UTC midnight), never a separate `setAlarm`, so it cannot replace the others. Every wake of
the Game, by a request or by its alarm, chooses again.

**What the daily wake costs.** For each open Game, each day: one Durable Object request (the alarm's
wake; Cloudflare counts an alarm invocation as a request), two rows written (`countedDay` and the
next alarm), and one Analytics Engine data point. On the Workers Free plan the account has 100,000
Durable Object requests and 100,000 rows written a day (Cloudflare's documentation, "Durable Objects
pricing"; rows are priced as in D1), so 1,000 open Games spend 1% of the requests and 2% of the rows.
A Game that a request wakes that day anyway costs no extra request. The count stops, and its cost
with it, when the Relay serves no request major older than 3.

A Game that existed before the Relay began recording joins the count at its first wake. Every Game
holds an alarm no later than its deletion date, which is at most 30 days after its last entry
("Retention" and "Retention (v2)"), so within 30 days of that Relay's deploy every Game that still
exists has woken at least once and is counted.

**The rule.** The Relay may retire major 2 when all of these hold:

1. Every client that ChessFax lists (the Light Phone Tool, the web client, the Playdate client and
   the sample client) has a released version that speaks v3.
2. At least 30 days have passed since the Relay that records Seat majors was deployed to
   production, so every Game is counted (above).
3. For the latest whole UTC day before the deploy that retires major 2, the totals count no open
   Game with a Seat on major 2, and the positive control for that day is above zero. The operator
   reads both after that day ends and before the deploy, not on an earlier day.

Major 1 is retired by the same rule with major 1 (`s1`). Scanners that request `/v2/` paths with no
Game behind them count nothing, because only a Game's own Seats are counted.

**When a major is retired.** The Relay drops it from `majors` and from `/health`:

- Every request to the retired major gets `400 unsupported_version` with the remaining `majors`, for
  example `[1, 3]`, except its public log reads that carry no id (below). The Chess that speaks it (0.7.0 for major 2, 0.6.x for major 1) shows "Update
  Chess to continue this game" on every Game.
- Games keep their pins. Their Seats continue them through `/v3/` with the same seat secrets. No
  Game is migrated.
- A Ticket still waiting from the retired major is cancelled: it holds no Game.
- The Deadline of a Game keeps running while a phone has not updated. In a v2 Game, a side to move
  that does not update before its Deadline loses on time, as any v2 Game whose phone stays away
  does; the Outage Grace does not apply, because the Relay is up. In a v1 Game there is no loss on
  time without a claim: once the timeout deadline passes, the other Seat may claim the win
  ("The timeout deadline").
- The Public Log is unchanged. A day sealed before the retirement keeps its Fingerprint.
- **The public log reads stay served.** `GET /v2/log` and `GET /v2/log/{YYYY-MM-DD}` carry no Game
  id and answer as before after major 2 is retired, so independent verifiers and old copies of the
  page keep working. `GET /v2/log/{YYYY-MM-DD}/{h}` carries an Entry Hash and is retired with the
  major. Major 1 has no log reads. `/health` does not list a retired major because of these two
  reads.
- When major 2 is retired, the default pin of a new Game becomes `"3.0"`.

### What the record still shows (v3)

For a v3 request, the default analytics record holds no Game id, Invite Code, join token, Contact
Invite id, Log Day, Entry Hash, Log code or seat secret. That record is sampled, and this hides the
ids from the record, not from Cloudflare, which carries each request and can read it in transit. The
record still holds, for each request it keeps:

- the client address and the time, to the second;
- the method and the fixed path, which is the kind of request (`POST /v3/events` is an append);
- the status, and the size of the request and of the response;
- the user agent, which tells which kind of client sent it (the Tool, a browser, the Playdate);
- through the size of a `/v3/sync` answer, roughly how many Games the sync carried;
- for the live socket, when it opened and how long it stayed open;
- for `POST /v3/log/day`, the day, through the size of the answer ("The Public Log (v3)");
- for `POST /v3/log/entry`, roughly how long the Game was, through the size of the answer, since the
  entry holds its Moves;
- for `POST /v3/find`, roughly how many rows it found and how long their Games were, through the size
  of the answer;
- for an old link with `?q=` or `?code=`, the code, in the query string of the page's own request;
- for as long as the Opponent's phone sends requests on major 1 or 2, the Opponent's requests, which
  name the Game in their paths. Their times alternate with this phone's, so the two addresses can be
  linked to the Game.

Two addresses that act on one Game within seconds of each other can also be linked by their times
alone. Only a forwarder run by a company other than the host would remove that, and a forwarder
carries polling only (see "The live socket (v3)").

### Analytics (v3)

As v2's, with `major` `"v3"` for v3 requests. The v3 requests use v2's route names (`games_create`,
`invite_redeem`, `game_join`, `invite_cancel`, `sync`, `events_append`, `live`, `match_open`,
`match_read`, `match_cancel`, `match_switch`, `contact_invite_open`, `contact_invite_read`,
`contact_invite_redeem`, `contact_invite_cancel`, `log_index`, `log_day`, `log_entry`), and two new
ones: `live_ticket` and `find`. v3 has no `events_read`. The event `match_switched` holds as in
v2.1, for a pairing made by a switch through either major. The daily `seat_major` data points
(`doubles = [s1, s2, s3]`, "Retiring a major") are what the retirement rule reads, weighted by
`_sample_interval`.

### What the phone does with this (v3)

v2's list holds, with these changes:

- Send every request through `/v3/`, for a Game of any pin. Never send a request to `/v1/` or
  `/v2/`: the Relay that serves v3 is deployed before any client that speaks it is released.
- Create a new Game through `/v3/` without `gameV`, so it gets the default pin. Create a rematch
  with `gameV` set to the old Game's pin, except the rematch of a v1 Game, which omits `gameV` and
  so is pinned `"2.0"`. Keep each Game's pin as the Relay gives it in `v`, and give every append
  the Game's pin. A pending entry saved by an older Chess keeps its `v` and is sent through
  `POST /v3/events`.
- Read a Game, one or several, through `POST /v3/sync`.
- Open the live socket with a fresh ticket from `POST /v3/live/ticket`, offering `chessfax.v3` and
  `ticket.<ticket>`, and follow "What a client does when the socket closes or fails": no reconnect
  after `4001` without the player, one new ticket at once after a refused open and then a backoff
  from 5 to 60 seconds with polling, and no comparison of `expiresAt` with the phone's clock.
- Check one Game in the Public Log with `POST /v3/log/entry`, never with a whole-day read.
- Offer a switch of Time Control only from `waitingTimeControls`, the first element first, and send
  it through `POST /v3/match/switch`. On `409 no_ticket_waiting`, keep waiting at the Ticket's own
  Time Control.
- Never put an id in a path, a query string or the path or query of a link. A client's tests check
  every request it sends against `vectors/requests-v3.json`.

## v3.1

v3.1 adds one thing: the **referee**. The Relay checks every entry appended to a Game against the
rules before it stores it, so the Opponent never receives an illegal Move, a false Result or a
`hash` that would freeze its phone as "Out of sync". The Relay holds no chess of its own: it calls a
rules module for the Game's kind of Game (every Game is chess), and the chess module is the rules
the public page runs, held to the rules conformance vectors (`vectors/README.md`) [PV67].

Nothing a 3.0, 2.x or 1.0 client sends or reads changes when its entries are legal and true. There
is no new request, field, kind, pin or `v`: a client keeps sending its Game's pin, and `/health`
says `protocol` `"3.1"`. The refusals below are new error codes, and they come only to an entry the
rules refuse.

### What the referee checks

The referee judges every append, of every pin and on every request major, after every check of the
order of checks has passed (so an entry that 3.0 refuses gets 3.0's answer, and an identical
re-append is answered from the log before the referee sees it). The Position is the start Position
with the Game's stored `move` entries played in order.

| Entry | Checked |
|---|---|
| `move` | `uci` is a legal Move in the Position. `end` is present exactly when the Position after the Move has a Result by "The Result rules" of `vectors/README.md`. On a v2 or v3 Game, `result` is that Result: the mover wins a checkmate, and every other Result is `"1/2-1/2"`. `hash` is the digest of the Position after the Move. |
| `timeResult` | `result` is the time rule's: the side that did not run out wins, unless it has only its king left, when the Game is drawn. |
| every other kind | `hash` is the digest of the Position. |

The checks run in this order, and the first that fails answers:

| Status | `code` | When | Adds |
|---|---|---|---|
| 422 | `illegal_move` | A `move` whose `uci` is not a legal Move in the Position. | nothing |
| 422 | `wrong_result` | A `move` whose `end` or `result` disagrees with the Result rules, or a `timeResult` whose `result` disagrees with the time rule. | `result`: the Result the rules give (`"1-0"`, `"0-1"` or `"1/2-1/2"`), or `null` when the Game goes on after this Move. |
| 422 | `wrong_hash` | An entry whose `hash` is not the digest the rules give. | `hash`: that digest. |

```json
{ "error": { "code": "wrong_result", "message": "…", "result": null } }
```

The 400 answers of 3.0 stay as they were: a `uci` that is no UCI text, a `move` whose `result` is
neither a win for the mover nor a draw, and a `timeResult` whose `result` is neither the win of the
side that did not run out nor a draw are malformed whatever the Position, and get
`400 bad_request` before the referee. A 422 says the entry is wrong for this Position.

`result` and `hash` in a refusal are for logs and debugging. A client never resends an entry with
the value a refusal returned: its own rules core disagrees with the referee, and an entry it cannot
check itself would freeze its own Game on the next read.

### A refused entry

- It is not stored. `latestSeq`, the Deadline, `openDrawBy` and the log stay as they were, and the
  Opponent hears nothing.
- The mover's clock keeps running. A refusal costs nothing else in v3.1, and the Game goes on: the
  same Seat may append another entry at the same `seq`.
- A retry of the same entry gets the same refusal. A client does not resend it: it rolls the entry
  back and tells the player, or for a `timeResult` drops it and does not draft it again.

### Which Games are judged

The Relay keeps, with each Game, the rules state after its latest entry, written in the same
transaction as the entry. A Game created by a Relay that serves 3.1 is judged from its first entry.
A Game created before, or one whose rules state is behind its log, is judged from its next append
if it has at most 150 Moves, the most the Relay replays in one request; a longer one keeps 3.0's
checks until it ends. If the rules module fails on an entry, the Relay accepts the entry with 3.0's
checks rather than refuse an entry it could not judge.

### A Game closed by time with no timeResult (v3.1)

When no `timeResult` is stored by the time a Game closed by time sends its Public Log entry, a Relay
that judges the Game takes the entry's `result` from the time rule, as a `timeResult` would state it:
the side that did not run out wins, or `"1/2-1/2"` if that side has only its king [PV68]. A Game the
Relay does not judge (above) keeps v2's projection, the side that did not run out wins. The entry, once
sent, never changes.

### Analytics (v3.1)

As v3's, with three more events, written as v2's events are (`blobs = [event]`, `doubles = [1]`,
`indexes = [event]`): `referee_refused:<code>` for each refused entry (`<code>` is `illegal_move`,
`wrong_result` or `wrong_hash`), `referee_unjudged` when a Game is marked not judged (more than 150
Moves to rebuild, or stored entries the rules refuse), and `referee_failed` when the rules module
fails on an entry. None names the Game, its Seats or the Move.

### What the phone does with this (v3.1)

- Handle `422 illegal_move`, `422 wrong_result` and `422 wrong_hash` on every append: roll back the
  pending entry at once, without a read and without a resend, and tell the player that ChessFax
  refused it. A refused `timeResult` is dropped and not drafted again.
- Nothing else changes.

## v3.2

v3.2 changes one thing: how two phones set up a **Contact**. In v2.0 each phone sent a random half
and the contact secret was the hash of both, so the Relay held both halves until it forgot them and
could compute the secret in that time. From v3.2 each phone sends an ephemeral **Contact key**, a
P-256 public key, and the secret comes from a Diffie-Hellman exchange: from what the Relay is sent and
stores, two public keys, it can't compute the secret. That protects against anyone who reads the
Relay's storage, then or later, and against a Relay that passes the keys on as sent. It does not
protect against a Relay that swaps the keys while a Contact is set up, nor against linking by
addresses (see "What the Relay can and cannot learn (v3.2)") [PV70].

Nothing a 3.1, 3.0, 2.x or 1.0 client sends or reads changes. There is no new request, kind, pin or
`v`. A `contactOffer` may carry a new field, `contactKey`, in place of `contact`, on every request
major that appends to a v2 or v3 Game (`/v2/` included), and `/health` says `protocol` `"3.2"`.
Contact Invites are unchanged: the same ids from a secret and a counter, the same requests.

### The entry (v3.2)

| Field | Set by | Meaning |
|---|---|---|
| `contactKey` | phone | Only on `contactOffer`: the sender's Contact key, 87 base64url characters. Absent once the Relay has forgotten it. |

A **Contact key** is a P-256 (secp256r1) public key in SEC1 uncompressed form, the byte `0x04`
then X and Y as 32 big-endian bytes each, 65 bytes in all, written as unpadded base64url: 87
characters, the first always `B`. A Relay that serves v3.2 accepts it on a `contactOffer` of a Game
pinned `"2.0"` or `"3.0"`.

The Relay checks its form only. It holds no curve arithmetic and does not check that the point is on
the curve; the phones do.

- A `contactOffer` carries exactly one of `contact` and `contactKey`. Both, or neither, gets
  `400 bad_request`.
- `contactKey` must be 87 base64url characters that decode to 65 bytes whose first is `0x04`, and
  must be the canonical encoding of those bytes (encoding them again gives the same 87 characters).
  Anything else, and `contactKey` on any kind but `contactOffer`, gets `400 bad_request`.
- These form checks are step 3 of v2's order of checks [PV16], with the body's other format checks,
  before the idempotent re-append. `contact_already_offered` stays at step 6. A string with a
  trailing newline is not 87 base64url characters: a pattern whose `$` matches before a final newline
  must not be used.
- The rest of v2's `contactOffer` rules hold for both fields [PV19]: one `contactOffer` per Seat per
  Game, whichever field it carries (a second gets `409 contact_already_offered`), the previous
  entry's `ply`, the next `seq`, exempt from `time_up` and the entry cap, accepted on a closed log.
- An idempotent re-append compares `contact` and `contactKey` too, except that a stored entry whose
  value the Relay has forgotten matches any value of that field: a retry of a stored offer gets the
  stored entry, never a conflict.
- A live push of the entry carries `contactKey` (or `contactForgotten`) as a read does.
- A Relay that serves 3.1 or older answers a `contactOffer` with `contactKey` `400 bad_request`.

```json
{ "v": "2.0", "seq": 42, "ply": 38, "kind": "contactOffer", "contactKey": "BAE5LPAW-i…", "hash": "9c1b…" }
```

### Forgetting a Contact key

The Relay forgets a `contactKey` later than v2's `contact` [PV20]: once both Seats have sent a read
(`GET events`, `/sync`, or their v3 forms) whose `since` is at or past the `contactOffer`. A read's
`since` says the phone already holds every entry up to it; the `seq` returned in an answer does not
count for a `contactKey`, since that answer can be lost on the way. The Relay then blanks the
`contactKey` in storage, and every read after that returns the entry without `contactKey` and with
`contactForgotten: true`. Until then the Relay holds it, at most until the Game is deleted. A
`contactKey` never enters the Public Log.

A public key alone does not give the secret, but the Relay keeps nothing it no longer needs. A Seat
that never reads again (a phone that dropped the Game) leaves the key stored until the Game is
deleted.

### The contact secret (v3.2)

Each Seat that offers a Contact:

1. Makes a fresh P-256 key pair for this offer, never used for any other Game, Seat or purpose. It
   writes the key pair with the pending `contactOffer` (C8), beside the Game's seat secret and out of
   every backup, before the first send. Each X and Y is written as exactly 32 bytes, a leading zero
   byte kept.
2. Appends its `contactOffer` with its public key as `contactKey`. A retry sends the same
   `contactKey`. A `409 contact_already_offered` with no key pair saved for this Game means an earlier
   offer was lost: the phone makes no Contact from this Game.

Each Seat, whether or not it has offered:

3. On first reading the other Seat's `contactOffer` with a `contactKey`, checks it: it decodes as the
   Relay checks it, X and Y are each below the field prime p, the point is on the curve, and it is not
   this Seat's own key. A key that fails is dropped, with no Contact and nothing said to the player
   beyond the Contact not appearing; this Seat's own private key, if it has one, is deleted at once,
   since no other key will come. A key that passes is saved with the Game, in the same save that
   records the entry as read, since the Relay will forget it.
4. Once it holds both its own private key and the other Seat's saved key, computes:
   - `z`: the ECDH shared secret, the X coordinate of (own private key × other public key), always 32
     big-endian bytes, a leading zero byte kept. It is what Java's `KeyAgreement("ECDH")`, WebCrypto's
     `deriveBits` with 256 bits and OpenSSL's `ECDH_compute_key` return.
   - `info`: the ASCII string `chessfax-contact-3.2`, a `.`, the lower of the two `contactKey`
     strings, a `.`, and the higher. The two compare as ASCII strings, character by character: not as
     the decoded bytes, and not by base64url alphabet position, which order some pairs differently.
   - the **contact secret**: HKDF-SHA256 (RFC 5869) with input key material `z`, no salt, `info` as
     above, and 32 bytes of output. No salt means HKDF's default, 32 zero bytes, which give the same
     result as an empty salt; an HMAC that refuses an empty key (Java's `SecretKeySpec`) takes the 32
     zero bytes.
5. Saves the contact secret and the counter `n` = 1 as the Contact, and in the same save deletes its
   private key and the saved other key.

Both Seats get the same secret, whichever offered first and however long the second waited. A phone
never sends v2's `contact` half from v3.2 on, and makes no Contact from one it reads: v2's derivation
needed two halves, and no release of Chess sent one (its Contact screens were parked [PV10]).

The Contact Invite ids are v2's, from this secret [PV21]:

```
id(n) = lowercase hex of HMAC-SHA256(key = contact secret, message = ASCII decimal of n)
```

`n` moves to `n + 1` in the same save that stores the Game started through `id(n)`. The phone that
opens or redeems `id(n)` chooses its seat secret and writes it first (W9), so a phone that crashes
before the Relay's answer is saved sends the open or redeem again, gets the same Game, and moves `n`
then: the two phones' `n` never drift apart.

A found Contact Invite starts a Game only when the player says yes. A phone never redeems one by
itself.

`vectors/contacts-v3.2.json` holds six pairs of key pairs with each Seat's `contactKey`, `z`,
`info`, the secret and the ids for `n` = 1 to 3 (among them a pair whose ASCII order is not its byte
order, one whose `z` starts with a zero byte, and one with a key whose X or Y starts with a zero
byte); a list of `contactKey` values with what the Relay (`accept` or `400`) and a phone (`accept`
or `refuse`) do with each; and the Relay's answers to `contactOffer` appends, retries and
re-appends after forgetting included.
`scripts/contact-vectors.mjs` writes the file, and `node scripts/check.mjs` derives every value
again through WebCrypto.

### Offering a Contact: "Play again sometime"

A Contact exists only when both Seats of a Game have sent a `contactOffer` with a `contactKey`. One
player can't make one alone, and the Relay is never asked to. A phone sends at most one offer per
**chain** of Games, a Game and its rematches:

- In a Game from Find an opponent, or a rematch of one, a phone sends its offer only when its
  player chooses "Play again sometime", at any time from the Game's start, and only if it sent none
  earlier in the chain. It may show that the other Seat has offered (the entry is in the log both
  read), and the player may answer with their own offer or not at all.
- In the Game an Invite Code started (Share or enter a code), a phone sends its offer once the Game
  has started, as in v2: the two players already know each other. Its rematches send none.
- In a Game from a Contact Invite, and in its rematches, a phone sends no offer: it already holds the
  Contact.

Two players who are already Contacts and meet again through Find an opponent can't recognise each
other, by design. If both choose "Play again sometime", each phone holds two Contacts for one person.

A Contact can be one-sided: the phone that answers second makes its Contact on reading the first
offer, and can't know whether the first phone still holds its private key (it may have dropped the
Game first, or lost the key). The first phone then never makes the Contact, and the second phone's
invites expire unanswered, as after a silent delete. A phone keeps a Game it offered in, with its key
pair, until the other Seat's key is read or the Game is deleted from the Relay.

### Expiry (v3.2)

- An offer can be answered while the Game is on the Relay: a Game of pin `"2.0"` or `"3.0"` is deleted 30 days after its
  latest entry (see "Retention (v2)"), and a `contactOffer` is an entry, so each offer starts that
  count again. Once the Game is gone, or once the phone drops it from its own list, the phone deletes
  its private key and any saved key, and the offer lapses with no Contact.
- A Contact has no expiry. The Relay holds nothing of it, and the phone keeps it until its player
  deletes it.
- A Contact Invite expires 48 hours after it was opened, as in v2. `n` moves only when a Game starts
  through `id(n)`.
- Deleting a Contact deletes its secret and `n`, and cancels the phone's own open Contact Invite if it
  has one. The other phone is never told: its later invites expire unanswered.

### What an old client or Relay sees

- A 3.1, 3.0 or 2.x phone reads a `contactOffer` with `contactKey` as it reads every
  `contactOffer`: an entry that changes nothing in the Game (it ignores fields it doesn't know). It
  never sends one, so a 3.2 phone that offers to it waits, and its offer lapses as above.
- A 3.2 phone can't tell an old phone from a player who didn't choose "Play again sometime". Neither
  can its player, and nothing needs to.
- A Relay that serves 3.1 or older answers `contactKey` with `400 bad_request`. A phone may check that
  `/health` says `protocol` `"3.2"` or later first, comparing the major and the minor as numbers; a phone that gets that `400` deletes the key pair
  and treats the offer as not sent.
- A Relay that serves 3.2 still accepts and forgets v2's `contact` halves as v2 says, so no 3.0
  client breaks.

### What the Relay can and cannot learn (v3.2)

- What it stores: two public keys, until it forgets them. Computing the secret from them is the
  elliptic-curve Diffie-Hellman problem on P-256, for which no efficient method is known on today's
  computers. A large quantum computer could solve it, so anyone who recorded both keys in transit
  could compute the secret on one; forgetting limits what the Relay keeps, not what was recorded.
- What it could see if it watched: each phone reads its Contacts' next invite ids on every sync, from
  its own address, beside its other requests. An id read again and again is a stable label for that
  phone's interest in one Contact, and the read of `id(n + 1)` follows the start of the Game at
  `id(n)`. A Relay that kept records of addresses, ids and times could link a Contact's invites to
  each other, and to the phones' other Games, as v2 and v3.0 say of every request (see "What the
  record still shows (v3)"). v3.2 removes what the Relay could compute from what it stores, not what
  the network shows it.
- A swap: whoever can change what the Relay serves, by changing its code or its deploy, or Cloudflare,
  which ends TLS for it, could swap the two keys while a Contact is set up (a man in the middle),
  hold a secret with each phone, and link that Contact's later Games. The two phones would still play
  each other through it, so nothing in v3.2 shows the swap. The Relay's code is public, and
  chessfax/relay's daily running check compares the deployed Worker with a build of its commit, which
  would show a changed Relay after the fact but not a swap by Cloudflare. Comparing a short code on
  the two phones would detect a swap; no version plans it yet.
- An open Contact Invite: its id is all a redeem needs, so while it is open the Relay, or anyone who
  reads requests in transit, could take the other Seat, as with an Invite Code or a join token. The
  invited phone would then see the invite gone.

### Ratings and Contacts

A Game from a Contact Invite, and its rematches, is never rated: two players who arrange a Game can
arrange its Result, as with an Invite Code. The Game in which a Contact is made stays as Find an
opponent made it. There is no rating in the protocol yet; this binds the one that comes.

### What the phone does with this (v3.2)

- Offer a Contact with `contactKey` as above, once per chain, with the key pair saved before the first
  send, and treat a `400 bad_request` on it as an offer not sent.
- Save the other Seat's `contactKey` on first reading it, whether or not this Seat has offered.
- Keep each key pair, each saved key, and each Contact's secret and `n`, with the seat secrets, out of
  every backup.
- Check each Contact's next invite id on each sync, open one to invite, and redeem one it finds once
  its player says yes, as in v2's Contact Invites, moving `n` with the Game's save.

## v3.4

v3.4 adds a **rating** to Games from Find an opponent. The phone carries its own rating as a
**note** the Relay signs. It shows the note when it opens a Ticket, and every request that uses the
note answers the next one. The Relay keeps no account and no record per player. What it stores is
listed in "What the Relay stores (v3.4)", and none of it links two Games of one player for someone
who reads storage without the Relay's Worker secrets. v3.3 is reserved for the fax-number mailbox
and is not part of this text [PV74].

Nothing a 3.2, 3.1, 3.0, 2.x or 1.0 client sends or reads changes. A client that sends no note plays
unrated, as before. The new fields are optional (`note` on `POST /v3/match`; `note`, `token` and
`rating` in answers), the new requests are under `/v3/note/`, and `/health` says `protocol` `"3.4"`.

### Which Games are rated

A Game is **rated** when all of these hold:

- Find an opponent paired it (`POST /v3/match`, or a switch, `POST /v3/match/switch`), and both
  Tickets were opened with a note. A rematch, an Invite Code, a Contact Invite, a fax-number Game and
  Play in person never are: two players who arrange a Game can arrange its Result.
- It has at least one `move` entry.
- The referee judged every entry of it ("v3.1", "Which Games are judged"). A Game in which the rules
  module failed on an entry, or one marked not judged, is unrated. A failure of the rules module is a
  Relay bug: each one is counted (`referee_failed`) and fixed in chessfax/protocol.

Whether a Game is rated is decided when it closes, and never changes after.

### The note

A note says, for one player: their rating, its deviation and volatility (Glicko-2), how many rated
Games it counts, the conduct count, the day it was issued, the Games still open on it, and which key
signed it.

| Field | Bytes | Meaning |
|---|---|---|
| `ver` | 1 | `1`. |
| `kid` | 1 | The signing key, 1 to 255 (see "Note keys"). |
| `rating` | 4 | The rating in hundredths of a point: `150000` is 1500.00. From `10000` to `400000`. |
| `deviation` | 4 | The rating deviation in hundredths: from `3000` to `35000`. |
| `volatility` | 4 | The volatility in millionths: from `1` to `100000`. |
| `games` | 4 | Rated Games counted. It stops at its largest value. |
| `conduct` | 2 | The conduct count (see "The conduct count"). It stops at its largest value. |
| `day` | 2 | The UTC day the note was issued, as days since 1970-01-01. |
| `id` | 16 | Random bytes the Relay draws for each note. |
| `n` | 1 | The number of open Games, 0 to 5. |
| `open` | 16 × `n` | The token of each open Game, in ascending byte order, no two equal (see "Tokens"). |

The integers are unsigned and big-endian. The **body** is the fields in this order, 39 + 16 × `n`
bytes. The Relay signs, with Ed25519 (RFC 8032), the ASCII string `chessfax-note-3.4`, a zero byte,
then the body. A note on the wire is the unpadded base64url of the body followed by the 64-byte
signature: 138 characters with no open Game, 244 with five.

`kid` and `open` are the two fields beyond a rating's own numbers. `kid` lets a key be replaced.
`open` binds each Game's result to the one note that opened it. A token names a Game only to the
Relay, which alone can compute it, and it is never stored outside the Relay's sealed records. The note
holds no Seat, Game id, address or time finer than a day.

A note is **well formed** when its text is the canonical unpadded base64url of some bytes, `ver` is 1,
its length is 39 + 16 × `n` + 64 with `n` at most 5, every field is in its range, and the tokens are in
strictly ascending order. A note is **valid** when it is well formed, `kid` names a key the Relay
accepts, and the signature verifies under that key. A note **expires** 180 days after its `day`: it
is accepted through day `day` + 180 and refused from `day` + 181.

A new player's first note starts at rating 1500.00, deviation 350.00, volatility 0.06, no Games and
conduct 0. A rating is **provisional** while its deviation is above 110.00.

### Note keys

The Relay signs with one key at a time, held as a Worker secret. Its public keys are published:

```
GET /v3/note/keys

200 { "keys": [
  { "kid": 2, "publicKey": "<43 base64url>", "signs": true, "acceptedUntil": null },
  { "kid": 1, "publicKey": "<43 base64url>", "signs": false, "acceptedUntil": "2027-12-01" } ] }
```

`publicKey` is the 32-byte Ed25519 public key in unpadded base64url. The list holds every key the
Relay accepts, and no other. It is not rate-limited, takes no body and no query string
(`400 bad_request`), and may be cached for an hour.

- **Rotation.** A new key gets the next `kid` (never reused) and signs every note from then on. The
  key it replaces gets `signs: false` and `acceptedUntil` 181 days after the rotation, when every
  note it signed has expired, then leaves the list. Until then its notes are accepted, and the next
  request that uses one answers a note under the new key.
- **A key taken out at once** (a leaked key) leaves the list at once, and its notes get
  `401 bad_note`. Their holders start again at 1500. A leaked key can sign any rating; it exposes no
  Game and no Seat.
- A client never needs the list to play: the Relay checks every note it is sent. The list is for a
  client that shows a note it has not used, and for anyone who wants to check one.

### Tokens

The Relay holds a second Worker secret, the **token key**, used only for tokens and the keys of its
own records. A Ticket's **seat hash** is the SHA-256 of its seat secret, the value the Relay already
stores. The **token** of a Ticket, and of the Game it becomes, is the first 16 bytes of

```
HMAC-SHA256(token key, "chessfax-note-3.4/open" || seat hash || opened at)
```

where `||` joins bytes, the label is ASCII, and `opened at` is the moment the Relay first took the
request that opens the Ticket, in milliseconds, 8 bytes big-endian ("Using a note once"). A Ticket
opened again later with the same seat secret gets another token. Only the Relay can compute a token: the phone learns its own from the answer
that adds it (`token`).

### Results

When something ends that a token stands for, the Relay writes a **result** for the token in its store
of notes: what the note that holds the token must take in.

| The token's Ticket or Game | Result |
|---|---|
| The Game closes rated. | `rated`, with the Seat's `score` (2 a win, 1 a draw, 0 a loss), its `conduct` point (0 or 1), and the Opponent's rating and deviation as their note showed at their Ticket. |
| The Game closes unrated. | `unrated`. |
| The Ticket ends unpaired: cancelled, expired, or removed with a retired request major. | `unrated`. |
| The Game is cancelled (v3.5). | `unrated`. |

A Game keeps the token of each Seat whose Ticket had a note, also when the other Ticket had none (the
Game is then unrated from the start), so every token gets a result. Every Game closes, by its last
entry or by time, and every unpaired Ticket ends within 7 days, so every result is written. A Ticket
that expires gets its result by the end of the day it expired at the latest, without waiting for a
request.

The Seat's score is the Game's Result: a `final-move` Game's `result`; a resignation is a loss for the
side that resigned; an agreement is a draw; a Game closed by time takes the time rule's Result, as
"A Game closed by time with no timeResult (v3.1)" states it, whether or not a `timeResult` was stored.

The Relay writes the result in the same request, or alarm, that closes the Game or ends the Ticket,
or retries until it is written. A write never replaces a result already written for the token, and
never writes one for a token already settled: a settle empties the result and keeps it, marked
settled, for as long as it would have been kept. A result is kept until 211 days after it was written, past the last day any note holding its token can be used
("Overdue").

### Requests (v3.4)

| Method and path | Auth | Body (besides `v`) | Answers with |
|---|---|---|---|
| `POST /v3/match` | none, rate-limited | as v3.0, plus optional `note`: a note, or `"new"` | as v3.0, plus `note` and `token`, and `rating` when matched |
| `GET /v3/match` | the Ticket's seat (bearer) | none | as v3.0, plus `rating` when matched |
| `POST /v3/note/settle` | none, rate-limited | `note` | `note` and `settled` |
| `POST /v3/note/renew` | none, rate-limited | `note` | `note` |
| `GET /v3/note/keys` | none | none | `keys` |

`v` in every body is `"3.4"` (any 3.x is accepted, as in v3.0). A `token` in an answer is 16 bytes as
22 unpadded base64url characters. Every `note` in an answer is the phone's note from then on: the phone
writes it over the one it holds before it does anything else (W9), once it has checked it ("What
the phone does with this (v3.4)"). The note it presented has been
used, and is refused from then on except in a retry of the same request ("Using a note once").

#### Opening a Ticket with a note

```
POST /v3/match

{ "v": "3.4", "timeControl": { "kind": "correspondence", "days": 3 }, "seatSecret": "<43>", "note": "<note>" }

200 { "status": "waiting", "ticketExpiresAt": 1797033600000, "note": "<next note>", "token": "<22>" }
```

- `"note": "new"` asks for a first note. Any other value must be a valid note with fewer than 5 open
  Games, none of them overdue.
- The answer's note is the presented one with this Ticket's token added, a new `id`, the current
  `kid` and today's `day`, and `token` is that token. The Ticket counts as an open Game from now on,
  as a waiting Ticket counts toward a phone's 5 Games [E7].
- The Ticket keeps the numbers the note showed (rating, deviation, games, conduct and the number of
  open Games, this Ticket included), sealed.
- A note sent for a Ticket that already exists and that this request did not open is not used: the
  answer is the Ticket's state, with no `note` and no `token`.
- A retry of `"note": "new"` with the same `seatSecret` gets the stored answer, its note and token
  included ("Using a note once").
- A retry that finishes a held request after its Ticket is gone (cancelled, expired, removed with a
  retired request major, or forgotten 7 days after pairing) gets `{ "status": "waiting", "note": "<next note>", "token": "<22>" }` with no
  `ticketExpiresAt`: the note is used and holds the token, and the token's result is written or will
  be. That answer is stored like any other. The phone reads the Ticket with `GET /v3/match`, gets
  `404 ticket_not_found`, and settles the token.
- `POST /v3/match/cancel` is unchanged and takes no note. Cancelling a Ticket opened with a note
  writes its result (`unrated`), and the phone frees the slot with a settle.

When the Ticket is paired, the `matched` answer (of `POST` and `GET /v3/match`, of a switch, and the
fields of a `409 ticket_matched`) carries `rating` when both Tickets had a note:

```json
{ "status": "matched", "v": "2.0", "gameId": "5f0c…", "side": "black", "…": "…",
  "rating": { "white": { "rating": 162311, "deviation": 29032, "games": 1, "conduct": 0, "open": 2 },
              "black": { "rating": 150000, "deviation": 35000, "games": 0, "conduct": 0, "open": 1 } } }
```

Each side is what that side's note showed at its Ticket, in the note's units. Every `POST /v3/sync`
result for the Game carries the same `rating` object in its `game`, for the life of the Game. A Game
without it is unrated from the start. A Game with it may still close unrated (no Move, not judged) or be cancelled (v3.5), which is unrated too.

#### Settling

```
POST /v3/note/settle

{ "v": "3.4", "note": "<note>" }

200 { "note": "<next note>",
      "settled": [ { "token": "<22>", "outcome": "rated", "score": 2, "conduct": 0 },
                   { "token": "<22>", "outcome": "unrated" } ] }
```

A settle takes in every result written for a token the note holds, all at once, in the order they
were written (the earlier first; two written in the same millisecond, in ascending token order). The
phone does not choose which or in what order: Glicko-2 gives a slightly different rating for another
order, by up to about 18 points on a provisional note. The next note has those tokens removed, a new
`id`, the current `kid` and today's `day`, and for each result:

| `outcome` | What changes in the note |
|---|---|
| `rated` | The update below with the result's `score`; `games` + 1; `conduct` + the result's `conduct`. |
| `unrated` | Nothing but the token. |

`settled` lists them in that order. A note that holds no token with a written result gets
`409 game_not_over`: nothing has ended yet. A settle needs no seat secret: the tokens, which only the
note's own chain holds, are the proof. Rate limit: as renewing.

#### Renewing a note

`POST /v3/note/renew` with a valid note answers a note with the same numbers and open Games, a new
`id`, today's `day` and the current `kid`. A phone renews a note that is more than 90 days old, so that
it does not expire while the player is away. Rate limit: 10 per 60 seconds per client address and 100
per 60 seconds per IPv6 /48, under their own limiters, counted before the body is read.

### Overdue

A note is **overdue** when one of its tokens has a result written more than 30 days ago (days here and
in "Using a note once" are UTC days). An overdue
note is refused (`409 note_overdue`) by `POST /v3/match` and `POST /v3/note/renew`; a settle is never
refused for it, and takes in every written result at once. So a phone can leave a result unsettled
for 30 days and no longer: after that it settles, or stops using the note and starts over (see
"Starting over"). Holding back a lost Game never keeps a rating in play.

The last request that can carry an overdue token's note is a settle, which removes the token. Every
other answer's note is dated no later than 30 days after the result of any token it holds (a late
finish of a held Ticket carries the hold's day, when the note was not overdue), so it expires within
210 days of that result. A result
is therefore kept 211 days, and no note outlives it.

### The rating update

Glicko-2 (Glickman, "Example of the Glicko-2 system", 2013) with τ = 0.5, ε = 0.000001 and the scale
173.7178, one Game as one rating period. `rating/glicko2.js` is the reference: the Relay runs it, and
`vectors/rating-v3.4.json` holds its results. Only the Relay computes the update; a client never
needs to, and one that does may differ in the last unit, since `exp` and `log` are not exactly the
same on every platform.

- The player's values are the presented note's at the moment of the settle: rating, deviation and
  volatility, divided by 100, 100 and 1,000,000.
- The Opponent's are the rating and deviation in the result, the numbers both phones were shown.
- The results are rounded to the note's units by `floor(x + 0.5)` and held to the note's ranges
  (rating 100 to 4000, deviation 30 to 350, volatility at most 0.1).

Several open Games combine because each result enters exactly one note: the note that holds its
token, whose next note no longer holds it, and the result is removed when settled. Results settled
together are applied one after the other, each against the player's values as the previous one left
them, in the order they were written.

### The conduct count

The Relay decides a Game's conduct point for each Seat when the Game closes, from what it already
sees. A Seat gets 1 when the rated Game closed by time against it and either:

- **abandoned**: the Relay had never sent that Seat the Opponent's latest `move` entry, in a read
  or on the live socket. The phone stopped asking about the Game; or
- **lost on time after a refusal**: the referee refused an entry of that Seat after the Opponent's
  latest `move` entry, and the Seat then ran out of time.

Otherwise 0, and never more than 1 for one Game. A player who read the Move and let the time run out
is not counted: the Relay can't tell them from a slow player. The count is shown, and in v3.4 it
changes nothing else.

### Using a note once

Every request that takes a note **uses** it, unless it is refused: the Relay records the use and
answers the next note. A used note gets `409 note_spent` in any other request, so a phone can't go
back to an older note to undo a loss.

- **A retry gets the stored answer.** The Relay keeps, with each use, the request it was used for and
  the answer, sealed. The request is the use (`match` with the Ticket's seat hash, `settle`, or
  `renew`). A retry of the same request with the same note gets the stored answer byte for byte, after
  a key rotation included, for as long as the use is kept: through the used note's `day` + 181. The
  Relay looks for a stored use first, right after it has checked the note's form and signature, and
  before any other check. A first note (`"new"`) is kept the same way under the Ticket's seat hash.
- **Opening a Ticket spans two parts of the Relay**, the store of notes and the Matchmaker, and goes
  in three steps. The store first **holds** the note for this request, after the checks below, and
  records the request's body, the day it took it and the Ticket's token, made from the moment it took
  it. The Matchmaker then opens the Ticket with that token, unless it
  already opened one with it, or finds a Ticket for the seat secret that this request did not open.
  It keeps a keyed hash of every token it has opened, and of every token it has refused, until the
  day the hold was taken + 181, which is at least as long as the hold is kept. Its first answer for a token is final: a token it opened stays opened, and a token
  it refused is refused at every later step. Last, the store
  records the use with the answer, whose note carries the hold's day, not the day it finishes, so a
  late finish never makes a note younger than its results allow ("Overdue"). A try that finds its note
  held for the same seat hash repeats the Matchmaker's step with the recorded body, which does nothing
  the second time, and finishes, also after the held note's expiry; two tries at once get the same
  answer. Until then a hold does not lapse: it is kept, like a use, through the held note's `day` +
  181, a day after the note itself expires (for a first note, `"new"`, through the day the hold was
  taken + 181), and a retry finishes it at any time before that. A phone
  that never finishes has a note held for good, as if it had thrown it away.
- **A refusal lets the note go.** If the Matchmaker refuses the token (`429 matchmaker_full`), or
  finds a Ticket for the seat secret that this request did not open, the store lets the note go and
  it is not used; it lets it go only for that token, so a later hold of the same note, with a new
  token, is never let go by an earlier refusal. A later step for a refused token answers the state of
  that other Ticket, or `429 matchmaker_full` with `Retry-After` once that Ticket is gone. Either
  way the note was not used and the phone keeps it. On the other Ticket's state (no `note`, no
  `token`), that Ticket is unrated, as a Ticket opened without a note. On `429`, the phone sends the
  request again after `Retry-After`, and the store holds the note afresh with a new token.
- **Settling and renewing** touch only the store of notes and happen at once.
- A use is kept until the used note's `day` + 181, then deleted. A hold is kept as long, then deleted:
  by then the note has expired and no request can carry it. The store is bounded by the notes used in
  181 days.

### Errors (v3.4)

| Status | `code` | Meaning |
|---|---|---|
| 401 | `bad_note` | The note is well formed, but its `kid` is not a key the Relay accepts or its signature does not verify. |
| 409 | `note_expired` | The note is past its `day` + 180. |
| 409 | `note_spent` | The note was already used, or is held, for another request. |
| 409 | `note_full` | The note already holds 5 open Games (on `POST /v3/match`). |
| 409 | `note_overdue` | The note holds a token whose result was written more than 30 days ago (see "Overdue"). |

A `note` that is not well formed, or `"new"` anywhere but `POST /v3/match`, gets `400 bad_request`.
A settle reuses `409 game_not_over`.

The order of checks (v3) holds, with the note read at step 10 (its form, `400 bad_request`) and these
after it, in this order:

1. `401 bad_note`.
2. A stored use or hold of this note: the stored answer, or the held request finished, for the same
   request; `409 note_spent` for another.
3. `409 note_expired`.
4. On a settle: `409 game_not_over`. On a Ticket: `409 note_full`.
5. On a Ticket or a renewal: `409 note_overdue`.
6. The request's own checks (on a Ticket, the Matchmaker's: an existing Ticket's state,
   `429 matchmaker_full`).

### What the Relay stores (v3.4)

| Where | What | Kept |
|---|---|---|
| The store of notes (a Durable Object) | Each use or hold: a keyed hash of the used note's id (of the seat hash for a first note), a keyed hash of the request, and sealed: for a hold the request's body, its day and the Ticket's token, for a use the answer. | Until the used note's `day` + 181. |
| The store of notes | Each result: a keyed hash of its token, the result, sealed (emptied once settled), and the day it was written. | 211 days after it was written. |
| The Ticket | The numbers its note showed and its token, sealed, and a keyed hash of the token under a label of its own (not the Matchmaker's). | As the Ticket (7 days waiting, 7 days after pairing). |
| The Matchmaker | A keyed hash of each token it opened a Ticket with, and of each token it refused. | Until the hold's day + 181. |
| The Game | Both Seats' numbers and tokens, sealed. | With the Game (30 days after its latest entry or its close by time). |
| The Game, in the clear, when a Seat had a note | Which Seats had a note. Each Seat's conduct facts: the `seq` of the latest Opponent `move` entry sent to it (by a read or on the live socket), and the Game's latest `seq` when the referee last refused an entry of that Seat. Whether the referee left an entry unjudged. Once the Game closes: whether it was rated, and each Seat's score and conduct point. | With the Game. |

A **keyed hash** is HMAC-SHA256 under the token key. **Sealed** means encrypted with AES-256-GCM under
a key derived from a Worker secret, with a fresh random nonce. No note, no id, no token and no stable
value of a player is stored in the clear. The Game's facts in the clear are positions in its own log
and how it was rated; the score also follows from the Result the Public Log shows. None names a
player or a note. The tables of the store of notes keep no order of insertion
(SQLite `WITHOUT ROWID`, keyed by the keyed hash).

### What the Relay can and cannot learn (v3.4)

- From its contents, without its Worker secrets, storage links no two Games of one player. A seat
  hash is new for every Ticket. Ids are random. A use and a result are stored under keyed hashes, and
  their contents sealed, so a reader can't compute which row belongs to which note or Game. Two Games
  of one player show equal numbers, and those are sealed too.
- Timing is not covered. Someone who watched storage change, or kept its copies (Cloudflare keeps 30
  days of point-in-time recovery for a Durable Object), could see a result removed by a settle at the
  moment a Ticket of the same player opens, and link those by time, as the record of requests already
  allows ("What the record still shows (v3)").
- From a request that carries a note, the Relay sees for a moment the player's exact rating,
  deviation, volatility, `games`, `conduct`, the day of the note and the tokens of their open Games,
  each of which it can tie to a Game. A Relay that logged these requests, or Cloudflare reading them
  in transit, could link a player's rated Games and follow one note to the next. That is the trust the
  Relay already asks for every request (see "What the record still shows (v3)"); v3.4 adds what a
  rating needs and no record.
- With its Worker secrets, a Relay that kept its storage could link a player's notes through the
  stored answers. The secrets are in no Durable Object's storage.
- The Opponent sees the numbers in `rating`: rating, deviation, games, conduct and open Games. Never
  the note, its id, its day or its tokens.
- A note is a bearer value. Whoever holds it can use it once, which ends the player's use of it. The
  phone keeps it out of every backup, as it does seat secrets.

### Starting over, and playing oneself

A player who throws a note away, or loses it, starts again at 1500.00 with deviation 350.00:
provisional, so their first Games move it quickly. Nothing in v3.4 identifies a player to stop it,
and nothing will. A phone restored from a backup that held a note holds a used note, gets
`409 note_spent`, and starts over the same way.

One person with two notes can pair them and lose on purpose with one: a note that beats a fresh
note (1500.00, deviation 350.00) again and again reaches about 1886 after 5 Games and 2100 after 20.
Each fresh opponent shows as provisional to everyone. Rating only Find an opponent Games makes this
depend on meeting one's own Ticket. v3.4 does not prevent it, and caps no gain: this is a known
weakness, to revisit if it shows up in play.

From v3.5 Black can also cancel a rated Game before White's first Move, at no cost and with no History
row, after both have seen each other's `rating`. Black must first wait up to 24 hours
("Cancelling a Game"), which makes turning down opponents by rating slow, not impossible. Before
v3.5 the only way out was to resign, which counted as a loss only on the player's own History, since a
Game with no Move is unrated. v3.5 limits cancels no further. This is a known weakness too.

### Analytics (v3.4)

As v3's, with the route names `note_settle`, `note_renew` and `note_keys`, and these events, written as
v2's events are (`blobs = [event]`, `doubles = [1]`, `indexes = [event]`): `note_new`, `note_used:<use>`
(`match`, `settle`, `renew`), `note_retry`, `note_held`, `note_refused:<code>`, `note_settled:<outcome>`. None names a
note, a Game, a Seat or a rating.

### What an old client or Relay sees

- A 3.2, 3.1 or 3.0 client sends no note and plays unrated, and ignores `note`, `token` and `rating`
  in answers. A Game between it and a 3.4 phone has no `rating`; the 3.4 phone settles it as
  `unrated` to free its slot.
- A 3.4 phone talking to a Relay older than 3.4 gets an answer with no `note`: it keeps its note,
  unused, and its Game is unrated. It may read `/health` for `protocol` `"3.4"` or later first,
  comparing the major and the minor as numbers.

### What the phone does with this (v3.4)

- Keep one note, out of every backup. Send every request that carries it through one queue, one at a
  time: write the request before sending it, and replace the note with every `note` an answer
  carries, once it passes the check below. On a lost answer, send the same request again before any other.
- Check a note in an answer before it replaces the one the phone holds: it is well formed, signed by
  a key `GET /v3/note/keys` lists (read the list again once for a `kid` it does not know), and holds
  exactly the tokens the request leaves (the earlier ones and the new `token` after a Ticket, the
  earlier ones less the settled ones after a settle, the same ones after a renewal). If it fails, keep
  the old note and the request, and send the request again later: the Relay answers with the stored
  answer, so a note that fails again means the Relay is wrong, not the phone. When it fails again,
  tell the player
  the rating can't be updated for now, and offer to play unrated or to start over with `"new"`. Never
  keep a note that fails the check.
- Open a Find an opponent Ticket with its note, or `"new"` if it has none, and keep each `token` with
  its Ticket and then its Game. If the answer to the `POST` is lost, send the same `POST` again: the
  `GET` carries no note.
- Show its own rating from its note, with "?" while it is provisional, and while a Game it played has
  closed but is not yet settled, show that the rating does not count it yet.
- Show each side's numbers from `rating` on a rated Game, and nothing on an unrated one.
- Settle as soon as a Game or Ticket of one of its tokens has ended, and never later than 30 days
  after: one settle takes in every result written so far.
- Renew the note when it is more than 90 days old.
- Treat `409 note_spent`, `409 note_expired` and `401 bad_note`, when no request of its own with that
  note is waiting for an answer, as a lost note: start over with `"new"` on the next Ticket, and tell
  the player their rating starts again.
- Never send a note on a Contact Invite, an Invite Code, a rematch or a fax-number Game.

## v3.5

v3.5 adds one request. Either player can cancel a Game before White's first Move [PV81]. The Game
becomes a **cancelled Game**. It has no Result, so neither side wins, loses or draws. It frees the
slot on both phones, never enters the Public Log, and is never rated.

A player hit the cap of five Games with a Game in which White never moved. The only way to free that
slot was to resign and take a loss.

No request or answer of 3.4 or older changes shape. There is one new request,
`POST /v3/games/cancel`, one new refusal, `409 move_played`, and one new field, `cancelled`, inside a
`404 game_not_found`. There is no new kind, pin or `v` of an append. `/health` says `protocol`
`"3.5"`. A Relay that serves v3.5 serves every request of v3.4 too. v3.3 stays reserved. What is new
to an old client is a `404 game_not_found` for a started Game that has not closed ("What an old phone
sees").

### Cancelling a Game

| Method and path | Auth | Body (besides `v`) | Answers with |
|---|---|---|---|
| `POST /v3/games/cancel` | seat (bearer) | `gameId` | `cancelled` and `gameId` |

```
POST /v3/games/cancel
Authorization: Bearer qIuq…

{ "v": "3.5", "gameId": "5f0c…" }

200 { "cancelled": true, "gameId": "5f0c…" }
```

Either Seat may send it, White or Black. The Relay cancels the Game when the Game has started, its
log is open, and the log holds no `move` entry. White's first stored Move ends that window. Other
entries do not end it, so a Game whose log holds only a `contactOffer` can still be cancelled. The
request carries no `seq`, because the Relay checks the state of the log itself.

A waiting invite keeps its own cancel, `POST /v3/invites/cancel`. A Game pinned `"1.0"` can't be
cancelled, and a phone never sends a cancel for one.

A **rated Game** here is a Game whose reads carry `rating`, because both Tickets had a note (v3.4).
Its cancel has two more rules, an owner ruling [PV81]:

- White can't cancel it. White is to move, and can end the Game by moving or by resigning.
- Black can cancel it only once White has gone `min(24 h, half the first-move time)` without moving,
  counted from `startedAt`, when White's first-move clock starts. The first-move time is White's time
  for its first Move before any Outage Grace, `days` × 86,400,000 for a correspondence Time Control.
  So the cancel opens at `opensAt` = `startedAt` + min(86,400,000, `days` × 43,200,000), 12 hours
  after the start at 1 day per Move, and 24 hours after it at 3 or 7 days.
  A cancel at or past `opensAt` passes this rule. A shorter Time Control gets a shorter wait by the
  same rule.

So a player who sees the Opponent's `rating` can't turn the Game down at once, and White can't
cancel to dodge a Game it would rather not play. A Game without `rating` keeps the rule above it, so either
player may cancel it at any time before the first Move.

The request takes the steps of "Order of checks (v3)". It is not rate-limited, since it needs a seat
secret. A body `v` of major 3 is accepted, as in every v3 body. In the Game's Durable Object the checks
run in this order, and the first that fails answers:

1. `404 game_not_found` when there is no such Game. A cancelled Game adds `cancelled: true` (see "What the Relay
   keeps (v3.5)").
2. `401 bad_seat_secret` when the bearer is neither Seat's.
3. `409 game_not_started` when nobody has redeemed the invite yet.
4. `409 version_mismatch` with `gameV` when the Game is pinned `"1.0"`.
5. `409 game_closed` when the log closed by `resign`, `drawAccept` or a `move` with `end: true`.
6. `409 time_up` with `deadline` and `side` when the log closed by time, or the side to move is at or
   past its Deadline. An open log then closes by time, as for every append (see "Losing on time").
7. `409 move_played` when the log holds a `move` entry.
8. `403 cancel_not_allowed` when the Game is rated and White sent the cancel.
9. `409 cancel_too_early` with `opensAt` when the Game is rated, Black sent the cancel, and the Relay's
   time is before `opensAt`.

The two rated checks come last because they are about who may cancel and when. A Game whose log is
closed, or holds a Move, can't be cancelled by anyone at any time, so `game_closed`, `time_up` and
`move_played` say more and come first. A retry of a refused cancel after a Move then gets
`move_played`, the answer that stays true.

Otherwise the Relay cancels the Game and answers `200`. A cancel that arrives at or past White's
Deadline gets `409 time_up`, also when the phone saved it before the Deadline and sent it late.

### What a cancel does

In the one request that cancels the Game, its Durable Object first writes, in one transaction, the
tombstone (the fact that the Game was cancelled, and when) and its one alarm, set to the tombstone's
deletion. It writes both before it calls any other object, so no Move can be stored between the checks
and the tombstone. Then it:

- closes both live sockets with code `4004`, as when a Game is deleted;
- deletes the Game's entries, both Seats' secret hashes, and every `contact` and `contactKey` it holds;
- writes the result `unrated` for each token the Game holds (v3.4, "Results"), and retries from its
  alarm until each is written;
- adds no entry and sends nothing to the Public Log.

From then on, every request that names the Game by its id, on every request major, gets
`404 game_not_found` with `cancelled` inside `error`. That includes a `/v1/` or `/v2/` request,
because the tombstone holds no pin to mismatch:

```json
{ "error": { "code": "game_not_found", "message": "…", "cancelled": true } }
```

A refusal of the rated rules:

```json
{ "error": { "code": "cancel_too_early", "message": "…", "opensAt": 1797076800000 } }
```

In a `POST /v3/sync` batch it is that Game's `ok: false` result. The answer is the same for every
caller, so the canceller's own retry gets it too. A client that does not know the field reads an
ordinary `game_not_found`.

A redeem or join that reaches a cancelled Game (a retry after a lost answer, by its Invite Code, join
token or Contact Invite id) gets `404 invite_not_found` with `cancelled: true`, the code v1 already
gives a join of a Game that no longer exists.

The tombstone's alarm only retries the token results and deletes the tombstone. A cancelled Game is not
an open Game, so it writes no `seat_major` data point ("Retiring a major"). It never closes by time,
writes no `game_ended:<reason>` data point, and sends nothing to the Public Log.

### The race with the first Move

The Game's Durable Object takes one request at a time, so a cancel and White's first Move never both
succeed. The request it takes first wins.

- If the Move comes first, the Relay stores it, and the cancel gets `409 move_played`. The Game goes on.
- If the cancel comes first, the Game is cancelled, and the Move gets `404 game_not_found` with
  `cancelled: true`. The Relay never stores the Move.

The same rule holds for any request against a cancel. When both Seats cancel at once, the second gets
`404 game_not_found` with `cancelled: true`. When a `resign` and a cancel race before the first Move,
the second gets `409 game_closed` or the `404`.

### A cancelled Game

- It has no Result. Neither phone shows a win, a loss or a draw.
- It is never in the Public Log, because it has no Move [PV6].
- It is never rated. v3.4 already closes a rated Game with no Move unrated ("Which Games are rated").
  Each Seat's token gets `unrated`, and the phone settles it to free the note's slot.
- It takes no slot on either phone once the phone learns of the cancel.
- It is not in a phone's History. The Game never happened.
- It has no rematch and no Log code.
- A Contact made from it stands. A phone deletes its key pair and any saved key once it learns of the
  cancel, as v3.2's "Expiry" says for a Game that is gone. When only one phone had read the other's
  key, the Contact is one-sided, as v3.2 allows.

Every Game that holds a token now closes, by its last entry or by time, or is cancelled, so every
result is still written ("Results").

### What the Relay keeps (v3.5)

| What | Kept |
|---|---|
| The fact that the Game was cancelled, and when | 30 days after the cancel, then deleted. A request before the cancel's `serverTime` + 30 × 86,400,000 ms gets `cancelled: true`. A request after that gets `404 game_not_found` without `cancelled`. |
| Each token the Game holds, sealed | Until its `unrated` result is written to the store of notes, then deleted. |

The Game's Durable Object keeps nothing else. Elsewhere the Game id stays where it already was. A
paired Ticket names it in its `matched` answer for 7 days ("Retention (v2)"), an old Game's
`rematchOffer` may hold it, and the store of notes keeps each `unrated` result for 211 days.

30 days is the retention of a started Game, so a phone that reads within that time learns that the
Game was cancelled, not deleted. A phone needs the flag most when it still holds the Game as an
invite. A Game started through a Contact Invite and cancelled before the phone that opened the invite
read the start would otherwise look like an expired invite, and that phone would not move its Contact
counter `n` while the other phone did (v3.2). After 30 days a phone can't tell a cancel from a
deletion.

Anyone who holds the Game id can learn that the Game was cancelled, for those 30 days. The two Seats,
the Matchmaker's answers to their Tickets, and the Relay hold it. A Log Entry carries only its SHA-256,
and no cancelled Game has one.

### What an old phone sees

A phone that speaks 3.4 or older never sends a cancel. When its Opponent cancels, it reads
`404 game_not_found` and ignores `cancelled`. Chess 0.7.0 to 0.7.7 handle that 404 alike (0.7.0
through `/v2/`, 0.7.7 through `/v3/`, which pins protocol tag `v3.2.0-rc.2`). What the player sees
depends on what the phone held:

- **A started Game.** The phone stops the Game as deleted. The Game's row shows "Game deleted". Its
  Menu shows "This game was deleted. Forget it to free its place.", then Moves, Rename and Forget
  game. The slot is already free before the player chooses Forget game, since a deleted Game takes no
  slot. The Menu's words say otherwise, which a later Chess can fix.
- **An invite the phone still holds as waiting.** The creator of an Invite Code, Contact Invite or
  rematch whose phone has not read the start drops the row with no message, as for an invite that
  expired. The slot is free.
- **A Ticket the phone has not read as matched.** `GET /v3/match` still answers `matched`, so the
  phone makes the Game, then its read gets the 404, and the player sees a "Game deleted" row for a
  Game they never saw.
- **A Game already stopped for another reason** (Out of sync, Seat lost). The phone does not read it
  again. It keeps its slot until the player chooses Forget game, as before.

A first Move that waited to send is never sent. The Game never enters History, and the phone posts
no notification for it.

The phone learns of the cancel at its next read of the Game. When the Game's board is open, the
socket closes with `4004` and the phone reads at once. Otherwise it reads when the Tool opens, when
its player sends the first Move, or in the background job. That job runs only while the phone waits
for an Opponent's Move, holds an open Ticket, or has a Deadline Reminder due. So Black's phone learns
within hours, and White's phone, to move at ply 0, may learn only when its player opens Chess.

A cancel written as an entry kind that closes the log would do worse on these phones. A phone stops a
Game whose log holds a kind it does not know as "Update Chess", and that Game keeps its slot until the
player chooses Forget game. The update would then show the Game properly, but the slot stays taken
until the player acts. Answering 404 frees the slot at once, at the cost of the word "deleted".

### Analytics (v3.5)

As v3.4's, with the route name `game_cancel` and the event `game_cancelled`, written as v2's events
are (`blobs = [event]`, `doubles = [1]`, `indexes = [event]`). A cancelled Game writes no
`game_ended:<reason>`. Neither names the Game or its Seats.

### What the phone does with this (v3.5)

- Show "Cancel game" in a Game's Menu to both players while the Game is started, pinned `"2.0"` or
  `"3.0"`, its log is open and holds no Move, the Deadline it shows has not passed, and no Move of the
  player's waits to send. In a rated Game, show it never to White, and to Black only from `opensAt`,
  computed from `startedAt` and the Time Control. Before `opensAt`, Black's Menu may show a grey line
  that says when it opens. Show it only when `/health` says `protocol` `"3.5"` or later, comparing the
  major and the minor as numbers. A Relay older than 3.5 answers the request `404 not_found`, and the
  phone then keeps the Game.
- Save the cancel before sending it, and send it again until the Relay answers (W9). Keep the slot
  taken until then, and take no Move while the cancel waits.
- With a cancel of its own saved, read any `cancelled: true`, on any request or read of the Game, as
  that cancel's answer.
- On `200`, or on `404 game_not_found` with or without `cancelled`, the Game is cancelled. Drop it,
  free the slot, and keep it out of History.
- On `409 move_played`, roll the cancel back without a resend, as for a refused entry [PV67]. Then read
  the Game, which brings White's Move, and tell the player that the Game goes on.
- On `409 game_closed` or `409 time_up`, read the Game, which shows how it ended.
- On `403 cancel_not_allowed` or `409 cancel_too_early`, drop the cancel and keep the Game. Show the
  time from `opensAt`, which is the Relay's.
- On `404 game_not_found` with `cancelled: true` for any other request or read of a started Game, and
  no cancel of its own saved, the Opponent cancelled it. Drop any pending entry without a resend,
  free the slot, keep the Game out of History, and tell the player once that the Game was cancelled.
  A phone that speaks 3.5 never says "Game deleted" for a Game whose 404 carries `cancelled`.
- On `cancelled: true` for a Game it still holds as an invite, treat the Game as started and then
  cancelled. For a Contact Invite, move `n` in the same save, as v3.2 says for a Game started through
  `id(n)`.
- Delete the Game's Contact key pair and any saved key with the Game.
- Treat a `404 game_not_found` for a Game that holds a token as the Game's end, and settle the token as
  v3.4 says. A phone that speaks 3.4 needs this rule too once its Relay serves 3.5.

## v3.6

v3.6 sends a Game lost on time that the Relay judges to the Public Log at its close [PV86]. Until
v3.6 every Game closed by time waited for a `timeResult`, or 3 days without one, before its entry was
sent ("Log Day and sealing"), so its entry often landed on a later Log Day than the day it ended.
Since v3.1 the entry of a judged Game already took its `result` from the time rule ("A Game closed by
time with no timeResult (v3.1)"), so for such a Game the wait only delayed the entry.

No request or answer changes shape. There is no new request, field, kind, pin, `v` or error code.
`/health` says `protocol` `"3.6"`. A Relay that serves v3.6 serves every request of v3.5 too.

### The close by time of a judged Game

When a Game the Relay judges ("Which Games are judged") closes by time, the Relay takes the time rule's
Result from the rules state at the Game's latest entry: the side that did not run out wins, or
`"1/2-1/2"` if that side has only its king [PV68]. It sends the Game's Public Log entry with that
`result` at once, by the same path as a Game closed any other way, so the entry's Log Day is the UTC
date of the close unless that day is already sealed [PV17].

Everything else about the close by time is v2's and v3.1's [PV36]:

- `ended` is `{ "reason": "time", "side": … }`, with no `result` until a `timeResult` is stored.
- Either phone appends its `timeResult` as before. The referee judges it: a `result` that is not the
  time rule's gets `422 wrong_result`, so a stored `timeResult` always matches the entry already
  sent. Once stored, its `result` is copied into `ended.result`, and another `timeResult` gets
  `409 game_closed`.
- The entry, once sent, never changes, and a `timeResult` stored after it sends nothing again.

A Game the Relay does not judge (more than 150 Moves to rebuild, stored entries the rules refuse, or
a rules module that fails at the close) keeps v2's wait: its entry is sent when a `timeResult` is
stored, or 3 days after the close [PV37].

### What the phone does with this (v3.6)

Nothing changes. A phone reports a close by time and compares the stored `result` with its own as
v2 says ("What the phone does with this (v2)"). The Public Log's entry for its Game may now be there
before its `timeResult` is; as v2 already says, the phone does not compare it.

