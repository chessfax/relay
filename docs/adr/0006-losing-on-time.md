# Losing on time: the Relay decides time, a phone supplies the Result

Supersedes R3 (late Moves are accepted; a Game is lost on time only through a claim) for v2 Games
only. v1 Games keep the claim and R3. Amends ADR 0002's "timeouts computed from the Relay's
timestamps": in a v2 Game the Relay decides that a Deadline has passed, and the phones derive the
Result from that fact. ADR 0002's core stands: the Relay knows no chess and derives no Result. The
Result of a time loss comes from a phone; the Relay records only that time ran out, and keeps the
Result a phone reports. V4 (FIDE 6.9: a side with only its king can't win on time, so the Game is
drawn) holds for v2 Games as for v1 (PV36, an owner ruling of 2026-12-04 that restores V4 and
supersedes PV15, which had dropped it).

In protocol v2 a Game ends for both players when the side to move's **Deadline** passes, and that
side loses on time. Nobody claims (the owner's option B, LEDGER.md "Time running out",
2026-12-04). The Relay is the authority on time and on nothing else:

- The Deadline is the latest Move's `serverTime` (or the Game's start) plus the Time Control's days,
  plus any Outage Grace.
- The Relay checks the Deadline when a request arrives. An append at or after it gets
  `409 time_up`, with the Deadline and the side that ran out, and the Relay closes the Game's log
  with `ended: { reason: "time", side }`.
- A read after the Deadline closes the Game the same way. So does the Game Durable Object's alarm,
  set at the Deadline, so an abandoned Game ends with no request at all. The alarm and the close on
  a read depart from LEDGER.md "Time running out" ("a check when the request arrives, no timer"):
  an abandoned Game must end and enter the Public Log without any request (PV29). The check on
  arrival is unchanged.
- Each phone derives the Result with its rules core: the side that did not run out wins on time,
  unless it has only its king left, and then the Game is drawn (V4). The first phone to read the
  close reports it in a `timeResult` entry, which the Relay copies into `ended.result` without
  judging it beyond "a win for the side that did not run out, or a draw". The other phone compares
  it with its own; a mismatch is "Out of sync" (C5). The Relay never looks at a Position.
- The Public Log waits for that report: a Game closed by time is published when its `timeResult`
  is stored, or 3 days after the close if none comes, with the plain projection (the side that did
  not run out wins) (PV37).
- AMENDED by the referee (PV67, PV68) and PV86: a Game the Relay judges is published at the close
  with the time rule's Result. The phones still report it, and `ended.result` still waits for that
  report; the referee refuses a report that differs. The wait above holds only for a Game the Relay
  does not judge.

**Outage Grace.** A scheduled trigger records a **Heartbeat** every 5 minutes in the `Heartbeat`
Durable Object. Two consecutive beats more than 15 minutes apart are a gap. A Deadline is extended
by the length of every gap that overlaps the turn or the 6 hours after the Deadline, computed to a
fixed point, since an extension can bring another gap into range. If the latest beat is more than 15
minutes old when a time decision is due, the scheduler itself may be down, so the Relay treats the
Deadline as not passed and looks again 15 minutes later. An outage of the Relay or its scheduler
therefore never loses a Game. A phone that can't reach the Relay shows that, never a loss.

**Typed Time Control.** v2 replaces Days per Move with a Time Control,
`{ "kind": "correspondence", "days": 1 | 3 | 7 }`. The shape
`{ "kind": "live", "base", "increment" }` is reserved: the 2.0 Relay refuses it with
`400 unsupported_time_control`, and a phone refuses any kind it doesn't know. Live play is not
planned. If it comes, the same split holds: a live Game's side running out of time would be a
`time_up` fact from the Game's alarm, and the phones would still derive the Result. The Public Log
never carries per-Move timing for any kind.

## Considered Options

- Keep the claim (R3): a Game whose side to move stops playing stays open until the other player
  taps a claim, and a late Move still counts until then, so the Deadline is not a deadline. An
  abandoned Game holds both Seats until someone acts. With Find an opponent, losing on time is also
  what clears abandoned Games (LEDGER.md "Strangers").
- A claim that the Relay enforces automatically after a grace period: still two steps for one
  fact, and the late side can still move inside the grace.
- Phones decide time from their own clocks: two phones can disagree, and C2 already rules that
  timeouts come from the Relay's stamps.
- The Relay derives the Result: it would need chess rules, which ADR 0002 rejected. Losing on time
  needs no chess: the side to move is known from the ply parity. Whether the winner has only its
  king does need the Position, so that part comes from a phone.
- No lone-king exception on v2, so the Relay's projection is always right (PV15, the overnight
  choice): a player who runs out against a lone king would lose where FIDE 6.9 and a v1 Game draw,
  and the permanent log would record it so. The owner restored V4 instead (PV36).
- No Outage Grace: an outage of the Relay, or of Cloudflare's scheduler, would make players lose
  Games they could not play.

## Consequences

- v2 has no `claim` kind and no `claim_too_early`. The phone has no "Claim win on time" button for
  v2 Games.
- A Move sent after the Deadline is refused. A phone treats `time_up` on its pending entry as the
  Game's end.
- A v2 time loss keeps V4's lone-king draw. Protocol v2 has a `timeResult` kind for it, appended
  by either phone once per Game on a Game closed by time (PV36), and a Game closed by time reaches
  the Public Log up to 3 days later than one closed any other way (PV37). A Game whose phones never
  report keeps the plain projection in the log, even if it should have been a draw.
- The Relay runs a Cron Trigger every 5 minutes, and `Heartbeat` keeps 60 days of beats.
- Still open, as LEDGER.md "Time running out" asks: a spot check that the Heartbeat sees real gaps.
- `GET events` returns the extended Deadline once the unextended one has passed, so a phone's Time
  Left can grow once.
