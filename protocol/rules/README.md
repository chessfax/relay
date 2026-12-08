# The rules in JavaScript

`chess.js` is the chess rules of `vectors/README.md` as one JavaScript module with no imports, under
the MIT licence. The relay at https://chessfax.com judges every Move with it (protocol v3.1, "What the
referee checks"), and its page replays the Public Log with it. A client may use it as it is. A client
that writes its own rules can test them against it with random Games.

It knows the chess and nothing else: no clock, no draw offers, no resignation, and no FEN reader.

## The module

A Position is a plain object: `{ board, white, castling, ep, halfmove }`. `board` is 64 strings, one
per square, with a1 = 0 and h8 = 63. Each string is `""` for an empty square or one letter for a
piece, upper case for White (`PNBRQK`) and lower case for Black. `white` is true when White is to move.
`castling` is the rights left, in `KQkq` order. `ep` is the en passant square, or -1. `halfmove` is the
halfmove clock. A Move is `{ from, to, promo }`, with `promo` `""` or a lower-case letter.

| Export | What it gives |
|---|---|
| `startPosition()` | The start Position. |
| `legalMoves(pos)` | Every legal Move of `pos`. |
| `playMove(pos, move)` | `{ pos, captured }`: the Position after `move`, which must be legal, and the piece it took. |
| `positionKey(pos)` | The first four fields of the canonical FEN. Its SHA-256 in lowercase hex is the digest, and two Positions repeat when their keys are equal. |
| `endOf(pos, repeated)` | How the Game stands at `pos` by the Result rules, in their order: `"checkmate"`, `"stalemate"`, `"insufficient"`, `"repetition"` (only when `repeated`, which the caller counts), `"fifty-move"`, or `null`. |
| `timeResult(pos)` | The Result on the wire (`"1-0"`, `"0-1"` or `"1/2-1/2"`) when the side to move runs out of time. A draw means the other side has only its king. |
| `replay(uci, start)` | Replays UCI Moves from `start` (the start Position if absent) with the strict Move reader. Gives `{ plies, error, end }`. Each ply has the Position after its Move, the SAN and `end`. `error` names the first Move that is not legal or comes after a Result. |
| `moveOfSan(pos, text)` | The legal Move whose SAN is `text`, check marks ignored. |
| `inCheck`, `attacked`, `squareName`, `squareOf`, `isWhite`, `kind` | Helpers the others use. |

`check-games.mjs` exports `readFen(fen)` (a six-field FEN as a Position), `wireResult(end, pos)` and
`wireTimeResult(pos)` (a Result as the vectors write it).

## Holding it to the vectors

In this repository, `node scripts/rules-vectors.mjs` checks `chess.js` against every rules vector it can
compute and lists what it cannot (Game Events other than Moves, FEN refusals). CI runs it.
`scripts/rules-mutations.mjs` plants 24 known bugs in a copy of `chess.js` and reports which ones
the vectors and the random Games catch. It is slow, so CI does not run it.

## Random Games

The vectors hold only the Positions someone wrote down. A rules book can still be wrong in a Position
nobody chose, and then a referee refuses an honest player's legal Move. So a second rules book plays
fresh random Games and writes each one down, and `check-games.mjs` replays them through `chess.js`.
Any disagreement fails the run.

```sh
<generator> | node rules/check-games.mjs
```

The generator writes one Game per line, as JSON:

```json
{ "by": "python-chess 1.11.2", "seed": "42", "game": 7, "start": "<FEN; absent for the start Position>",
  "moves": ["e2e4", "e7e5"],
  "plies": [{ "legal": "a2a3 a2a4 ...", "digest": "<hex>", "result": null,
              "onTime": { "result": "0-1", "reason": "time" } }, ...] }
```

`plies[i]` is the Position after `i` Moves, so `plies[0]` is the start and there is one more ply than
Moves. Each ply has these fields:

- `legal` holds its legal Moves in UCI, sorted and joined by single spaces.
- `digest` is its digest, and `halfmove` its halfmove clock.
- `result` is its Result by the Result rules, or `null`. Repetition counts every Position since the start.
- `onTime` is present only while `result` is `null`. It is the Result if the side to move runs out of
  time now.
- `san` is the SAN of `moves[i]`, the Move played from it. The last ply has none.

The Game stops at its Result or at the generator's limit of Moves. `check-games.mjs` compares every
field of every ply in order, then replays the whole Game through `replay()`, which must accept every
Move and end as the last ply does. `--expect <games>` fails a run that holds another number of Games,
so a generator that dies partway fails too. At the first disagreement it prints the seed, the Game's
number, what
differs and the shortest Game that shows it, then exits 1. With no disagreement it prints the Games and
Positions checked and the Games per second. A run with no Games fails.

A generator should lean toward the edge cases, because uniform random play rarely reaches them. Both
generators below follow the same plan:

- Half the Games start at the start Position. The rest start at a Position of `vectors/perft.json`,
  or of `vectors/results.json` with no Result.
- Each Move is picked at random with weights. Castling and en passant weigh 8, a promotion 4, a
  checking Move 3, a capture 2 and any other Move 1.
- In half of the Games, the mover undoes its own last Move when it can, with a chance of 0.5 or 0.9.
  This brings repetitions.
- A Game is cut off at 400 Moves.

Two generators exist:

- `scripts/random-games.py` in this repository uses python-chess and `scripts/readme_rules.py`. CI
  pipes 200 Games through `check-games.mjs` on every change. The `random-games` workflow runs 20,000
  Games nightly with a fresh seed.
- `RandomGameLines.kt` in [yarosz/light-chess](https://github.com/yarosz/light-chess) uses the Kotlin
  rules core. Its CI runs the same check from its copy of this directory.

A generator in another language only has to write the same lines.

### When a run disagrees

1. Rerun the generator with the printed seed and pass the shortest Game to both rules books to see
   which one is wrong. python-chess and the published perft counts settle the chess. `vectors/README.md`
   settles the Result order and the time rule.
2. Fix the rules book that is wrong.
3. Make the shortest Game a conformance vector. Add its Moves to the reference generator's chosen
   Games in yarosz/light-chess (`ConformanceVectors.kt`) and write the vectors again
   (`vectors/README.md` "Where the values come from"). The Position then stays tested after the seed
   is gone.

## Licence

MIT (`LICENSE`). The file began in chessfax/relay under AGPL-3.0-or-later. Its author relicensed it
here (`NOTICE`).
