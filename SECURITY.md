# Security

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this
repository. Don't open a public issue for security problems.

ChessFax is the relay at https://chessfax.com (and https://chess-relay.yarosz.com, the address Chess
0.6.x uses, which serves the same Worker). It carries Correspondence Games between two Seats over
HTTPS, with no names or accounts (ADR 0004, `protocol/protocol.md`), and publishes finished v2 Games
in the Public Log (ADR 0005). In scope: the Worker in `src/`, the public page in `public/`, the
protocol as this relay implements it, and anything that would let someone act as a Seat they do not
hold, change a Game's Game Events or the Public Log, or learn more about a player than
`docs/privacy.md` says.

A client's own code is reported to its own repository: Chess for the Light Phone III at
https://github.com/yarosz/light-chess.
