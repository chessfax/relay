# Cross-match in Find an opponent

Amends protocol/protocol.md "Find an opponent" with "Switching Time Control (v2.1)" (chessfax/protocol
v2.1.0). Extends ADR 0005's Find an opponent.

## Context

The Matchmaker pairs a new Ticket with the oldest Ticket waiting at the same Time Control, and
there are three: 1, 3 and 7 days per Move. While few people play, the pool is split three ways, and
two players who wait at different Time Controls never meet: each waits up to 7 days for nobody.
The owner asked for a cross-match (2026-12-07).

Released phones (Chess 0.7.x, protocol 2.0) cannot be changed. A waiting 0.7.x phone reads its
Ticket with `GET /v2/match`, ignores keys it does not know, and on a `matched` answer checks that the
Game's Time Control is the one its Ticket asked for; any other Time Control is refused as "needs an
update" and the Ticket is dropped.

## Decision

### 1. Only the arriving player is offered a switch

A waiting answer (`POST` and `GET /v2/match`) gains an optional `waitingTimeControls`: the other
Time Controls at which a Ticket opened before the caller's waits, in offer order (section 5), absent
when there are none. A new `POST /v2/match/switch` (bearer: the Ticket's seat secret, body `v` and
`timeControl`) pairs the caller's waiting Ticket with the oldest Ticket opened before it that waits
at the named Time Control. The Game has that Time Control, so the Ticket that was waiting first gets
exactly what it asked for. When no such Ticket waits, the answer is `409 no_ticket_waiting` and the
caller's Ticket keeps waiting, unchanged.

The Ticket that was waiting first is never told of a later Ticket and never asked anything. So:

- A released phone that waits is paired by a switch exactly as by a new Ticket at its own Time
  Control, and its check of the Time Control passes. Nothing on the phone changes.
- No player is moved to a Time Control they did not choose. The one who switches chose it on the
  spot; the one who waited chose it when they opened the Ticket.
- Of two Tickets at different Time Controls, only one can switch (the later), so the two can never
  switch toward each other and cross.

The Matchmaker is one Durable Object, so a switch is serialised with every other Ticket request:
of two switches toward one Ticket, or a switch and a cancel, or a switch and a new Ticket, exactly
one takes it. Both Tickets are marked matched before the first `await`, as pairing does today.

The Game is made and pinned exactly as pairing makes it (src/matchmaker.ts `createGame`): the older
Ticket's `v`, sides at random, started at the pairing, no invite.

### 2. Protocol 2.1, not v3

The change only adds: an optional key on an answer 2.0 clients already parse while ignoring unknown
keys, and a new path 2.0 clients never call. Every request and answer of 2.0 is unchanged, byte for
byte when there is nothing to list (the key is absent, never an empty list). That is a minor
version by the protocol's own rule ("Versions"), so `/health` says `"protocol": "2.1"` and `majors`
stays `[1, 2]`.

A new major would have made the field available only to clients that speak v3, which no released
phone does, and it would have tied a small matchmaking change to the larger v3 work (chessfax/relay
#13 to #16). v3 carries the same thing as `POST /v3/match/switch` and the same key on `/v3/match`'s
waiting answers.

### 3. The relay may deploy before any client

Because a 2.0 client never sees a difference, the relay can serve 2.1 before any client sends a
switch. Until a client ships it, the field is unread and the route unused; the only effect on a
released phone is that it may be matched sooner by a later player who switched to its Time Control,
with the Time Control it asked for.

### 4. What the field says (privacy)

`waitingTimeControls` names the Time Controls at which a Ticket opened before the caller's waits,
in offer order. It holds no Ticket, hash, time, count or address. Since a second Ticket at one Time
Control pairs at once, at most one Ticket waits at each, so the field never says how many.

What it reveals:

- Which Time Controls have an older Ticket waiting, and their offer order: when two are listed, the
  first is either the one whose Ticket has waited more than an hour longer, or the nearer of two
  similar waits. A phone cannot tell which reason put an entry first when the nearer is also the
  older.
- When an older Ticket ends. A caller who polls `GET /v2/match` sees an entry vanish when the Ticket
  there is paired, cancelled or expires, so it learns when that happened.
- When an older Ticket began waiting, and so how long it waited. A caller who opens, reads and
  cancels Tickets again and again sees the entry appear in the first list after that Ticket was
  opened, to within the limit on opening Tickets.
- Anyone can learn it: a Ticket opened only to read the list is paired only if someone arrives at
  its Time Control before it is cancelled.

The relay does not change this in 2.1; whether to list only on `POST`, or freeze the list, is the
owner's call.

### 5. Offer order (owner, 2026-12-08)

The owner ruled: "prioritize waited longest followed by nearest if two are waiting a similar amount
of time". This replaces the first draft's order (sorted by days) and the app's own nearest-first
choice, and settles the open question of light-chess#74 (which Ticket to offer first). The Relay,
which alone knows when each Ticket was opened, orders the list for the caller's Ticket at *own*
days, and a client offers it in that order:

1. Sort the listed Time Controls by when each one's oldest waiting Ticket (opened before the
   caller's) was opened, oldest first; equal times by (|days − own|, days).
2. Cut the list into groups: a group starts at the first Time Control not yet grouped and takes
   every following one opened at most SIMILAR_WAIT_MS = 1 hour after that group's first.
3. Inside a group, nearest *own* first, then the shorter days. Groups keep their order.

Measuring each group from its own first entry keeps "within an hour" from chaining (0, 50 and 100
minutes make {0, 50} and {100}), so the order is total and the same for every reader. Sending the
order rather than the times keeps times off the wire. With v2's three Time Controls two listed ones
are never equally near the caller's, so "then the shorter" only makes the rule total.
`src/matchmaker.ts` `offerOrder` implements it; `test/v2/switch.test.ts` covers the longest wait
first, a 59-minute pair (nearest first), a 61-minute pair (longest first), the oldest Ticket per Time
Control, and the rule on lists v2 cannot produce.

## Consequences

- A sparse pool meets across Time Controls when the later player accepts, and the player who has
  waited longest is offered first.
- The Ticket waiting first cannot itself act on a later Ticket; if the later player declines, both
  keep waiting as before 2.1.
- A switch opens no Ticket, so it is not rate-limited and adds nothing to the Matchmaker's daily
  count. It needs a Ticket's 256-bit secret.
- Analytics Engine gets a route `match_switch` and an event `match_switched`, written with the
  pairing's `match_paired`.
- The v3 stack must carry the route and the field (`/v3/match/switch`) before it replaces v2 for any
  client that switches.
