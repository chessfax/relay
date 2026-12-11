# Play online, and every online Game in a Public Log

Supersedes C6's "friends only" (decision log), and these parts of ADR 0004: its title's "only for
Correspondence Games" as a statement of who plays, rule 2's list of when the phone sends a request,
and rule 3's "deletes each Game within 30 days" as the whole retention story. ADR 0004's one host,
HTTPS only, no names, no accounts and no telemetry from the phone all stand. ADR 0002 stands: the
Relay still knows no chess and writes no Result.

Chess has one way to play another person: **Play online**. It offers two ways to start a Game:

- **Find an opponent**: the phone opens a Ticket at the Relay's Matchmaker, which pairs it with the
  oldest waiting Ticket on the same Time Control.
- **Share or enter a code**: v1's Invite Code, one use, 48 hours.

"Friend" and "stranger" name how two players met, not a policy. There is no per-Game choice of who
can see a Game. Privacy comes from playing a Puzzle, the computer, or a real board.

Every finished v2 Game with at least one Move goes into the **Public Log**, whichever way its
players met. The log is published one UTC day at a time:

- Each day is sealed once, the day after it ends, into a day record. The record lists the day's
  Entry Hashes, sorted ascending, and the Fingerprint of the day before. The days form one chain, so
  no day can change without changing every later Fingerprint.
- A GitHub Actions workflow verifies the chain every day and writes each day's Fingerprint to a
  branch of the public repo. That witness is outside the Relay's control.
- The Relay stores each entry's moves beside its hash. The operator alone can redact an entry (for a
  Game published by mistake, or under a legal order): the moves go, the hash stays, and the chain
  still verifies. Players have no removal. (PV38: docs/privacy.md and the public page make no
  promise about how long the log is kept.)

An entry holds a hash of the Game's id, its Time Control, its Moves in UCI, a day number for each
Move counted from the first Move's day, the end's day number, how it ended, and the Result that
ending implies (for a loss on time, the time rule's Result, sent at the close, when the Relay judges the Game
(PV68, PV86), else the Result a phone reported, or the plain projection if none did within 3 days: ADR 0006, PV36, PV37). An entry never holds a time of day, a Seat, which phone played which side, how the
players met, a rematch link, a Contact, or draw offers. Nothing finer than a whole UTC day leaves the
Relay publicly. The Relay's own copy of a Game, with its Seats and times, is still deleted 30 days
after the last thing either phone sent it, or 30 days after the Relay closed it on time if that is
later, so both phones can read a loss on time (PV27, which amends that 30-day rule for v2 Games).

Games created with protocol v1 never enter the log, even those played on 0.6.2, whose About line
already says online Games are public (PV3, PV5). A permanent log can't unpublish, and v1 carries no
`result` or `ended`.

The Relay counts what it serves in Workers Analytics Engine: one data point per request (major,
route, status class) and one per event (a Game created, an invite redeemed, a Ticket waiting or
paired, a Game ended by reason, a day sealed). No address, Seat, Game, Ticket or Contact id is
written, and Analytics Engine keeps data 3 months. No endpoint or page reads Analytics Engine; its
data and timestamps stay with the operator. Once a day the Matchmaker writes a summary of
the day's Tickets: how many, from how many distinct sources, and the largest source's share. It
counts sources under an HMAC of the client key with a salt made fresh each day, and deletes both
the counters and the salt once the summary is written. The IP address is never stored. This is the
note against C6 that the Strangers ruling asked for.

Two players who met once can play again through a **Contact**: a secret only their two phones hold,
built from two halves passed through a finished Game, which the Relay forgets once both phones have
read them. Later invites open at an id derived from that secret, and the Relay sees an ordinary
invite. Until both phones have read the halves (at most until that Game is deleted) the Relay holds
them and could link the Contact's invites to the Game. Once it has forgotten them it can't. This is
open design: the protocol ships with
v2.0, and the phone's screens wait for the owner's review (PV10).

## Considered Options

- Keep Play a friend private and add matchmaking only for strangers: two policies for one kind of
  Game, and a player can't tell which one a Game falls under. The owner chose one rule for every
  online Game.
- A per-Game choice (public or private): every Game would need the choice, and a private Game
  between strangers is the abuse case. Privacy is available by not playing online.
- Publishing at the end of each Game, not by day: an entry's publication time would give away when
  the Game ended, finer than a day.
- Ordering a day's entries by end time: the order would give away the order of the day's Games. A
  hash order gives away nothing.
- Storing only the hashes and no moves: the log would prove nothing anyone could read. Storing moves
  inside the hashed record without a separate hash: Redaction would break the chain.
- Global player identities (accounts or public keys) for playing again: they make every player
  recognisable across Games. A pairwise Contact is recognisable only to the two players.
- Analytics through Workers Logs or observability: they record request details, addresses included,
  and C6 keeps them off.

## Consequences

- docs/protocol.md v2.0 specifies the log, its API, the canonical JSON and the verifier, so anyone
  can check the chain with nothing but the two log endpoints.
- The phone shows a one-time notice, in PV1's words, when Play online first opens.
- The Public Log grows forever. The Relay stores every entry in one singleton Durable Object.
- An operator mistake can only be corrected by Redaction, never by rewriting a sealed day.
- The phone sends requests in more cases than ADR 0004's rule 2 listed: while a Ticket waits, to
  read its Contacts' next invite ids, and to read the log for its own Game.
- The Matchmaker is a single Durable Object, capped at 1,000 waiting Tickets, with one Ticket per
  seat secret and its own rate limits.
