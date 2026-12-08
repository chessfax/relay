# Moving to protocol v3.0

Protocol v3.0 takes every id out of request paths and query strings (`protocol.md`, "v3.0"). This
note lists what the Relay and each client must change, and in what order. It is a plan of work, not
part of the protocol.

## Order

1. Tag this repository `v3.0.0-rc.1` when the document merges, and `v3.0.0-rc.2` once v3.0 carries
   v2.1's cross-match ("Cross-match (2.1) in v3", below). The Relay and the sample client build
   against `v3.0.0-rc.2`.
2. The Relay serves v3 alongside v1 and v2, deployed to staging only. Major 2 keeps working on
   production, unchanged.
3. The sample client runs every request and case of `vectors/requests-v3.json` against staging.
   Any change to the protocol that this run forces goes into this repository first. The run
   includes the raw request `GET https://staging.chessfax.com/v3/log?` (a bare `?`), sent with a
   client that keeps the `?` on the wire (for example `curl`), which must get `400 bad_request`.
4. Tag `v3.0.0` once the Relay on staging and the sample client have both passed the vectors.
5. The Relay that serves v3 is deployed to production when the operator decides. `/health` then
   answers `"protocol": "3.0"`.
6. Switch `scripts/verify-log.mjs` (and so the log-witness workflow, which runs `main`'s copy
   against production every day at 01:00 UTC) to the v3 log reads only after step 5. Until then it
   keeps reading `/v2/log`, which production serves throughout. Merging the switch before the
   production deploy would make the witness fail against a Relay that has no `/v3/` yet.
7. Each client moves to v3 and is released. No client is released before the Relay that serves v3
   is on production.
8. The operator retires major 2 when "Retiring a major" in `protocol.md` allows it.

`/health` must never report a protocol older than a route it serves. v3.0 carries the cross-match,
so the Relay that serves v3 answers `"3.0"`, and 3.0 is newer than every 2.x route it serves.

## The Relay (chessfax/relay)

- `src/protocol.ts`: `MAJORS` becomes `[1, 2, 3]` and `PROTOCOL` becomes `"3.0"`.
  - `checkVersion(v, pathMajor)` today refuses any body `v` whose major is not the path's. Under
    `/v3/` it takes the rule of "Versions in v3": a body other than an append needs major 3 (another
    served major is `bad_request`, an unserved one `unsupported_version`); an append's `v` names
    the Game's pin. Under `/v1/` and `/v2/` it is unchanged.
  - `parseAppend(body, pathMajor)` today chooses the kinds from the path's major. Under `/v3/` it
    chooses them from the major of the append's `v`, which is the Game's pin, so a v1 Game is
    appended to with v1's kinds. The Durable Object then checks that major against the Game's pin
    (`409 version_mismatch`).
  - `parseCreate` takes an optional `gameV` under `/v3/`: `"2.0"` or `"3.0"`, read with v2's
    fields. Without it the Game gets the default pin, `"2.0"` while `MAJORS` holds 2 and `"3.0"`
    after. `"1.0"` and any other value are `400 bad_request`: no v1 Game is created through `/v3/`.
  - `parseAppend` under `/v3/` reads `"3.0"` with v2's kinds.
  - New parsers read the ids that moved into the body: `gameId`, `inviteCode`, `contactInviteId`,
    `day` and `h`, giving the errors of "Request shapes (v3)".
- `src/index.ts`: a v3 route table with the fixed paths of "Request shapes (v3)", checked in the
  order of "Order of checks (v3)". A `/v3/` request with a query string is `400 bad_request`; the
  test is `request.url.includes("?")` on the raw URL, because `new URL(request.url).search` is empty
  for a bare `?`. On every request, every path and major, the Worker first deletes `X-Relay-Major`
  and `X-Relay-Seat-Hash` from the incoming headers. Each
  v3 handler reads the id from the body, then calls the same Durable Object method as its v2
  handler. Rate limits are still counted before the body is read. The v2 and v1 routes stay as they
  are.
- `src/game.ts`: the checks that compare the request's major with the Game's
  (`majorOf(meta.v) !== major` in `read`, `cancel`, `fetch` and `redeem`) become "the request's
  major serves the Game's pin": major 1 serves pin 1, major 2 serves pin 2, major 3 serves every
  pin. The Game records, per Seat, the last request major it heard from that Seat, writing the row
  only on a change, and while it is open with a Seat on major 1 or 2 it writes the daily
  `seat_major` data point ("Retiring a major"). The count's time (the next UTC midnight) joins the
  soonest-of choice in `arm`, which already serves retention, the time decision and a pending
  publish; it never calls `setAlarm` on its own, so it cannot replace the alarm a production v2 Game
  relies on. `alarm()` and every request re-arm, so a Game created before this Relay joins the
  count at its first wake, at most 30 days after the deploy. `fetch` reads the Seat's hash from
  `X-Relay-Seat-Hash` instead of `Authorization` only when `X-Relay-Major` is `3`, and its `101`
  answer carries `Sec-WebSocket-Protocol: chessfax.v3`. The daily point is `blobs = ["seat_major"]`,
  `doubles = [s1, s2, s3]` for every open Game while `MAJORS` holds 1 or 2, written at most once per
  UTC day through a stored `countedDay`.
- `src/address-key.ts`: `sealTicket(gameId, seatHash)` and `openTicket(ticket)` on the same
  `AddressKey` class, called only on its own instance, `ADDRESS_KEY.getByName("live-ticket")`, never
  on `"today"`, which scrambles addresses. That instance holds the ticket key and its list of used
  nonces in memory only. `openTicket` refuses a forged, expired or reused ticket and remembers each
  opened nonce until its ticket expires. No new Durable Object class and no migration.
- `/v3/live`: the Worker parses the two values, opens the ticket through `AddressKey`, deletes
  `Sec-WebSocket-Protocol`, `Authorization` and `Cookie` from the request it forwards, sets
  `X-Relay-Major: 3` and `X-Relay-Seat-Hash`, and forwards the upgrade to the Game. A ticket whose
  last character is not canonical is `400 bad_request`.
- `src/matchmaker.ts`: a pairing gets the default pin (`"2.0"` while major 2 is served), not the
  older Ticket's `v`, a pairing made by a switch included. A Ticket records the request major it
  was last opened, read or switched on, a switch refused with `409 no_ticket_waiting` included. The
  `matched` answer and `409 ticket_matched` carry `v` on every request major.
- The Public Log: `POST /v3/log/day`, `POST /v3/log/entry` and `POST /v3/find`, answered from the
  Workers Cache API ("The Public Log (v3)"): the key is the SHA-256 of the canonical JSON of the
  parsed fields under `https://log-cache.invalid/<kind>/`; only `200` answers for sealed days are
  stored, with `Cache-Control: max-age=300` on the stored copy and none on the client's. `/v3/find`
  and `/v3/log/entry` are limited by two new rate-limiting bindings, `LOG_LIMITER` (30 per 60
  seconds) and `LOG_WIDE_LIMITER` (300 per 60 seconds per /48), keyed by the scrambled address.
  `/v3/find` needs ADR 0007 section 3's `code` and `open` columns in `PublicLog`, which no Relay has
  yet. There is no `/v2/find`. When major 2 is retired, `GET /v2/log` and
  `GET /v2/log/{YYYY-MM-DD}` stay routed.
- Analytics: `major` `"v3"`, the route names `live_ticket` and `find`, and the `seat_major` data
  point.
- `public/page.js`, `public/log.js` and `scripts/relay-smoke.mjs` read `GET /v3/log` and the v3 log
  reads. One-Game checks use `POST /v3/log/entry`. The page writes a search as `#q=`, still reads
  `?q=` and `?code=`, and replaces an old link's query with the fragment. `scripts/verify-log.mjs`
  moves to v3 at step 6 of the order, not before.
- Tests: a v3 suite that sends every request and case in `vectors/requests-v3.json`, including a v1
  and a v2 Game played on through `/v3/` and still read through their own majors, a v2 Game created
  through `/v3/` and joined through `/v2/`, a cross-major pairing, the live ticket (stale, forged,
  reused, key replaced, a non-canonical last character), the internal headers sent by a client on
  every major, the cache of a sealed day (and no stored `404`), the log rate limit, a bare `?`, the
  Seat-major record with its positive control and `countedDay`, and the two v2 log reads after
  major 2 is retired. The v1 and v2 suites
  stay and must still pass.
- `docs/privacy.md`: replace what it says about request paths with the text below.

### Text for `docs/privacy.md`

> **What Cloudflare's record of requests shows.** Cloudflare, which hosts ChessFax, keeps a record of
> requests, its default analytics record, for at least 31 days (its documentation says "at least 31
> days" for HTTP request analytics on every plan). The record is sampled: when there are many
> requests it keeps a share of them. For a request from a client that speaks protocol v3, that
> record holds no Game id, Invite Code, join token, Contact Invite id, Log Day, Entry Hash, Log code
> or seat secret. This keeps those ids out of the record, not away from Cloudflare: Cloudflare
> carries every request and can read it in transit. The record still holds:
>
> - your address and the time of the request, to the second;
> - the kind of request (for example "an append"), from its fixed path;
> - the status of the answer, and the size of the request and of the answer;
> - your user agent, which tells which kind of client you use;
> - for a sync, roughly how many Games it carried, from the size of the answer;
> - for the live connection, when it opened and how long it stayed open;
> - for a read of one whole day of the Public Log, which day, from the size of the answer;
> - for a check of one Game in the Public Log, roughly how long that Game was, from the size of the
>   answer, since the entry holds its Moves;
> - for a search of the Public Log, roughly how many Games it found and how long they were, from the
>   size of the answer;
> - for an old link to the public page with `?q=` or `?code=`, the code in that link;
> - while your Opponent's phone still uses protocol 1 or 2 (Chess 0.7.0 or earlier), your
>   Opponent's requests, which name the Game, and whose times alternate with yours.
>
> Two addresses that act on the same Game within seconds of each other can also be linked by their
> times alone.

## The Light Phone Tool (yarosz/light-chess)

- `protocol/` and `PROTOCOL_VERSION` move to tag `v3.0.0-rc.2` for development and `v3.0.0` for the
  release.
- `relay/Protocol.kt`: the path a request takes no longer comes from the Game's `Major`. Every
  request goes to `/v3/`, for a Game of any pin. A Game keeps its pin, and an append keeps the
  Game's `v`, so the checks in `GameLog` and in the read of a view do not change. New Games are
  created through `/v3/` without `gameV`. A rematch sends the old Game's pin in `gameV`, except the
  rematch of a v1 Game, which omits it and is pinned `"2.0"` (an Opponent on 0.6.x then sees "Update
  Chess"). `Major` learns pin `"3.0"`, read with v2's entries.
- `relay/RelayClient.kt`: the v3 paths, with ids in the body. `events` becomes a `/v3/sync` batch
  of one. `cancelInvite` and the Ticket cancel become `POST`.
- `correspondence/LiveConnection.kt`: before each upgrade, `POST /v3/live/ticket`; the upgrade goes
  to `/v3/live` with `chessfax.v3` and `ticket.<ticket>` in place of `Authorization`. The close
  rules of "What a client does when the socket closes or fails": no reconnect after `4001` until the
  player acts; after a refused open, one new ticket at once, then polling with a retry after 5
  seconds doubling to 60; `expiresAt` never compared with the phone's clock.
- `correspondence/Correspondence.kt` `takeSeat`: a v3 redeem seats a Game of any pin at once. There
  is no retry on `/v1/`.
- Contact Invites: `PUT`, `GET` and `DELETE` become the four `POST /v3/contact-invites/...` requests.
- Tests: a recording transport checks that every request the Tool sends is a method and path pair
  of `vectors/requests-v3.json`, with no query string. The relay tests run against a v1, a v2 and a
  new Game.
- The release notes say that Chess 0.7.0 will show "Update Chess" once major 2 is retired, and that
  a Game's Deadline keeps running until the phone updates.

## The web client (chessfax/relay, `public/play/`)

The web client is light-chess PR #81, not merged. Rebuild it in chessfax/relay's `public/play/` on v3
directly, never on v2:

- Every read is `POST /v3/sync` and every append `POST /v3/events`, with the bearer.
- `/live` works in a browser: `POST /v3/live/ticket`, then
  `new WebSocket(url, ["chessfax.v3", "ticket." + ticket])`, with the same close rules as the Tool.
  PR #81 left `/live` out because a browser can't send `Authorization` on an upgrade. Chromium, Firefox and WebKit open this socket
  under the page's real `Content-Security-Policy` ("The live socket (v3)").
- Its routes keep every id and code in the fragment (`/play/#invite=ABCD-EFGH`), and its Games'
  ids and seat secrets in the browser's storage ("The page's own URLs").
- Its test (`scripts/relay-play-test.mjs` in PR #81) checks its requests and its URLs against
  `vectors/requests-v3.json`.
- `protocol/vectors/games.json` from PR #81 belongs to the rules conformance suite in this repository,
  not to the web client.

## The Playdate client (yarosz/playdate-chess)

What the Playdate can send, from Inside Playdate for SDK 3.1.2 (checked 2026-12-06): Lua's
`playdate.network.http` has `get(path, [headers])`, and `post(path, [headers], data)` and
`query(path, [headers], data)`, with no method argument; C's `playdate->network->http->query` takes
a `method`. The SDK has no WebSocket API. v3 uses only `GET` and `POST`, so the Lua client needs
nothing more.

- `source/relay/client.lua` and `source/relay/transport.lua`: the v3 paths, with ids in the body.
  New Games are created without `gameV`. Appends carry the Game's `v`.
- v3 has no `DELETE`. `source/relay/transport_playdate.lua` sends `DELETE` as raw HTTP/1.1 over
  `playdate.network.tcp`, because Lua's `http` object has no method argument. That path, and its
  tests in `test/http_test.lua` and `test/transport_playdate_test.lua`, can be deleted once the
  client speaks only v3.
- It has no WebSocket, so it reads through `POST /v3/sync`, as it polls today. Polling is a complete
  substitute for the socket, presence aside.
- `test/fake_transport.lua` and `test/client_test.lua`: the expectations move to the v3 paths, and a
  test checks each path against `vectors/requests-v3.json`.

## The sample client (chessfax/sample-client, new)

A small command-line client that speaks only v3. It creates or redeems a Game, plays it to the end
through the Relay, and runs every request and case of `vectors/requests-v3.json`. It is the first
client of the new request shapes, so build it first, against staging: step 3 of the order is its
run.

Node's built-in `WebSocket` decides which Node it needs. Checked 2026-12-06 against a local server
that selects `chessfax.v3`: on Node 20.11.1 (with `--experimental-websocket`) a socket that offers
one value opens, and a socket that offers two values fails, whether the second is a plain name or
a ticket; one reviewer of this design reproduced the same failure on Node 20.11.1. On Node 22.14.0
and 25.5.0 both open. The sample client needs Node 22 or later, or another WebSocket library.

## Cross-match (2.1) in v3

Protocol 2.1 (tag `v2.1.0`, ADR 0008 in chessfax/relay) added the cross-match to Find an opponent:
`waitingTimeControls` on a waiting answer and `POST /v2/match/switch`. It replaced the Offer of
light-chess PR #74 (`offer`, `/match/accept`, planned as v3.1), which is not built.

- The protocol: v3.0 carries it from `v3.0.0-rc.2`, as `POST /v3/match/switch` and
  `waitingTimeControls` on the waiting answers of `POST` and `GET /v3/match` ("Request shapes
  (v3)"). There is no v3.1 for it.
- The Relay: the release that serves v3 serves `POST /v3/match/switch` too, with v3's order of
  checks (the body before the bearer) and the default pin for the Game a switch makes.
- Each client moves to the v3 switch with the rest of v3. A client on major 2 keeps
  `POST /v2/match/switch` until it moves.

## What does not change

- The Public Log's entries, day records, Fingerprints, the Witness and the Log codes.
  `vectors/log-entry.json` and `vectors/log-code.json` are unchanged.
- The digest and `vectors/digest.json`.
- Protocol v1 and v2 requests, answers and errors under their own paths, and the Games of Chess
  0.6.x and 0.7.0. Two additions reach v2 clients, which ignore them: `v` in the `matched` answer of
  `/v2/match`, and the default pin of a pairing.
