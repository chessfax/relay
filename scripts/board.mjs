// A tiny board: just enough to write FEN's first four fields after each UCI Move, and hash them.
import { createHash } from "node:crypto";

export class Board {
  constructor() {
    const back = "rnbqkbnr";
    this.squares = Array.from({ length: 8 }, (_, rank) =>
      Array.from({ length: 8 }, (_, file) => {
        if (rank === 0) return back[file].toUpperCase();
        if (rank === 1) return "P";
        if (rank === 6) return "p";
        if (rank === 7) return back[file];
        return null;
      }),
    );
    this.white = true;
    this.castling = "KQkq";
    this.ep = "-";
  }

  static square(name) {
    return { file: name.charCodeAt(0) - 97, rank: Number(name[1]) - 1 };
  }

  at({ file, rank }) {
    return this.squares[rank]?.[file] ?? null;
  }

  apply(uci) {
    const from = Board.square(uci.slice(0, 2));
    const to = Board.square(uci.slice(2, 4));
    const piece = this.at(from);
    if (!piece) throw new Error(`no piece on ${uci.slice(0, 2)}`);
    const pawn = piece.toLowerCase() === "p";
    if (pawn && from.file !== to.file && !this.at(to)) this.squares[from.rank][to.file] = null;
    if (piece.toLowerCase() === "k" && Math.abs(to.file - from.file) === 2) {
      const [rookFrom, rookTo] = to.file === 6 ? [7, 5] : [0, 3];
      this.squares[from.rank][rookTo] = this.squares[from.rank][rookFrom];
      this.squares[from.rank][rookFrom] = null;
    }
    this.squares[to.rank][to.file] = uci[4] ? (this.white ? uci[4].toUpperCase() : uci[4]) : piece;
    this.squares[from.rank][from.file] = null;
    for (const [square, rights] of [["e1", "KQ"], ["h1", "K"], ["a1", "Q"], ["e8", "kq"], ["h8", "k"], ["a8", "q"]]) {
      if (uci.includes(square)) this.castling = [...this.castling].filter((r) => !rights.includes(r)).join("");
    }
    this.ep = "-";
    if (pawn && Math.abs(to.rank - from.rank) === 2) {
      const enemy = this.white ? "p" : "P";
      if ([to.file - 1, to.file + 1].some((file) => this.at({ file, rank: to.rank }) === enemy)) {
        this.ep = `${uci[0]}${(from.rank + to.rank) / 2 + 1}`;
      }
    }
    this.white = !this.white;
  }

  digest() {
    const rows = [];
    for (let rank = 7; rank >= 0; rank--) {
      let row = "";
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const piece = this.squares[rank][file];
        if (!piece) empty++;
        else {
          row += (empty || "") + piece;
          empty = 0;
        }
      }
      rows.push(row + (empty || ""));
    }
    const fen = `${rows.join("/")} ${this.white ? "w" : "b"} ${this.castling || "-"} ${this.ep}`;
    return createHash("sha256").update(fen).digest("hex");
  }
}
