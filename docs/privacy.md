# ChessFax privacy

What ChessFax, the relay at https://chessfax.com, does with what it receives. It covers every
client. The text below is the statement approved by the maintainer on 2026-12-04 and revised on
2026-12-06, moved here unchanged from yarosz/light-chess `docs/privacy.md` except for where things
are. What Chess for the Light Phone III does on the phone (Puzzles, Games against the computer, what
it stores) is in that repository's `docs/privacy.md`.

**Online Games are public.** Chess will publish every finished online Game that has at least one
move, as early as the day after it ends, in a public log. A fingerprint of each day of the log is
also recorded on GitHub. Games started with Chess 0.6.2 or older (protocol 1) are never published,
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
(earlier versions of Chess use https://chess-relay.yarosz.com, the same relay).

- For each Game, the relay stores the moves and other actions (draw offers, resigning, claims), the
  time control, the time it received each one, which side each phone plays, and, after a rematch, a
  link to the next Game. It sends those times to both phones to run the clock, so your opponent's
  phone receives the time of each of your moves. The relay never publishes them.
- Each phone proves which side it plays with a secret only that phone holds. The relay keeps only a
  scrambled (hashed) copy. A rematch offer's one-time join code is kept unscrambled in the old Game
  until that Game is deleted.
- You can give your opponent a name in Chess, like "Dad". It is saved only on your phone and is never
  sent to the relay or to your opponent.
- Invite codes work once and expire after 48 hours.
- The relay deletes each Game 30 days after the last move or other action in it, and an unused invite
  48 hours after it was made. Deleting a Game doesn't take it out of the log.
- While both phones have the same Game open, the relay tells each phone that the other has it open.
  It keeps no record of this.
- The relay keeps no request logs. When you create a Game or enter a code, it uses your IP address as
  the key of a one-minute counter that limits how often that can be done, and writes it nowhere else.
  Cloudflare carries the traffic and handles IP addresses under its own privacy policy.
- The relay may count totals about how it is used, such as how many Games finished each day, to check
  that it works. A total never includes an IP address, a Game or a side, and totals are kept for 3
  months.

Nothing is sold or used for ads or tracking. The relay's code is open source in this repository.

Questions: open an issue at https://github.com/chessfax/relay/issues. To report a security problem,
use the private reporting form on this repository's Security tab.
