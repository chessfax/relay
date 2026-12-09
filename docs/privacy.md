# ChessFax privacy

What ChessFax, the relay at https://chessfax.com, does with what it receives. It covers every
client. Approved by the maintainer. Last revised on 2026-12-08, to say what another player looking
for an opponent can see of your wait. Revised again on 2026-12-09 for Beta feedback (approved by the
maintainer on 2026-12-09). Revised on 2026-12-08 for fax numbers and on 2026-12-09 for ratings
(approved by the maintainer on 2026-12-09).
What Chess for the Light Phone III does on the phone (Puzzles, Games against the computer, what it
stores) is in yarosz/light-chess `docs/privacy.md`.

**Online Games are public.** ChessFax will publish every finished online Game that has at least one
move, as early as the day after it ends, in a public log. A fingerprint of each day of the log is
also recorded on GitHub. Games started with protocol 1 (for example, with Chess for the Light Phone III 0.6.2 or older) are
never published,
even if you finish them on a newer version. A log entry shows:

- the moves and the result;
- the time control;
- which day of the Game each move was made (day 1, day 4, and so on);
- a scrambled form of the Game's ID, so either player can find their Game.

It never shows names, times of day, or which phones played. A Game appears in the log the day after
it ends, or up to 3 days later if a player ran out of time, so the log shows roughly when it was
played. Your opponent knows the moves and can find your Game in the log, and so can anyone they
tell. If you want a Game no one else can see, play a Puzzle, the computer, or a real board.

**How online Games work.** Online Games pass through a server, the relay, that the developer runs on
Cloudflare (this repository). The service is called ChessFax, at https://chessfax.com
(earlier versions of Chess for the Light Phone III use https://chess-relay.yarosz.com, the same relay).

- For each Game, the relay stores the moves and other actions (draw offers, resigning, claims), the
  time control, the time it received each one, which side each phone plays, and, after a rematch, a
  link to the next Game. It sends those times to both phones to run the clock, so your opponent's
  phone receives the time of each of your moves. The relay never publishes them.
- Each phone proves which side it plays with a secret only that phone holds. The relay keeps only a
  scrambled (hashed) copy. A rematch offer's one-time join code is kept unscrambled in the old Game
  until that Game is deleted.
- You can give your opponent a name in your ChessFax client, like "Morphy". It is saved only on your
  device and is
  never sent to the relay or to your opponent.
- Invite codes work once and expire after 48 hours.
- The relay deletes each Game 30 days after the last move or other action in it, and an unused invite
  48 hours after it was made. Deleting a Game doesn't take it out of the log.
- While both phones have the same Game open, the relay tells each phone that the other has it open.
  It keeps no record of this.
- While you look for an opponent, another player looking at a different speed can see that someone
  has waited longer at yours. By checking again and again, they can tell roughly when your wait began
  and when it ended. They never learn who you are or anything else about you.
- The relay keeps no request logs. Cloudflare's logging for the relay (Workers Logs, Logpush and
  Tail) is turned off.
- The relay may count totals about how it is used, such as how many Games finished each day, to check
  that it works. A total never includes an IP address, a Game or a side, and totals are kept for 3
  months.
- When your ChessFax client checks several online Games at once, as Chess for the Light Phone III
  does, it asks about up to five of them in one request,
  so the relay sees that those Games are on the same phone. The relay does not store this.
- Cloudflare's storage keeps a history from which the relay's data can be restored as it was at any
  moment in the last 30 days. Data the relay deletes can be restored for 30 days after it is
  deleted.

**Your IP address.** This section is about online Games only. Puzzles and Games against the computer
never contact the relay, so no server receives your address from them. Like any server, the relay
receives your phone's IP address with every request.

- When you create a Game, enter a code, or look for an opponent (**Find an opponent**), the relay
  uses your address to limit how often that can be done. It first scrambles the address with a
  secret key. The key is random, is kept only in the relay's memory, is never written to storage,
  and is replaced at the latest at the end of each day (UTC). Once the key is replaced, nobody,
  including the developer, can turn a scrambled address back into your address.
- The scrambled address is the key of a one-minute counter. For an IPv6 address, the relay scrambles
  the group the address belongs to (its /64 and its /48), not the whole address.
- Find an opponent also counts how many requests come from each scrambled address in one day, to see
  whether one source sends most of them. The relay deletes these counts after it has written the
  day's total, shortly after midnight UTC. The total has no address in it.
- With each request, Cloudflare also passes the relay an approximate location worked out from your
  address, such as the country and city. The relay does not read it or store it.
- The relay uses your address for nothing else and stores it nowhere.

**Fax numbers.**

- Two players who agree to exchange fax numbers can then invite each other with no code. To set this up,
  each client sends a public key through the Game where they met. The relay keeps the two keys until
  both clients confirm they have them, then deletes them. The secret the two clients work out from the
  keys never reaches the relay, and the relay can't learn it from what passes through it.
- A later invite between the two waits at an address worked out from that secret. The relay stores it
  as an ordinary invite and deletes it like any invite, linked neither to the Game where they met nor
  to their other invites.
- On its regular checks, a client asks for its fax numbers' invites from its IP address. The relay
  keeps no record of those requests. If it did, it could match them up.

**Beta feedback.**

- A Chess player who has turned on beta features, which are off unless they do, can send the developer a message. The relay keeps the message,
  the Chess version, the beta features turned on, and the day it arrived, for 90 days, then deletes it.
- About the sender, the relay keeps nothing else: no address, no Game, no fax number. Like every
  request, the message is rate-limited with the scrambled address described above, kept for a day.
- Only the developer reads the messages.

**Ratings.**

- Every Game from Find an opponent is rated, and a player can't turn this off. With no account to keep it in, the player's client
  carries the rating in a **rating note**, a small record the relay signs so no one can change it.
  The rating note holds the rating and how sure it is, the number of rated Games, how many
  were lost on time after a refused move or by leaving, the day it was made, a random number, and a
  code for each of up to five open Games or searches, which only the relay can read. The relay keeps
  no account, and nothing that ties a player's rated Games together.
- When a rated Game ends, the relay keeps its result, scrambled and locked, until the client collects
  it into the player's rating note, soon after the Game ends and at the latest 30 days after.
  Otherwise the relay deletes the result 211 days after the Game ended, because by then no rating
  note that could take it is still valid.
- To make sure each rating note is used once, the relay keeps a scrambled form of every rating note
  it has taken, with the answer it gave, until 181 days after the day on that note.
- By their times, someone watching the relay's storage as it changes could link a collected result to
  the request that collected it, and so to the player's next rating note, as the record of requests
  already can.
- Nobody, not even the relay, can restore a lost rating note: the player starts again at 1500. A player
  could raise a rating by playing rated Games against themselves. The relay doesn't prevent this, and
  doesn't try to tell who is playing.

**What Cloudflare keeps.** The relay runs on Cloudflare, which carries every request to it.

- Cloudflare keeps a record of the requests to chessfax.com and chess-relay.yarosz.com (the address
  Chess for the Light Phone III 0.6.x uses). What it shows is below. The developer can see it in
  Cloudflare's dashboard, and looks at it only to investigate abuse of the relay or a fault in it.
  If that changes, this statement will say so first.
- Cloudflare also blocks an IP address that sends more than 60 requests in 10 seconds, and it
  records the IP address of each request it blocks. Cloudflare's documentation gives at least 31
  days for that record too.
- Cloudflare carries the traffic and handles IP addresses under its own privacy policy.

**What Cloudflare's record of requests shows.** Cloudflare, which hosts ChessFax, keeps a record of
requests, its default analytics record, for at least 31 days (its documentation says "at least 31
days" for HTTP request analytics on every plan). The record is sampled: when there are many
requests it keeps a share of them. For a request from a client that speaks protocol v3, that
record holds no Game id, Invite Code, join token, fax-number invite id, Log Day, Entry Hash, Log code
or seat secret. This keeps those ids out of the record, not away from Cloudflare: Cloudflare
carries every request and can read it in transit. The record still holds:

- your address and the time of the request, to the second;
- the kind of request (for example "an append"), from its fixed path;
- the status of the answer, and the size of the request and of the answer;
- your user agent, which tells which kind of client you use;
- for a sync, roughly how many Games it carried, from the size of the answer;
- for the live connection, when it opened and how long it stayed open;
- for a read of one whole day of the Public Log, which day, from the size of the answer;
- for a check of one Game in the Public Log, roughly how long that Game was, from the size of the
  answer, since the entry holds its Moves;
- for a search of the Public Log, roughly how many Games it found and how long they were, from the
  size of the answer;
- for an old link to the public page with `?q=` or `?code=`, the code in that link;
- while your Opponent's phone still uses protocol 1 or 2 (a version of Chess that does not speak protocol 3), your
  Opponent's requests, which name the Game, and whose times alternate with yours.

Two addresses that act on the same Game within seconds of each other can also be linked by their
times alone.

Nothing is sold or used for ads or tracking. The relay's code is open source in this repository.

## For players in the EU and the UK

If you are in the EU or the UK, data protection law (the GDPR) gives you the right to know the
following.

- **Who is responsible.** Nicolas Yarosz, who runs the relay and develops Chess for the Light Phone III. To ask about
  your data privately, write to privacy@chessfax.com, which Cloudflare forwards to the developer.
  For anything else, open an issue at https://github.com/chessfax/relay/issues.
- **What is used, and why.** Your IP address, to deliver online Games and to limit abuse of the
  relay. The legal basis is legitimate interest (GDPR Article 6(1)(f)). The interest is keeping the
  relay working for everyone: without a limit, one sender could fill it with Games, invite guesses
  or opponent requests.
- **Who receives it.** Cloudflare, Inc., which hosts the relay and processes the data for the
  developer.
- **Transfer to the United States.** Cloudflare is a US company. Its [Data Processing
  Addendum](https://www.cloudflare.com/cloudflare-customer-dpa/) relies on the EU-U.S. Data Privacy
  Framework, and on the EU Standard Contractual Clauses if its certification lapses.
- **How long it is kept.** The relay keeps the scrambled address for at most one day. Cloudflare
  keeps its request record and its record of blocked requests for at least 31 days, by its
  documentation.
- **Your rights.** You have the right to see your data, to have it corrected or erased, and to
  object to its use. You can also complain to your data protection authority. The relay holds
  nothing that identifies you, so the developer usually has nothing to hand over or erase. The
  developer knows of no way to delete Cloudflare's record.
- **The public log** publishes moves and results without names, so on its own it does not identify a
  player. Your opponent, who knows which Game was yours, can find it.
- **On your device.** Your ChessFax client stores the secret of each Seat on your device (Chess for
  the Light Phone III keeps it on the phone). A Game can't be played online without it, so a client
  does not ask for consent to store it.

Questions: open an issue at https://github.com/chessfax/relay/issues. To report a security
problem, use the private reporting form on this repository's Security tab.
