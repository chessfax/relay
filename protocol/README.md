# ChessFax protocol

The contract between ChessFax, the relay at https://chessfax.com, and every client that plays
through it. The relay ([chessfax/relay](https://github.com/chessfax/relay)) and each client read
this repository; none of them reads another's code.

The protocol itself is [`protocol.md`](protocol.md). Ids in brackets in it, such as [PV42] or [W11],
are rulings, kept in two decision logs. chessfax/relay's `docs/decision-log.md` copied the PV
rulings, W1 and W7 to W11, and the Relay's own sections from
[yarosz/light-chess](https://github.com/yarosz/light-chess)'s `docs/design/decision-log.md` on
2026-12-06 (its header lists what it copied); light-chess's log holds every ruling made before then.
A later ruling may be in one log only: ChessFax's own, such as PV59, PV68 and PV70, are in
chessfax/relay's, and the phone's and some protocol rulings, such as PV65, are in light-chess's.
Paths such as `src/` or `public/` are chessfax/relay's.

| File | What it holds |
|---|---|
| `protocol.md` | The protocol: v1.0, v2.0, v2.1, v3.0, v3.1, v3.2, v3.4, v3.5 and v3.6, their endpoints, errors and the Public Log. |
| `migration-v3.md` | What the Relay and each client change to move to v3.0, and in what order. |
| `eff_short_wordlist_1.txt` | The EFF short word list 1 (CC BY 4.0, NOTICE), unchanged: the source of the Log code's words. A client that shows Log codes ships these bytes. |
| `vectors/digest.json` | FENs, their canonical FEN and the digest two clients compare. |
| `vectors/perft.json`, `moves.json`, `results.json`, `games.json`, `refusals.json` | The rules conformance suite: perft counts, legal Moves with their SAN, Results and the draw rules, whole Games, and what the rules refuse. Generated from the reference rules core; the format and the rules are in [`vectors/README.md`](vectors/README.md). |
| `vectors/manifest.json` | The rules files' format number, case counts and SHA-256, which every runner checks. |
| `vectors/log-entry.json` | The Public Log's test vector: a Log Entry, its canonical JSON and Entry Hash, two Log Days with their counts, Merkle roots and Fingerprints. |
| `vectors/requests-v3.json` | Every v3.0 request: method, fixed path, authentication, an example and its answer; cases of behaviour and errors; `/v3/sync`'s per-Game errors; the live socket's `Sec-WebSocket-Protocol` lists, valid, invalid and refused; the page's own URLs. A client's tests check each request it sends against it. |
| `vectors/match-v2.1.json` | v2.1's Switching Time Control in Find an opponent: `waitingTimeControls` on a waiting answer and its offer order (a 59- and a 61-minute pair), `POST /v2/match/switch`'s answers, its refusal `no_ticket_waiting`, and two switches racing for one Ticket, as cases to replay from an empty Matchmaker. |
| `vectors/referee-v3.1.json` | v3.1's referee: Games from the start Position as their stored entries, one more append, and the Relay's answer: stored, or `422 illegal_move`, `wrong_result` or `wrong_hash` with what it adds. Written by `scripts/referee-vectors.py`; a Relay's tests replay every case through its append path. |
| `vectors/contacts-v3.2.json` | v3.2's Contacts: six pairs of P-256 key pairs (among them a pair whose ASCII order is not its byte order, one whose ECDH output starts with a zero byte, and one with a key coordinate that starts with a zero byte) with each Seat's `contactKey`, the ECDH output, the HKDF `info`, the contact secret and the first three Contact Invite ids; and `contactKey` values with what the Relay's form check and a phone's check do with each; and the Relay's answers to `contactOffer` appends. Written by `scripts/contact-vectors.mjs`. |
| `vectors/rating-v3.4.json` | v3.4's rating note: two test keys and one never published, the token key, Game tokens, the body, signed bytes and Ed25519 signature of valid notes, notes a Relay refuses with the code it gives, the Glicko-2 update over a grid of players and opponents (Glickman's worked example asserted), and request scenarios with each answer: overlapping Games, retries, spent and expired notes, `note_full`, two overdue results settled at once, refused Tickets, a client that hangs up, and a key taken out. Written by `scripts/rating-vectors.mjs` from a model of the Relay's store of notes. |
| `vectors/cancel-v3.5.json` | v3.5's cancelled Game. The order of a cancel's checks, and request scenarios and races replayed on one Game, each request with its Relay time and answer. A cancel before White's first Move, then the `404 game_not_found` with `cancelled: true` that every later request gets, from either Seat and on a read, an append, a retry, a live ticket and a `/v2/` read. A cancel after a `contactOffer`. Each refusal in its order: `move_played` from both Seats, `game_closed`, `time_up` at White's Deadline with the log closing by time, `bad_seat_secret`, `game_not_started` and `version_mismatch`. An unknown Game, the tombstone gone after 30 days, and the `unrated` results of a rated Game. Races of a cancel with White's first Move, with the other Seat's cancel and with a resignation, in both orders. Written by `scripts/cancel-vectors.mjs` from a model of the Game's Durable Object. |
| `rating/glicko2.js`, `rating/note.js` | The rating update and the note's bytes, signature and tokens in JavaScript, with no imports: the Relay runs them, and a client may. |
| `vectors/log-code.json` | Log codes: Game ids, the numbers on the way, the word indices and the three words, and the edge cases. |
| `rules/chess.js` | The rules of `vectors/README.md` in JavaScript, with the time rule: the Relay's referee and its page run it, and a client may too. [`rules/README.md`](rules/README.md) says how. |
| `rules/check-games.mjs` | Replays random Games written by another rules book through `chess.js` and stops at the first disagreement. |
| `limits.json` | The largest WebSocket message and the presence timeout. |
| `commons.json` | The Commons' address, the one clients ship. |

## Using it

A client keeps a copy of these files at a tag (`v2.0.0` is protocol v2.0 as ChessFax serves it on
2026-12-06; `v2.1.0`, once tagged, adds v2.1's Switching Time Control), names the tag in a
`PROTOCOL_VERSION` file, and checks in its CI that its copy matches
the tag. Its tests read the vectors from that copy. Change a vector here first, tag it, then move
each client to the new tag.

`node scripts/check.mjs` checks that every JSON file parses, that case names in each vector file are
unique, that the rules files match `vectors/manifest.json`, and that the word list is unchanged. For
`vectors/requests-v3.json` it checks:

- that no request path holds an id or could hold a Log code, and that the requests are the ones in
  the table of `protocol.md`;
- that each case's status agrees with the Errors table, an unknown v3 path gets `404`, a v3 path
  with another method `405`, and any query string, a bare `?` included, `400`;
- the pins: every answer that hands a client a Game says its pin in `v`, a new Game (a switch's
  pairing included) gets the default pin for the request majors the Relay serves, `gameV` is only
  `"2.0"` or `"3.0"`, and an append's `v` is the pin of its Game;
- that `POST /v3/match/switch` reads its body before the bearer: a malformed `timeControl` gets
  `400` with no bearer, and a well-formed switch with no bearer gets `401 bad_seat_secret`;
- that a rate-limit case expects `429 rate_limited` with `Retry-After: 60` by request limit +
  `RATE_LIMIT_MARGIN` (from `protocol.md` "Rate limits are approximate"), with the limit the prose
  states for its path, and never on an exact request;
- that the example secrets are valid base64url of 32 bytes, and the live socket's lists parse or
  fail as stated, a non-canonical ticket included;
- the page's own links: the allowed paths and query words are pinned in the script, and the prose
  of `protocol.md` and the vectors must state the same; `times` is at most 40; no run of 7 or more
  digits or 8 or more hex characters outside the fragment.

For `vectors/match-v2.1.json` it replays every case and race on a small model of the Matchmaker
written from `protocol.md`, and checks that each answer agrees with it (`waitingTimeControls`
lists only Tickets opened before the caller's, in offer order (longest wait first; within an hour,
nearest the caller's days, then shorter), never the caller's own, absent rather
than empty; only a later Ticket may switch, and the Ticket it joins keeps its own Time Control; a
refused switch leaves the Ticket waiting), that each error
agrees with the Errors table, and that the Endpoints table lists `POST /v2/match/switch`.

For `vectors/referee-v3.1.json` it checks, with no chess of its own: the `seq`, `ply` and side of
every entry; that each answer is a stored entry or one of the three 422 refusals of the Errors table,
with exactly the fields that refusal adds; that "What the referee checks" lists the refusals in the
order the Relay applies them; that every non-Move entry states the digest of the Move before it; and
that every Move of a case that follows a Game of `vectors/games.json` states that Game's digest.

It then breaks the vectors and the prose on purpose and fails if any break goes unnoticed.

`node scripts/rules-vectors.mjs` holds `rules/chess.js` to the rules vectors.
`python3 scripts/random-games.py --seed <s> --games <n> | node rules/check-games.mjs` plays random Games
with python-chess and replays them through `rules/chess.js` (`rules/README.md` "Random Games"); CI runs
200 on every change and the `random-games` workflow 20,000 each night.

`scripts/cross-check.py` checks the rules vectors against python-chess and the published perft counts
(`vectors/README.md`). `scripts/referee-vectors.py` writes `vectors/referee-v3.1.json` from the same
rules (`scripts/readme_rules.py`) and the Games of `vectors/games.json`, and fails when a chosen input
does not show what its name says; `--check`, run by CI, fails when the file is not what it writes.

## History

These files began in yarosz/light-chess, in `protocol/` and `docs/protocol.md`. The history of
`protocol/` came with them (`git subtree split`); the history of `protocol.md` before this
repository is in light-chess.

## Licence

MIT (LICENSE), except the word list (CC BY 4.0). `rules/chess.js` came from chessfax/relay, where it
was under AGPL-3.0-or-later; its author relicensed it here under MIT. See NOTICE.
