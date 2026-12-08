// The referee's boundary (ADR 0002 as amended, protocol.md "v3.1"): the Relay judges each append by
// calling the rules module of the Game's kind of Game, and holds no rules of its own. A module's state
// is opaque text the Relay stores with the Game and hands back on the next append. Another kind of
// Game is one more module here.

import { chess } from "./chess";

export type RefusalCode = "illegal_move" | "wrong_result" | "wrong_hash";

/** What a module sees of an append: its kind, who sent it, and the chess-free fields it states. */
export interface Judged {
  kind: string;
  side: "white" | "black";
  uci?: string;
  end?: boolean;
  result?: string;
  hash: string;
}

export type Verdict = { ok: true; state: string } | { ok: false; code: RefusalCode; extra: Record<string, unknown> };

export interface RulesModule {
  /** The state of a new Game. */
  start(): string;
  /** [entry] judged against [state], the state after the Game's entries so far. Throws on a state it cannot read. */
  judge(state: string, entry: Judged): Verdict;
  /** The Result if the side to move in [state] runs out of time (the time rule). Throws on a state it cannot read. */
  timeResult(state: string): string;
}

export const RULES = { chess } as const satisfies Record<string, RulesModule>;

export type GameKind = keyof typeof RULES;

/** Every Game the Relay carries is chess; a Game of another kind would name its kind when created. */
export const DEFAULT_KIND: GameKind = "chess";

export const isGameKind = (kind: string): kind is GameKind => Object.hasOwn(RULES, kind);
