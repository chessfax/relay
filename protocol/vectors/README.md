# Test vectors

Every client of the protocol runs these files in its own tests. The rules files hold the chess rules
the protocol depends on: two phones of one Game must agree exactly on every legal Move, its SAN, the
digest after it and the Result. A rules core that fails any case can strike a legal Move or freeze a
Game as out of sync.

| File | What it holds |
|---|---|
| `digest.json` | FENs, their canonical FEN and their digest. |
| `perft.json` | Perft counts: the number of Move sequences of each depth from a Position. |
| `moves.json` | Every legal Move of a Position with its SAN, and the Position's canonical FEN and digest. |
| `results.json` | The Result of a Position as the start of a Game, and the Result if the side to move runs out of time. |
| `games.json` | Whole Games: Game Events, the SAN, canonical FEN and digest after each Move, and the Result. |
| `refusals.json` | What the rules refuse: Game Events, stated Results and FENs. |
| `manifest.json` | The format number, and each rules file's number of cases and SHA-256. |
| `log-entry.json`, `log-code.json` | The Public Log and Log codes; see `protocol.md`. |

These files belong to no protocol major: v2 and any later major use the same rules.

## Where the values come from

The expected values in the rules files (`perft.json`, `moves.json`, `results.json`, `games.json` and
`refusals.json`) are generated, not written by hand. The generator is `ConformanceVectors.kt` in
[yarosz/light-chess](https://github.com/yarosz/light-chess), under
`tool/src/test/kotlin/com/yarosz/chess/rules/`. It holds the chosen inputs: FENs, Game Events, and
the Moves of the random Games, which are frozen in
`tool/src/test/resources/conformance/random-games.txt`. It asks that repository's rules core, the
reference, for every value. It also writes `manifest.json`. To write the files again, run this in a
light-chess checkout:

```sh
scripts/conformance-vectors.sh <chessfax/protocol checkout>
```

The generator fails when a chosen input does not show what its name says. A case named "stalemate"
is a stalemate, a "double check" has two checkers, "castling through an attacked square" has that
square attacked, and a Game named for a draw by repetition ends in one.

### What is checked independently

`scripts/cross-check.py` checks the rules files against sources other than the reference. CI runs it
on every change.

| Value | Checked against |
|---|---|
| Legal Moves, SAN, canonical FEN and digest | python-chess. |
| Checkmate, stalemate, threefold repetition, and the halfmove clock behind the 50-move rule | python-chess. |
| Perft counts up to 250,000 | python-chess. |
| The deepest perft counts | The published counts: chessprogramming.org "Perft Results" and the TalkChess perft list. |
| Insufficient material, the order of the Result rules, the time rule, resignation, draw offers, and the strict Move reader | A second implementation in `cross-check.py`, written from this README. python-chess has none of these rules, or has a different insufficient-material rule. Where python-chess's rule would give another Result, the script prints a known difference. |
| FEN refusals | python-chess, except for three FENs it reads: "five fields", "a castling right written twice" and "a fullmove number of 0". These three rest on the reference alone, and the script lists them. |

The time rule lives outside the page's `chess.js` (chessfax/relay), which has no clock. A referee
that uses `chess.js` needs the time rule from somewhere else.

## Common rules

Each rules file is one JSON object with `about` (a sentence) and `cases` (an array). Every case has a
`name`, which describes the case and is unique in its file.

- A **FEN** has six fields. Every FEN in these files that a client is asked to read is valid.
  `refusals.json` holds FENs a reader must refuse.
- A **Move** is written in UCI: the from square, the to square, and a lower-case promotion letter
  (`e2e4`, `e7e8q`). Castling is the king's two-square step (`e1g1`, `e1c1`, `e8g8`, `e8c8`). A Move
  written as the king onto its own rook (`e1h1`) is refused.
- A **Game Event** is a Move, written as its UCI string, or one of these objects:

  | Object | Meaning |
  |---|---|
  | `{ "kind": "resign", "side": "white" }` | That side resigns. Either side may resign at any time. |
  | `{ "kind": "drawOffer", "side": "white" }` | That side offers a draw. Refused while an offer is open. |
  | `{ "kind": "drawAccept", "side": "black" }` | That side accepts the other side's open offer. The Game is a draw by agreement. |
  | `{ "kind": "drawDecline", "side": "black" }` | That side refuses the other side's open offer. Play goes on. |
  | `{ "kind": "outOfTime", "side": "black" }` | That side runs out of time. Only the side to move can run out. |

  A Move by the side that did not make the open offer also refuses it. A Move by the side that made
  the offer leaves it open. Every Game Event is refused once the Game has a Result.
- **SAN** is standard algebraic notation as the rules core writes it: a piece letter for every piece
  but a pawn; `x` for a capture, en passant included; `=Q` for a promotion; `O-O` and `O-O-O`; a
  suffix of `+` for check or `#` for checkmate, castling and promotions included. When two pieces of
  one kind can reach the same square, the from file tells them apart if it differs, else the from
  rank, else the from square. Only legal Moves count as rivals, so a pinned piece is no rival. SAN
  carries no `!` or `?`.
- The **canonical FEN** keeps the en passant square only when an en passant capture is legal, and
  writes castling rights in `KQkq` order. The **digest** is SHA-256, lowercase hex, of the first four
  fields of the canonical FEN joined by single spaces (`protocol.md`).
- A **Result** is `null` while the Game goes on, or an object:

  ```json
  { "result": "1-0", "reason": "checkmate" }
  ```

  `result` is `"1-0"`, `"0-1"` or `"1/2-1/2"`, as on the wire. `reason` is one of `checkmate`,
  `stalemate`, `insufficientMaterial`, `repetition`, `fiftyMoveRule`, `time`, `resignation` or
  `agreement`.

## The Result rules

The rules core applies these rules after every Move, and to the start Position of a Game. They are
automatic: no player claims them. The first rule that holds gives the Result.

1. **Checkmate.** The side to move has no legal Move and is in check. The other side wins.
2. **Stalemate.** The side to move has no legal Move and is not in check. A draw.
3. **Insufficient material.** No pawn, rook or queen is on the board, and either there is at most one
   knight or bishop in all, or every piece but the kings is a bishop and every bishop stands on squares
   of one colour. Both sides' pieces count together, so king and knight against king and knight is not
   a draw. A draw.
4. **Repetition.** The Position after this Move has occurred three times in the Game, counting the
   start Position. Two Positions are the same when the first four fields of their canonical FEN are
   equal: the board, the side to move, the castling rights and the en passant square. So an en
   passant square with no legal capture does not make a Position differ, and the side to move and
   lost castling rights do. A draw.
5. **The 50-move rule.** The halfmove clock is 100 or more. A draw.

The order matters. Checkmate on the Move that brings the halfmove clock to 100 is checkmate. A
stalemate with only a king and bishop left is a stalemate. A third occurrence on the Move that brings
the halfmove clock to 100 is a repetition.

**Time.** When the side to move runs out of time, the other side wins with `reason` `time`. If the
other side has only its king left, the Game is a draw with `reason` `insufficientMaterial` instead.
Only a lone king draws: a king and knight, or a king and pawn, still win on time.

**Resignation and agreement.** A resignation gives the other side the win with `reason`
`resignation`. An accepted draw offer gives a draw with `reason` `agreement`.

## perft.json

```json
{ "name": "the start Position", "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "counts": [20, 400, 8902, 197281, 4865609] }
```

`counts[i]` is the number of distinct sequences of `i + 1` legal Moves from `fen`. Every count is
below 2^31, so a client with 32-bit integers can hold it. Perft counts every leaf, a checkmate or a
draw included: the Result rules do not stop it.

## moves.json

```json
{ "name": "...", "fen": "...", "canonicalFen": "...", "digest": "...",
  "moves": { "b1a3": "Na3", "b1c3": "Nc3", "e1g1": "O-O" } }
```

`moves` maps every legal Move of `fen`, and only those, to its SAN. Its keys are in ascending order;
the order of a client's own Move list does not matter. A checkmate or stalemate has `"moves": {}`.

## results.json

```json
{ "name": "...", "fen": "...", "result": null,
  "sideToMoveRunsOut": { "result": "0-1", "reason": "time" } }
```

`result` is the Result of a Game that starts at `fen`. Repetition cannot occur here; `games.json`
covers it. When `result` is `null`, `sideToMoveRunsOut` is the Result if the side to move runs out of
time at once; otherwise it is absent.

## games.json

```json
{ "name": "the shortest checkmate", "moves": ["f2f3", "e7e5", "g2g4", "d8h4"],
  "san": ["f3", "e5", "g4", "Qh4#"], "fens": ["...", "...", "...", "..."],
  "digests": ["...", "...", "...", "..."], "result": { "result": "0-1", "reason": "checkmate" } }
```

A Game starts at `start`, a FEN, or at the start Position when `start` is absent. Its Game Events
are `events` when present, else `moves`; `moves` is always the Game's Moves alone, in order. Apply the
Game Events in order. Each is accepted, and the Game has no Result before its last Game Event.

`san[i]`, `fens[i]` and `digests[i]` are the SAN of `moves[i]`, and the canonical FEN and digest of
the Position after it: one each per Move. `result` is the Result after the last Game Event.

Some Games are random: each Move was chosen uniformly from the legal Moves with a seeded generator,
until the Game had a Result. The Moves are frozen, so the vectors do not change when the reference
generates Moves in another order.

## refusals.json

Each case has one of three shapes:

```json
{ "name": "a Move by the side not to move", "events": ["e2e4"], "refused": "d2d4" }
{ "name": "checkmate stated where there is none", "events": ["e2e4", "e7e5"],
  "claimed": { "result": "1-0", "reason": "checkmate" }, "result": null }
{ "name": "two white kings", "fen": "4k3/8/8/8/8/8/8/3KK3 w - - 0 1" }
```

- **`refused`.** Apply `events` from `start` (as in `games.json`); each is accepted. Then the Game
  Event `refused` is refused, and the Game is unchanged. Refused Moves include Moves outside the legal
  set, Moves by the side not to move, malformed Move text, castling written as the king onto its rook,
  and any Move after a Result. Refused Game Events include each kind after each kind of Result, and
  draw answers with no open offer.
- **`claimed`.** Apply `events`; each is accepted. The rules give the Result `result`, so the stated
  Result `claimed` is false. A client refuses a `move` whose `end` or Result disagrees with its own.
- **`fen`.** A reader refuses this FEN.

### How strict a FEN reader is

A reader refuses a FEN when any of these holds:

- it does not have six fields separated by spaces;
- the board does not have eight ranks of eight squares, or holds a letter other than `pnbrqkPNBRQK`;
- a side does not have exactly one king;
- a pawn stands on the first or eighth rank;
- the side to move is not `w` or `b`;
- the castling field is not `-` or letters from `KQkq`, a letter appears twice, or a right has no king
  and rook on their home squares;
- the en passant field is not `-` or a square, or the square is not one a pawn of the side that just
  moved skipped over (on the sixth rank when White is to move, the third when Black is, empty, with
  that pawn in front of it);
- the halfmove clock is not a whole number of 0 or more, or the fullmove number is not a whole number
  of 1 or more;
- the side not to move is in check.

The reference reader is more lenient in two ways that no vector tests: it reads a FEN of four fields
(the digest's form) as halfmove 0 and fullmove 1, and it reads castling letters in any order. A client
may refuse both.

## manifest.json

```json
{ "about": "...", "format": 2,
  "files": { "perft.json": { "cases": 19, "sha256": "9beb81..." }, "...": {} } }
```

`format` changes when the shape of a rules file changes, so a runner written for another format
fails. `files` names every rules file with its number of cases and the SHA-256, lowercase hex, of
its bytes. A runner checks `format`, that `files` names exactly the files it expects, each file's
SHA-256 and number of cases, and that every case has its required fields, before it reads any case.
An empty, cut-short or edited file fails.

## How to run the vectors in a client

1. Read `manifest.json` and each rules file from the client's copy of this repository, and check them
   as `manifest.json` says.
2. Run every case. A runner does not sample.
3. For every case, compute each value with the client's own rules core.
4. Compare the values exactly: the Move set, every count, the canonical FEN, the digest and the
   Result. SAN is compared as exact text: `Nbd7` is not `N8d7`, and `h8=Q+` is not `h8=Q#`.

A runner that cannot compute a value (a page with no clock has no time rule, for example) reports
each such value as skipped, with the reason and the number of values it covers. The runner fails if
the reasons or the numbers change, so a new case the client cannot compute is noticed, not passed. It
never counts a skipped value as passed.

Do not change a vector to make a client pass: a disagreement is a bug in a client or in the reference,
and the fix goes there.
