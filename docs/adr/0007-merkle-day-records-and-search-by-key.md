# Merkle day records, a restarted log, and search by key

Amends ADR 0005 (the Public Log) and docs/protocol.md "The Public Log". Decision log PV47.

## Context

The Public Log seals each UTC day as a day record that lists every Entry Hash of the day, and the
day's Fingerprint is the SHA-256 of that record (ADR 0005, PV25). Two things do not scale:

- **Checking one Game needs its whole day.** To show that one entry is in a sealed day, a reader
  must download every Entry Hash of that day (64 hex characters each) to rebuild the Fingerprint.
  At 30,000 Games a day that is about 2 MB; at 300,000, about 20 MB.
- **Search reads the whole log.** The page downloads every sealed day and scans every entry
  (PV39, PV45, PV46). Measured: about 0.1 s per search at 100,000 Games, but at 1,000,000 Games a
  9 s first search and 1.6 GB of browser memory.

The owner wants search across any number of days and Games, and asked how large the log can grow
before a lookup feels slow. Two advisors (an Opus and a Fable agent, 2026-12-06) were asked
independently; both concluded that the cost of a lookup can be made independent of the log's size,
and that the day record's flat list is the decision that gets harder to change with time.

On 2026-12-06 the log has two sealed days (2026-12-04 and 2026-12-05), both with 0 entries, both
witnessed on the `log-witness` branch. No Game has entered it.

## Decision

### 1. A day's Fingerprint covers a Merkle root, not a list

A day record becomes:

```
{"day":"2026-12-07","prev":"<fingerprint of the day before>","count":2,"root":"<hex>"}
```

- `count` is the number of entries in the day, redacted ones included.
- `root` is the Merkle Tree Hash of the day's Entry Hashes in ascending order, as RFC 6962
  (Certificate Transparency) section 2.1 defines it, with SHA-256:
  - leaf: `SHA-256(0x00 || h)`, where `h` is the Entry Hash's 32 bytes (not its hex);
  - node: `SHA-256(0x01 || left || right)`;
  - for n > 1 entries, the left subtree holds the first k entries, k the largest power of two
    smaller than n; the right subtree holds the rest. No entry is duplicated.
  - an empty day's root is `SHA-256` of no bytes:
    `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- The Fingerprint is `sha256hex` of the canonical record, as before, and `prev` chains the days as
  before.

An **inclusion proof** for one entry is the RFC 6962 section 2.1.1 audit path: the sibling hashes
from the entry's leaf up to the root, about log2(count) of them (20 at a million entries a day,
about 640 bytes). From an entry, its position, the day's `count` and the path, anyone recomputes
`root`, then the Fingerprint, without the rest of the day.

`GET /v2/log/{day}/{h}` returns one entry of a sealed day with its position `i`, its audit path
and the day's `prev`, `count`, `root` and `fingerprint`: a link to one Game that proves itself.

RFC 6962's rules are used unchanged so that its published test vectors and existing libraries
check our implementation, and because its split rule (no duplicated last leaf) avoids the
duplicate-leaf ambiguity of Bitcoin's tree.

Redaction is unchanged: it deletes an entry's fields and keeps `h`, so `root` and every
Fingerprint still verify.

### 2. The log starts again, in the new format

Rather than carry two day-record formats forever, the log restarts:

- The `PublicLog` Durable Object for the Commons moves to a new name, `log-2` (docs: community.ts
  `NAMES`). Its first day is written by the first heartbeat after the deploy, as today (PV31), so
  the restarted log's first day is the deploy's UTC day and its first `prev` is 64 `0` characters.
- The old log (Durable Object `log`) is retired: never served, never sealed again. It holds no
  entries. Its two witnessed days stay on the `log-witness` branch as history.
- No witness file is overwritten. The old log seals day D only at 00:05 UTC on D+1, so if the
  deploy happens on day D, the old log never seals D, and the restarted log's first day is D or
  later, after every witnessed day.
- A Game that finished before the deploy and has not yet been acknowledged by the old log retries
  from its alarm (PV24) and lands in the restarted log. On 2026-12-06 no such Game exists.

This is possible only while the log is empty. Once a Game has entered the log, the log is
permanent (ADR 0005) and a format change must instead start at a cutover day.

### 3. Search is a lookup by key, served by the Relay

The Relay keeps two keys beside each entry, both derived from the entry alone, so anyone can
rebuild them from the log:

- `code`: the Log code number `n` (PV39): the first 40 bits of `game`, mod 1296^3.
- `open`: the entry's first 8 plies in UCI, joined by single spaces (fewer if the Game is
  shorter).

Both are columns of the `PublicLog`'s SQLite table with an index each. One endpoint answers both
searches, over sealed days only:

```
GET /v2/find?code=<lo>-<hi>[&before=<cursor>]
GET /v2/find?open=<uci prefix>[&open=<uci prefix>...][&before=<cursor>]
```

- **Log code prefixes are ranges.** The EFF short word list 1 is sorted in byte order, so the
  words that start with any typed text are one contiguous run of word numbers, and a typed start
  ("t", "tint", "tint ca") is one range [`lo`, `hi`) of code numbers. The page computes the range
  from the list; the Relay never sees words.
- **First Moves are UCI prefixes.** The Relay knows no chess (ADR 0002), so the page turns the
  typed SAN into UCI by playing it from the start position. A half-typed last Move ("e4 e5 N")
  gives several prefixes (`e2e4 e7e5 g1f3`, `e2e4 e7e5 b1c3`); the request carries each, at most
  20. A prefix longer than 8 plies is answered from its first 8 plies and narrowed by the page.
- A lookup returns the number of matching entries and the newest 50, each with its day, its
  position in the day, its inclusion proof and the entry as `/v2/log/{day}` serves it, plus the
  `prev`, `count` and `root` of each day named:

  ```json
  { "through": "2026-12-08", "count": 812, "rows": [ { "day": "…", "i": 3, "proof": ["…"], "entry": { "h": "…" } } ],
    "days": { "2026-12-08": { "prev": "…", "count": 9, "root": "…" } }, "next": "<cursor>" }
  ```

  `next` pages to older matches. `through` is the latest sealed day searched.
- **The page trusts no row it has not checked.** For each row it rebuilds the entry's `h`, checks
  the proof against the day's `root`, and checks that the day's Fingerprint is the one in
  `/v2/log`, whose chain the page checks from `prev`, `count` and `root` alone. A row that fails
  is not shown, and the page says how many failed. The index can therefore not invent a Game. It
  could leave one out; Check (the full audit of every day) and any reader's rebuild of the keys
  catch that.
- When an answer is complete (`count` at most the rows returned), later
  keystrokes that narrow the same search filter it in the browser, with no request.
- `/v2/log` gains each day's `prev` and `root`, so the chain is checked without any entries.
- The samples (`?sample`) answer the same queries from their own data in the browser, through the
  same code path, so they keep working with no Relay.

Answers send `Cache-Control: public, max-age=300`, like the log endpoints. They are not marked
immutable, because redaction changes them.

### 4. What "instant" means here

The thresholds used: about 0.1 s feels instantaneous and 1 s keeps the flow of thought (Miller
1968; Card, Robertson and Mackinlay 1991; Nielsen 1993); Interaction to Next Paint is "good" at
200 ms or less (web.dev). People type about one character every 230 ms on a desktop and 330 ms on
a phone (Dhakal et al. 2018; Palin et al. 2019), so a result that lands before the next keystroke
reads as live. The typed character itself never waits on the network.

A lookup is one request of a few kilobytes whatever the log's size, so the time per keystroke
depends on the network, not on the number of Games: estimated 20-50 ms on a desktop and 70-150 ms
on 4G when the answer is in Cloudflare's cache, 120-300 ms on 4G when it is not. Local narrowing
answers most keystrokes after the first with no request.

### 5. Growth path (not built now)

Estimates from the advisors, to be checked against Cloudflare's limits when reached:

| Games | What runs out | Then |
|---|---|---|
| about 500 a day (estimate: about 2 SHA-256 calls and 2 stored rows per entry at sealing; the hashing alone measured at about 15 ms per 1,000 entries in Node; to be measured in workerd) | Workers Free: 10 ms CPU per invocation, so the seal of one day can exceed it | Workers Paid (30 s by default), or sealing in parts over several alarms |
| about 1 million in all | Workers Free: 1 GB per SQLite Durable Object, 100,000 requests a day | Workers Paid |
| about 10 million | one Durable Object's 10 GB | entries and keys move to R2, in segments built after each seal; `/v2/find` stays the same |
| about 100 million and more | building the keys at seal time inside one Durable Object | a separate build job (Workflows or Queues), sharded by code range and opening |

Log codes stop being unique as the log grows: two Games are likely to share one from about 55,000
Games on (the birthday bound on 1296^3), and at 1 billion about 37% of Games share theirs. A full
code already lists every match (PV39).

## Considered Options

- **Keep the flat list and add search files.** Search would scale, but checking one result would
  still need its whole day. Rejected: the proof size is what lets a phone check a result.
- **Merkle root from a cutover day, old days kept.** Every verifier would carry both formats
  forever, for two empty days. Rejected while the log is empty.
- **Static index files, one per prefix** (the Fable advisor's design: `/v2/index/c/tin`,
  `/v2/index/m/e2e4e7e5`, each naming its children by hash). It proves completeness, not only
  inclusion, but publishes a file layout that is hard to change and needs rebuilding many files per
  seal. Rejected for now; `/v2/find` can be served from such files later without changing its
  answers.
- **Hash the search keys into the Fingerprint.** It would freeze the key format into the seal, and
  redaction must be able to remove keys. Rejected; the keys are derived and anyone can rebuild them.
- **Keep searching in the browser.** Works to about 100,000 Games (PV46), not past it.

## Consequences

- Protocol v2's log section changes: the day record, `/v2/log` (each day gains `prev` and `root`),
  a new `/v2/log/{day}/{h}` that returns one entry with its proof, and `/v2/find`. The phone does
  not read the log, so no phone release is needed.
- `scripts/verify-log.mjs`, the page's Check and the witness workflow verify Merkle roots.
- The page no longer downloads every day to search. Check still downloads every day: it is the
  full audit.
- The first log's two empty days are no longer served. Their witness files remain.
- The Relay stores every level of each sealed day's tree (about 2 x count hashes), so a proof is
  about log2(count) reads and costs no hashing per request.
- Deploying the restart, in this order:
  1. Check that the old log holds no entries: every day in its `GET /v2/log` index has `count` 0,
     and Analytics Engine has no `game_ended` event since its first day (2026-12-04 00:00 UTC), on
     production (staging's are test Games). If production has any, stop: the restart would drop them,
     sealed or not, and the log is permanent (ADR 0005). Check again right before the production deploy; a Game that ends in
     between is the one window this accepts.
  2. Merging deploys nothing. Deploy staging, then production (a signed `relay-v*` tag on main, or
     `wrangler deploy` from the maintainer's Mac, relay/README.md "Deploying"), with no 01:00 UTC
     witness run between the merge and the production deploy: the witness workflow runs main's
     `verify-log.mjs` against production, and against a Relay still serving the old day records it
     would fail, a false alarm.
