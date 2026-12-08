# A Relay that knows no chess

Amended by ADR 0006 (protocol v2): in a v2 Game the Relay decides that a Deadline has passed, and
each phone derives the Result from that fact. The Relay still knows no chess and writes no Result.

Amended by PV67 (protocol v3.1, 2026-12-08): the Relay judges every entry before it stores it, by
calling a rules module per kind of Game (`src/rules/`). It still contains no chess of its own: the
chess module is chessfax/protocol's `rules/chess.js` (MIT, PV70; the page serves the same bytes as
`public/chess.js`), held to the rules conformance vectors and to random Games there, and another kind of Game would be one more module. A refused entry is not stored
and the client is told why (`422 illegal_move`, `wrong_result`, `wrong_hash`). The phones keep
checking every entry and comparing digests as below: the referee is a first line, not a replacement,
and the Relay still writes no Result of its own. This answers the risk the "authoritative chess
server" option named: the referee's rules are one more implementation held to the same vectors as
every client, and a module that fails never refuses an entry.

Playing a friend uses Correspondence Games through a Relay: a Cloudflare Worker with one Durable
Object per Game. The Relay keeps each Game's Game Events in order (append only, with
compare-and-swap on the Ply) and stamps each one with its own time, and that is all it does. It has
no chess logic and never records a Result. Both phones hold the full list of Game Events and check
every Move with their own rules core. They derive every Result themselves, including timeouts
computed from the Relay's timestamps. After each Game Event they compare a digest of a canonical
FEN: an en passant square only when a legal en passant capture exists, and castling rights in KQkq
order. A mismatch freezes the Game as "Out of sync" instead of letting one phone decide.

Correspondence comes first because a Tool can't alert its user. The plugin blocks `android.app`,
LightOS shows no notifications from Tools, and remote push is unproven on production LightOS. A
Tool can sync in the background through `LightWork`, but it can't tell anyone. Days per Move
survive screen locks, process death and a phone left in a drawer. Live play is the same Game with
both phones on screen, not a separate mode.

## Considered Options

- Lichess's Board API: Lichess becomes the authority, not the two phones; it needs accounts and OAuth
  on a phone with no browser; and it pairs players with Lichess users, not Light Phone users.
- An authoritative chess server: it duplicates the rules core in a second language and makes the
  server a place where games can be cheated or corrupted.
- SMS or email transport: the SDK can open the dialer but can't send messages.

## Consequences

- The protocol carries a version (`v`) pinned per Game, and the Relay must keep serving every major
  version pinned by a live Game.
- There's no seat recovery: a Seat is a random secret on one phone.
- No chat, no names and no ratings are sent, and a Game is deleted 30 days after its last Game Event.
