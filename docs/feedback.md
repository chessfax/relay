# Beta feedback

Chess for the Light Phone III lets a player with the beta switch on send Beta feedback from Home:
a message, shown with the app version and the beta features before it is sent. The Relay keeps it
for the owner to read, for 90 days, then deletes it (decision log PV78).

**This is not a protocol route.** It belongs to this Relay and to Chess, is not in chessfax/protocol,
has no request major of its own and may change or go away without a new protocol version. Another
client should not send to it.

## The request

```
POST /v3/feedback
Content-Type: application/json

{"message": "The bar cuts off FIND GAME.", "version": "0.7.7", "features": ["fax-numbers"]}
```

| Field      | What it holds                                                                                   |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `message`  | Text of 1 to 2,000 characters (UTF-16 code units, as Kotlin's and JavaScript's `length` count), not only spaces. |
| `version`  | The app's version: 1 to 24 letters, digits, `.`, `+` or `-`, starting with a letter or digit, such as `0.7.7` or `0.7.7-debug`. |
| `features` | The beta features that are on: a list of at most 8 names, each kebab case (`fax-numbers`), at most 32 characters, each named once. May be empty. |

There is no `v` and no other field. The body is at most 16,384 bytes, sent as
`Content-Type: application/json`: a browser must ask before it sends that type to another origin,
and the Relay never says yes, so no web page can send feedback through its visitors.

## The answers

| Status | When                                                                                 |
| ------ | ------------------------------------------------------------------------------------ |
| 204    | Stored. No body.                                                                     |
| 400 `bad_request` | The body is not JSON sent as `application/json`, not an object, a field is missing, of the wrong type or out of range (a message with a lone surrogate included), a field is unknown, or the URL has a query string. |
| 405 `method_not_allowed` | Not a POST.                                                                |
| 413 `body_too_large` | The body is over 16,384 bytes.                                           |
| 429 `rate_limited` | A limit below is spent. `Retry-After` says how many seconds until it resets: 60 for a per-minute limiter, the end of the UTC day for a budget. |

Errors use the protocol's error JSON: `{"error": {"code": "...", "message": "..."}}`.

## The limits

Each request first passes two per-minute limiters, like every other limited route, counted before
the body is read: 2 a minute per address (an IPv4 address, or an IPv6 /64) and 20 a minute per IPv6
/48 (`FEEDBACK_LIMITER`, `FEEDBACK_WIDE_LIMITER`). A message that is then stored also counts against
these budgets, kept in the database by UTC day:

| Budget       | Who          | How many in a UTC day |
| ------------ | ------------ | --------------------- |
| `client-day` | an address   | 6                     |
| `wide-day`   | an IPv6 /48  | 30                    |
| `relay-day`  | everyone     | 500                   |

There is no hourly budget: its row would name the hour a message arrived. `relay-day` bounds what a
flood can store: a row is at most about 6 KB, so 500 a day for 90 days is under 300 MB. It is also a
lever: about 84 IPv4 addresses, or 17 IPv6 /48s, can spend it and stop everyone's feedback until the
day ends. Each refusal it causes writes the Analytics Engine event `feedback_relay_full`, so the
owner can see it happen. Requests checked at the same moment can all pass, so a budget can be
overshot by as many as were in flight together.

The address is never stored. The limiters and the budgets count under client keys, HMACs of the
grouped address under a key the AddressKey Durable Object holds only in memory and replaces each UTC
day (src/address-key.ts), as the Matchmaker's daily counts do. That key is also replaced when the
object is evicted, which starts a client's budgets again early: the per-minute limiters and
`relay-day` still hold.

## What is kept

One row per message in the `feedback` table of the D1 database `chessfax-feedback` (staging:
`chessfax-feedback-staging`), binding `FEEDBACK`:

| Column     | What                                                        |
| ---------- | ----------------------------------------------------------- |
| `id`       | A random UUID, so the stored order says nothing of the arrival order. |
| `day`      | The UTC day it arrived, such as `2026-12-08`. Not a time.   |
| `version`  | As sent.                                                    |
| `features` | As sent, as a JSON list.                                    |
| `message`  | As sent.                                                    |

Nothing else from the request is kept or logged: no address, User-Agent, Seat, Game id, key or
header. The request is counted in Analytics Engine like any other (route `feedback`, its status
class and error word, the client word), never with its body.

The `feedback_counts` table holds the day's budgets: day, budget, client key or `relay`, count.

## Deletion

The daily cron (00:05 UTC) deletes every message whose day is more than 90 days before the cron's
day, and every count of a day before it. A message that arrived on 2026-12-08 is deleted on
2027-03-09. Running it again deletes nothing more.

D1's Time Travel can restore the database to any minute of the last 7 days on Workers Free (30 on a
paid plan), so a deleted message can be read back by the account's owner for that long, and a
restore can show when within its day a message arrived.

## Reading it (the owner)

```sh
node scripts/read-feedback.mjs                     # production, newest day first
node scripts/read-feedback.mjs --env staging       # staging
node scripts/read-feedback.mjs --env local         # a local npm run dev
node scripts/read-feedback.mjs --since 2026-12-01  # from that UTC day on
node scripts/read-feedback.mjs --json              # the rows as JSON
```

It runs `wrangler d1 execute` under the Cloudflare login wrangler already has. The Worker serves no
way to read feedback.

## Deploying it

Once per environment, before the first deploy that carries this route (`create` fails harmlessly if
a deploy has already made the database: wrangler creates a missing one of the bound name; the
migration is the step that matters):

```sh
npx wrangler d1 create chessfax-feedback
npx wrangler d1 migrations apply chessfax-feedback --remote
# staging:
npx wrangler d1 create chessfax-feedback-staging
npx wrangler d1 migrations apply FEEDBACK --env staging --remote
```

wrangler.jsonc names the database, not its id: wrangler looks the id up by name in the account it is
logged in to. Until the migration is applied, the route answers 500. A later migration in `migrations/feedback` is applied the
same way, before the deploy that needs it. The daily check (`scripts/running-check.mjs`) compares the
`FEEDBACK` binding by name only, so it would not notice the binding pointed at another database.

The reader's output is text anyone could have written: it escapes control, bidi and zero-width
characters, but treat it as untrusted when handing it to another tool or an agent.
