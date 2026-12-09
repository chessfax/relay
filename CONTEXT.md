# ChessFax

The language of ChessFax: the relay at https://chessfax.com that carries Correspondence Games
between two Seats and publishes finished Games in the Public Log. These terms were copied on
2026-12-06 from yarosz/light-chess `CONTEXT.md` ("Playing online" and "The Public Log"). The chess
terms they lean on (Side, Position, Move, Ply, Game, Game Event, Result) are defined there, and
mean the same here.

## Playing online

**Play online**:
The one way to play another person: Find an opponent, or Share or enter a code. "Friend" and
"stranger" name how two players met, not a kind of Game or a policy. Every Game played online is
public (ADR 0005).
_Avoid_: Play a friend (the name before protocol v2), multiplayer

**Correspondence Game**:
A Game between two Light Phone users through the Relay, played at any pace under a Correspondence
Time Control, however the players met. It is Live while both players have it on screen, but that is
a state of the Game, not a different kind of Game.
_Avoid_: online game, match, live game, friend game

**Live**:
The state of a Correspondence Game while both players have its board open: each phone holds a live
socket to the Relay, and the Relay has heard from both in the last 10 seconds. Game Events then
arrive at once, and the board says "Live" in place of the Time Left. Nothing else about the Game
changes: the same Time Control and Deadline (decision log G3, U1-U6). Not the reserved Live Time
Control.
_Avoid_: online, real-time

**Seat**:
One side's place in a Correspondence Game, held by one phone. Losing the phone, or removing the
Tool, loses the Seat.
_Avoid_: player, account, slot

**Find an opponent**:
Asking the Relay to pair this phone with another phone waiting for a Game on the same Time Control.
The phone holds a Ticket until the Matchmaker pairs it, it expires, or the user cancels it.
_Avoid_: matchmaking (in copy), quick game, lobby

**Ticket**:
One phone's request to be paired by Find an opponent, for one Time Control, keyed by the SHA-256 of
the secret of the Seat it will take. It waits, is matched into a Game, expires after 7 days, or is
cancelled.
_Avoid_: request, queue entry, seek

**Matchmaker**:
The part of the Relay that holds the waiting Tickets and pairs a new Ticket with the oldest waiting
one on the same Time Control. From protocol 2.1 it also tells a waiting Ticket which other Time
Controls have an older Ticket waiting (`waitingTimeControls`), and lets it switch to one of them
(Switching Time Control, ADR 0008): it joins the oldest Ticket there, which keeps its own Time
Control.
_Avoid_: lobby, matcher, queue

**Invite Code**:
A short code that one player passes to another, outside the Tool, to let them take the other Seat
of a new Correspondence Game: Share or enter a code, in Play online. It works once and expires after
48 hours.
_Avoid_: game code, link, token

**Contact**:
Two players who have played once and can play again: a secret only their two phones hold. From
protocol 3.2 the phones build it by a Diffie-Hellman exchange of two Contact keys passed through a
Game, so the Relay, which sees only the public keys, can't compute it (decision log PV70). Protocol
2.0's two halves, which the Relay could combine while it held them, are still accepted and forgotten
as before. Its screens are parked (decision log PV10).
_Avoid_: friend list, buddy, follower

**Contact key**:
A phone's ephemeral P-256 public key for one Contact offer, sent as `contactKey` on a `contactOffer`
(protocol 3.2). The Relay checks its form only and forgets it once both Seats' reads say, by their
`since`, that they hold it (at most until the Game is deleted).
_Avoid_: public key (alone), contact half

**Contact Invite**:
An invite between the two phones of a Contact, opened at an id both phones derive from the Contact's
secret. To the Relay it looks like any invite, with the same 48-hour expiry.
_Avoid_: friend request, challenge

**Relay**:
The server that keeps each Correspondence Game's Game Events in order and passes them between the
two phones. It holds no chess of its own: each phone checks every Game Event itself, and since
protocol 3.1 its Referee checks them too. It decides when a Deadline has passed, never a Result (ADR
0006).
_Avoid_: server (alone), backend, lobby

**Referee**:
The Relay's check of every entry appended to a Game, before it stores it (protocol 3.1, PV67): it
calls the rules module of the Game's kind (`src/rules/`; for chess, `protocol/rules/chess.js`, PV71) and
refuses an illegal Move, a Result the rules don't give or a wrong digest with a 422. A refused entry
is not stored and the Game goes on. A Game it cannot judge (too long to rebuild, or a module that
fails) keeps 3.0's checks.
_Avoid_: validator, judge, arbiter

**Cancelled Game**:
A started Correspondence Game called off before White's first Move, by `POST /v3/games/cancel`
(protocol 3.5, decision log PV81). It has no Result, never enters the Public Log, is never rated, and
takes no slot on either phone. Either Seat may cancel an unrated Game; in a rated Game only Black,
once White has gone min(24 h, half the first-move time) without moving. For 30 days every request
naming it gets `404 game_not_found` with `cancelled: true`. Not a cancelled invite or Ticket, which
never started.
_Avoid_: aborted Game, deleted Game (what an old phone shows), void Game

**Rating**:
A Find an opponent player's Glicko-2 rating, its deviation and volatility, carried by their phone in
a note (protocol 3.4, decision log PV74). Only a Game Find an opponent paired from two Tickets opened
with a note, with a Move, and judged whole by the Referee is rated. Provisional while the deviation
is above 110.
_Avoid_: Elo, score, ranking

**Note**:
The phone's signed statement of its own rating: the numbers, the conduct count, the day it was
issued, a random id, its key's `kid` and the tokens of its open Games. The Relay signs it and keeps
no copy; a note is used once, and each request that uses it answers the next one.
_Avoid_: certificate, credential, rating card

**Token**:
The 16 bytes that name one noted Ticket, and the Game it becomes, to the Relay alone: an HMAC of the
Ticket's seat hash and the moment it was opened, under the token key. A note holds the token of each
of its open Games until it settles its result.
_Avoid_: game id (it is not one), ticket id

**Result**:
What a token's Game or Ticket left for the note that holds it, written once to the store of notes
when it ends: `rated` (score, conduct point, the Opponent's numbers) or `unrated`. Kept 211 days.
Not the Game's Result (1-0, 0-1, 1/2-1/2), which it is computed from.
_Avoid_: outcome (alone), Game Result

**Settle**:
`POST /v3/note/settle`: the note takes in every written result of its tokens, in the order written,
and the next note no longer holds those tokens. A note holding a result older than 30 days is
overdue until it settles.
_Avoid_: claim, sync, redeem

**Store of notes**:
The Relay's `NoteStore` Durable Object: each use or hold of a note and each result, keyed by a keyed
hash, sealed, with no order of insertion. It holds no note, id or token in the clear, and nothing
that links two Games of one player without the Worker's secrets.
_Avoid_: rating database, player table, ledger

**ChessFax**:
The service's name: the Relay as people see it, at https://chessfax.com, with the Public Log on its
page. The Relay is its server role; ChessFax is what players, the page and the docs call it.
_Avoid_: Chess Relay (as a name), Chessfax, Chess Fax

**Beta feedback**:
A message a player with Chess's beta switch on sends from Home, with the app version and the beta
features that are on. The Relay keeps it, with the day it arrived and nothing else, for the owner
to read for 90 days (`POST /v3/feedback`, docs/feedback.md, PV78). Not part of the protocol.
_Avoid_: bug report, crash report, telemetry

**Web client**:
The browser client at https://chessfax.com/play, hidden (no link, `noindex`): a client of the Relay
beside the Tool and the Playdate client, on protocol v3. It checks every Game Event with its own copy
of the rules the Referee runs (`public/chess.js`, with `public/play/rules.js`) and keeps its Seats in
the browser (PV60). On the page it is "Play", and its user is a player like any other.
_Avoid_: web app, website (for it), web version

**Commons**:
The default community at https://chessfax.com: one Public Log with its day chain, and one
Matchmaker pool. Every Game and every request is in the Commons today (`community(url)` in the
Relay). A tenant, a group with its own log, day chain and pool at `<name>.chessfax.com`, is a
direction, not built, and no tenant may take a reserved name (relay/README.md "Built to stand
alone", PV42).
_Avoid_: public server, main server

**Time Control**:
How much time each side has in a Correspondence Game, fixed when the Game is created. Its kind is
Correspondence (1, 3 or 7 days per Move) or Live (a base time and an increment per Move; reserved,
not played). A phone refuses a Game whose kind it doesn't know.
_Avoid_: clock, timer, speed

**Days per Move**:
How long each side has for each of its Moves under a Correspondence Time Control: 1, 3 or 7 days,
chosen by the player who creates the Game (3 by default). The Deadline follows from it. In protocol
v1 it is the Game's whole time control.
_Avoid_: clock, time per move

**Deadline**:
When the side to move's time for its Move runs out: its days per Move after the latest Move (or
after the Game started), plus any Outage Grace, in the Relay's time. In a v1 Game a Move made after
it still counts until the other side makes a Timeout Claim. In a v2 Game the side to move has Lost
on time the moment it passes.
_Avoid_: clock, flag

**Lost on time**:
How a v2 Correspondence Game ends when the side to move's Deadline passes: the Relay refuses any
further Move (`time_up`) and closes the Game. No one claims it. The other side wins on time, unless
it has only its king left: then the Game is drawn, as with a Timeout Claim. The Relay decides only
that time ran out; a phone works out the Result and reports it (`timeResult`).
_Avoid_: flag, flagged, timeout (alone)

**Heartbeat**:
A beat the Relay records every 5 minutes from a scheduled trigger, in its `Heartbeat` Durable
Object. Two beats more than 15 minutes apart show a gap, when the Relay or its scheduler was down.
_Avoid_: ping (a ping is the live socket's message), tick

**Outage Grace**:
The time added to a Deadline for every Heartbeat gap during the turn or soon after it, so that an
outage of the Relay never makes a player lose on time.
_Avoid_: extension (alone, in prose; docs/protocol.md's `extension` is its variable), grace period

**Timeout Claim**:
In a v1 Correspondence Game, the Game Event by which the side not to move, once the Deadline has
passed, wins the Game on time. It is one tap, never automatic. If the claimant has only its king
left, the Game is drawn instead. v2 Games have no Timeout Claim: they are Lost on time.
_Avoid_: flag, timeout (alone), claim (alone)

**Rematch**:
A new Correspondence Game offered through the log of one that is over, with the Sides swapped and the
same Time Control. Each Game gets one offer, which the other Seat accepts or declines.
_Avoid_: return game, revenge

**Out of Sync**:
The state of a Correspondence Game whose phone found a Game Event its rules core refuses, or whose
Relay disagrees with its own record. Nothing more is sent or accepted for that Game.
_Avoid_: desync, corrupted, conflict

**Time Left**:
How long the side to move has until the Deadline, in the Relay's time as this phone estimates it,
shown in one unit: hours to the nearest while under 48 are left, days to the nearest above, the
last hour in minutes rounded up ("3d", "47h", "5h", "40m"; decision log W12).
_Avoid_: clock, remaining time

**Opponent Label**:
This phone's own name for the other player of a Correspondence Game: the first four characters of the
Invite Code until the user renames it. It is never sent.
_Avoid_: opponent name, nickname, player

**Pending Entry**:
The user's Game Event in a Correspondence Game, saved on the phone and not yet stored by the Relay.
A Game has at most one; it is sent again until the Relay stores it, or rolled back when the Game has
moved on so that it no longer makes sense.
_Avoid_: queued move, outbox

**Stopped**:
A Correspondence Game that nothing more is sent or accepted for: Out of Sync, waiting for the user to
update Chess, deleted by the Relay, or its Seat lost. It counts toward the five Games until the user
forgets it.
_Avoid_: frozen, broken

## The Public Log

**Public Log**:
The permanent public record of every finished v2 Correspondence Game with at least one Move,
published one Log Day at a time and chained by day (ADR 0005).
_Avoid_: ledger (LEDGER.md is the repo's ledger), history, archive

**Log Day**:
The UTC date a Game in the Public Log ended, or a later day if that date was already sealed when its
Log Entry arrived (decision log PV17). A day's Log Entries are published once the day is sealed,
the next day.
_Avoid_: batch, date (alone)

**Log Entry**:
One Game in the Public Log: a hash of its Game id, its Time Control, its Moves, a day number for each
Move counted from the first Move's day, how it ended and its Result. Never a time of day, a Seat or
how the players met.
_Avoid_: record (a day has a record), row

**Entry Hash**:
The SHA-256 of a Log Entry's canonical JSON. A Log Day orders its Entry Hashes ascending.
_Avoid_: entry id, digest (a digest is a Position's)

**Fingerprint**:
The SHA-256 of a Log Day's record: its date, the Fingerprint of the day before, its number of Log
Entries and its Merkle root (ADR 0007). Each Fingerprint covers the day before, so changing any day
changes every later one.
_Avoid_: digest, checksum, root (the Merkle root is one part of what it covers)

**Merkle root**:
The hash of a Log Day's Entry Hashes, ascending, combined in pairs up to one hash by RFC 6962's rule
(ADR 0007). Part of the day's record, so the Fingerprint covers every Entry Hash through it.
_Avoid_: tree hash, day hash, Fingerprint (the Fingerprint covers the root, not the reverse)

**Inclusion proof**:
The hashes that, with one Entry Hash, its position and its Log Day's count, rebuild the day's Merkle
root: about log2 of the count, so one Log Entry is shown to be in a sealed day without the rest of
the day (ADR 0007, RFC 6962's audit path).
_Avoid_: receipt, certificate, audit path (RFC 6962's name; use it only beside the RFC)

**Witness**:
The daily check, run on GitHub, that verifies the Public Log's chain and writes each new Log Day's
Fingerprint to a branch of the public repo, outside the Relay's control.
_Avoid_: audit, backup, mirror

**Log code**:
Three words that find a finished Game's Log Entry in the Public Log ("ebay paper spout"), from the
first 40 bits of the entry's hash of the Game id, in the EFF short word list 1 (decision log PV39).
A label shown on the finished Game, not a secret and not a backup; several Games can share one.
_Avoid_: key, password, passphrase, secret, game code (an Invite Code is the code that joins a Game)

**Redaction**:
The operator's removal of a Log Entry's Moves, keeping its Entry Hash so the chain still verifies,
for a Game published by mistake or under a legal order. Players have no removal.
_Avoid_: deletion, takedown, unpublish

**Opening name**:
The name the page gives a Log Entry's opening: Lichess's chess-openings list's name for the last
Position of the Game that the list names, whatever the Move order that reached it (decision log
PV61). Worked out by the page; the Relay sends none.
_Avoid_: ECO (the list's codes, not shown), variation, line

**Famous Game**:
A historical Game in `public/famous.json`, each score cited from at least two published sources. A
Log Entry whose Moves are a famous Game's whole score, ended the same way, is labelled with it
("The Immortal Game: Anderssen–Kieseritzky, London 1851"). The label names the historical players,
never the Log's (PV61). A Log Entry **follows** a famous Game when it matches its score, Position by
Position, at least 2 Moves past where the famous Game leaves the opening list and for at least 10
Moves in all, and then leaves it
or ends another way ("Follows the Opera Game to 12…Rd8", PV63).
_Avoid_: classic game, replay, reenactment
