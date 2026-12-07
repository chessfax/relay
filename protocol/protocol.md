# Relay protocol, v1.0 and v2.0

The contract between the Chess Tool and the Relay (ADR 0002). The Relay keeps each Correspondence
Game's Game Events in order, stamps them with its own time, and passes them between the two Seats.
It has no chess logic: it never checks a Move, never reads a Position and never derives a Result.
Each phone checks every Game Event with its own rules core and derives the Result itself; in v2 the
Relay keeps the Result a phone sends (on a final Move or a `timeResult`) without judging it.

The Relay serves two majors. v1.0 is the protocol of Chess 0.6.x and earlier, and every Game created
with it keeps speaking it. v2.0 is the protocol of new Games from the Play online release: a typed
Time Control, losing on time without a claim (ADR 0006), Find an opponent, Contacts, and the Public
Log (ADR 0005). The "Conventions", "Versions", "Errors" and "Endpoints" sections apply to both. The
"v1.0" section is unchanged from the v1.0 spec. The "v2.0" section says what v2.0 changes and adds.

The implementation is `relay/` (a Cloudflare Worker with one SQLite-backed Durable Object per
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
- A request to a major the Relay doesn't serve, or whose body `v` disagrees with the path's major,
  gets `400 unsupported_version`. A request whose major is served but isn't the Game's pinned major
  gets `409 version_mismatch` with the Game's `v`. Either way the phone shows "Update Chess to
  continue this game".
- The pin is stored with every Game now, and appends check it now. On `GET events`, `/sync`,
  `/join` and `/live` the `version_mismatch` check is enforced from the second major: while the
  Relay serves one major, a request to a served major can't disagree with a Game's pin [R6].
- The phone handles `400 unsupported_version` and `409 version_mismatch` on every endpoint, not
  only on appends [R6].
- The Relay keeps serving every major pinned by a live Game, and `/health` lists them.
- The Relay serves majors 1 and 2. A v1 Game answers only under `/v1/` and a v2 Game only under
  `/v2/`. Since there are now two majors, the `version_mismatch` check runs on `GET events`, `/sync`,
  `/join` and `/live` too [R6]. A 0.6.x phone never holds a v2 Game, so it never sees one.

## Errors

Every error has one shape:

```json
{ "error": { "code": "seq_conflict", "message": "Entry 7 already exists; fetch events since 6" } }
```

`message` is for logs and debugging; phones branch on `code` only. Some errors add fields next to
`code` (listed with the error).

| Status | `code` | Meaning |
|---|---|---|
| 400 | `bad_request` | The body, query or path is malformed. |
| 400 | `unsupported_version` | The Relay doesn't serve this major, or `v` disagrees with the path. Adds `majors`. |
| 400 | `unsupported_time_control` | v2: a `timeControl` whose `kind` the Relay doesn't play (`live`, or any unknown kind). |
| 401 | `bad_seat_secret` | No bearer seat secret, or it belongs to neither Seat of this Game. On `GET` and `DELETE /v2/match`, a missing or malformed bearer. |
| 403 | `not_your_turn` | The ply parity says the other side moves (or claims, or offers a draw, or answers a rematch). |
| 404 | `not_found` | No such endpoint, or (v2) no such sealed log day. |
| 404 | `game_not_found` | No such Game: never created, cancelled, expired or deleted. |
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
| 409 | `game_not_over` | A `rematchOffer` on an open log, or (v2) a `timeResult` on a log open before its Deadline. |
| 409 | `log_full` | The Game already holds 2,000 entries (only `move`, `drawOffer` and `drawDecline`). |
| 409 | `time_up` | v2: the side to move's Deadline has passed, so the Game is lost on time. Adds `deadline` and `side` (the side that ran out). |
| 409 | `ticket_matched` | v2: cancel came too late, the Ticket is already matched. Adds, inside `error`, the matched answer's `status`, `gameId`, `side`, `timeControl`, `startedAt` and `serverTime`. |
| 409 | `contact_already_offered` | v2: this Seat has already sent its `contactOffer` in this Game. |
| 413 | `body_too_large` | The request body is over 4,096 bytes. |
| 426 | `upgrade_required` | The request came over plain HTTP (use HTTPS), or the live endpoint needs a WebSocket upgrade. Sends `Upgrade`. |
| 429 | `rate_limited` | Too many invite redemptions, Games created or Tickets from this address. Sends `Retry-After`. |
| 429 | `matchmaker_full` | v2: the Matchmaker already holds 1,000 open Tickets. Sends `Retry-After: 60`. |

A v2 request never gets `claim_too_early`: v2 has no `claim` kind.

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
| `PUT /v2/contact-invites/{id}` | none, rate-limited | Open a Contact Invite at a derived id. |
| `GET /v2/contact-invites/{id}` | none | Read an open Contact Invite. |
| `POST /v2/contact-invites/{id}/redeem` | none | Take the other Seat of a Contact Invite. |
| `DELETE /v2/contact-invites/{id}` | creator's seat | Cancel an unredeemed Contact Invite. |
| `GET /v2/log` | none | The Public Log's sealed days. |
| `GET /v2/log/{YYYY-MM-DD}` | none | One sealed day's record and entries. |
| `GET /` | none | The public page (static assets). |

### `GET /health`

```json
{ "status": "ok", "protocol": "2.0", "majors": [1, 2], "commit": "9f2c1e0…" }
```

`majors` lists every major the Relay serves [E9, C7]. `protocol` is the highest version it serves.
`commit` is the deployed git commit, from the `RELAY_COMMIT` variable, or `"unknown"` when it is
unset. A 0.6.x phone ignores the keys it doesn't know.

### `GET /`: the public page

The Relay serves a static page from Workers static assets (`relay/public/`). Its files are served
without running the Worker (`assets.run_worker_first: ["/health", "/v*"]`), so a file needs no
Worker request, and over plain HTTP it is served rather than refused: it carries no secret, and the
page's own requests to `/health` and `/v2/log` still need HTTPS. Every file has the page's
`Content-Security-Policy`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`
(`relay/public/_headers`). `/health` and every `/v<n>/` path always run the Worker first, so no file
can shadow the API. Because the files come first, a request with another method to a page file,
such as a POST to `/` or `/page.js`, gets the platform's `405` with an empty body, not a JSON error.
The page reads `/health` (for `commit`) and
`/v2/log`. It loads nothing from any other host: no fonts, scripts or images from a third party, so
a visitor's address reaches only the Relay [PV14].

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
- Cloudflare's rate-limiting binding is per location and eventually consistent, so every limit is
  approximate.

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
- Find an opponent: `/v2/match` and the Matchmaker (see "Find an opponent").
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
| `contactForgotten` | Relay | Only on a `contactOffer` whose `contact` the Relay has forgotten: `true`. |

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
`4001` and `4004`. An `entry` push carries the v2 entry, with `result`, `contact` or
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
  random. `startedAt` is now, so White's time starts at once. The Game has no invite. It is pinned
  to the `v` of the older Ticket [PV23].
- A Ticket expires 7 days after it was opened (`ticketExpiresAt`) [PV13]. A matched Ticket is kept 7
  days from the pairing, so the waiting phone can read it, then forgotten. After either, the same
  secret may open a new Ticket.
- One Ticket per seat-secret hash. The Relay can't tell that two Tickets come from one phone. A phone
  holds at most one Ticket, and a waiting Ticket counts toward its 5 Games [E7].

### Contacts

A **Contact** lets two players who have played once play again, with no identity beyond a secret
the two phones share. The Relay passes the two halves through a Game and then forgets them. The
phone's Contact screens are parked [PV10]; the protocol below ships with v2.0.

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
"Log Day and sealing"). A v2 Game that ends before White's first Move (resigned, or White ran out of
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

`result` [PV8, amended by PV36]: `resignation` → the side that didn't resign wins; `time` → the
stored `timeResult`'s `result`, or, if none was stored when the entry is sent, the side that didn't
run out wins; `agreement` → `"1/2-1/2"`; `final-move` → the closing Move's `result`.

An entry never holds a time of day, a Seat or seat secret, which phone played which side, how the
players met (code, Contact or Find an opponent), the rematch link, a `contact`, or draw offers.

**Entry Hash**: `h = sha256hex(canonical entry JSON)`. The Relay stores the entry's fields beside
`h`.

#### Log Day and sealing

- The Game Durable Object sends its entry to the `PublicLog` when its log closes. It retries, from its
  alarm, until the `PublicLog` acknowledges. The `PublicLog` stores one entry per `game`; a repeat is
  acknowledged and ignored [PV24].
- A Game closed by time sends its entry when a `timeResult` is stored, or `TIME_RESULT_WAIT_MS`
  (3 × 86,400,000 ms, counted from the close by time) after the close if none has been stored by
  then, whichever comes first [PV37]. `ending` stays `"time"` and `endDay` is still the day number of
  the close by time. A `timeResult` that arrives after the entry was sent is still accepted, once,
  and sets `ended.result`, but the entry already sent never changes: the log is permanent. The Game
  is never deleted before its entry is acknowledged [PV24].
- An entry's **Log Day** is the UTC date of the Game's end time [PV7] (for a Game closed by time,
  the date of the close, not of the send). If that day is already sealed, or is before `first`,
  when the entry arrives, it goes in the earliest unsealed day [PV17]. A Game closed by time can wait
  up to 3 days for its `timeResult`, so its entry often lands in a later Log Day than its end date;
  the entry itself carries only day numbers.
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
implementation. The Relay, the page and `scripts/verify-log.mjs` share one implementation,
`relay/public/merkle.js`.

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

A verifier (`scripts/verify-log.mjs`) needs only `GET /v2/log` and `GET /v2/log/{day}`:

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
code carries them; `relay/test/v2/merkle.test.ts` lists the ones the Relay passes).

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
  phone ships; English only. The phone ships it as `tool/src/main/assets/logcode/eff_short_wordlist_1.txt`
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
  `log_index`, `log_day`, `log_entry`, and `unknown` for a path that matches no route.
- One data point per event, `blobs = [event]`, `doubles = [1]`, `indexes = [event]`:
  `game_created`, `invite_redeemed`, `match_waiting`, `match_paired`, `game_ended:<reason>` (the
  `ended.reason`), `log_day_sealed`.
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
