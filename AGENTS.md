# ChessFax relay

The relay at https://chessfax.com: a Cloudflare Worker that carries Correspondence Games between two
Seats and publishes finished Games in the Public Log. It holds no chess of its own (ADR 0002): since
protocol 3.1 it judges every append by calling a rules module per kind of Game (`src/rules/`, PV67),
and the chess module is chessfax/protocol's `rules/chess.js` (MIT, PV71), from the pinned
`protocol/` copy. Its clients
are Chess for the Light Phone III (yarosz/light-chess), the Playdate client and the web page it
serves.

- **Architecture decisions:** `docs/adr/` (0002, 0004 to 0007 came from light-chess; new ones start
  at 0008).
- **Settled rulings:** `docs/decision-log.md`. Cite its ids (PV42, W11) in PRs. New rulings start at
  PV60.
- **State and next work:** `LEDGER.md`. Read it before starting; update it before ending a session.
- **Domain language:** `CONTEXT.md`. Use its terms in code, page copy and docs.

## Layout

- `src/`: the Worker and its Durable Objects. `migrations/feedback/`: the tables of the FEEDBACK D1
  database (`src/feedback.ts`, docs/feedback.md). `src/rules/`: the referee's boundary (`index.ts`), one
  module per kind of Game (`chess.ts`, over `protocol/rules/chess.js`), and a synchronous SHA-256. The
  chess rules change only in chessfax/protocol, where they are held to the vectors and to random
  Games, and arrive with a new tag; `test/rules/` must pass. `src/notes/`: protocol 3.4's rating
  notes (PV74): the note secrets, the store of notes, and the three steps of opening a Ticket with a
  note; the note's bytes and Glicko-2 are `protocol/rating/note.js` and `glicko2.js`, never
  reimplemented here. `test/`: tests in workerd (`npm test`).
- `public/`: the public page at `/`, served as static assets. `public/chess.js` is a copy of
  `protocol/rules/chess.js` for the page; `scripts/protocol-check.sh` fails when they differ.
  `public/play/`: the web client at `/play`, hidden (PV60), on protocol v3; its rules beyond
  `chess.js` are in `public/play/rules.js`. `src/` never imports `public/`'s code.
- `protocol/`: a copy of chessfax/protocol at the tag in `PROTOCOL_VERSION`. Never edit it here:
  change chessfax/protocol, tag it, and copy the tag in. `scripts/protocol-check.sh` guards it.
- `scripts/`: `verify-log.mjs` (verifies the Public Log; the daily `log-witness` workflow runs it),
  `relay-smoke.mjs` (checks a deployed Relay), `read-feedback.mjs` (the owner's reader of Beta feedback, docs/feedback.md), `staging-access.mjs` (staging's Access headers), `relay-page-test.mjs` (the page's tests), `chrome-drive.mjs` (headless Chrome for the page's and the web client's tests),
  `relay-favicon.py`, `openings.mjs` (builds `public/openings.json` from the pinned Lichess opening
  list), `play-games.mjs` (`--web`: the web client plays one Seat), `note-play.mjs` (one rated Game
  against `npm run dev`), `relay-play-test.mjs` (the web client's tests),
  `relay-v3-check.mjs` (checks a v3 Relay on staging), `board.mjs`, `dev-config.mjs`, `protocol-check.sh`, `public-files-check.sh`,
  `bundle.mjs` (builds the bundle and prints its SHA-256), `deploy.mjs` (`npm run deploy`, the only
  way to deploy), `installs.mjs` (requests per client version per day from Analytics Engine),
  `running-check.mjs` (the daily check of what runs; the `running-check` workflow; its self-test
  replays the recorded API answers in `running-check-fixture.json`).

## Checks

`npm ci && npm run check` (typecheck, tests, dry-run bundles), `scripts/protocol-check.sh`,
`scripts/public-files-check.sh`, `node scripts/verify-log.mjs --self-test`, `node scripts/staging-access.mjs --self-test`, `node scripts/relay-page-test.mjs`,
`node scripts/relay-page-test.mjs --samples --check`, `node scripts/openings.mjs --check`, `python3 scripts/relay-favicon.py --check`,
`node scripts/bundle.mjs --self-test`, `node scripts/deploy.mjs --self-test`,
`node scripts/running-check.mjs --self-test`, `node scripts/installs.mjs --self-test`,
`node scripts/read-feedback.mjs --self-test`, `node scripts/relay-play-test.mjs`, and
`node scripts/play-games.mjs --web http://127.0.0.1:8787` against `npm run dev -- --port 8787 --ip 127.0.0.1`.
The `relay` workflow runs all of them on every pull request. Node 22 (`.node-version`).

## How changes land

Every change is a pull request with signed commits, squash merged after review. Production is
deployed by hand (README.md "Deploying"); never deploy from a session unless the owner asks. The
repository is public: no serials, hostnames, local paths or personal data.
