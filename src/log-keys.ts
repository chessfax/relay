// The two search keys of a Log Entry (ADR 0007 section 3), each derived from the entry alone, and the
// body of a /v3/find that asks for them.

import { SPACE } from "../public/logcode.js";
import { bad } from "./protocol";

/** The entry's first 8 plies in UCI, joined by single spaces. */
export const openOf = (moves: readonly string[]): string => moves.slice(0, 8).join(" ");

const PLIES = /^[a-h][1-8][a-h][1-8][qrbn]?( [a-h][1-8][a-h][1-8][qrbn]?)*$/;
const CURSOR = /^(\d{4}-\d{2}-\d{2}):([0-9a-f]{64})$/;
export const FIND_PAGE = 50;
const MAX_PREFIXES = 20;

export interface FindQuery {
  by: { code: { lo: number; hi: number } } | { open: string[] };
  /** Rows strictly older than this `next` of an earlier answer. */
  before: { day: string; h: string } | null;
}

const isInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);

/** `code` ({ lo, hi }, 0 <= lo < hi <= 1296^3) or `open` (1 to 20 UCI prefixes, each cut to 8 plies), and an optional `before`. */
export function parseFind(o: Record<string, unknown>): FindQuery {
  if ((o.code === undefined) === (o.open === undefined)) bad('Send "code" or "open", not both');
  let by: FindQuery["by"];
  if (o.code !== undefined) {
    const c = o.code as Record<string, unknown> | null;
    const ok = typeof c === "object" && c !== null && isInt(c.lo) && isInt(c.hi) && 0 <= c.lo && c.lo < c.hi && c.hi <= SPACE;
    if (!ok) bad(`"code" is { "lo", "hi" }, whole numbers with 0 <= lo < hi <= ${SPACE}`);
    by = { code: { lo: c!.lo as number, hi: c!.hi as number } };
  } else {
    const open = o.open;
    const ok = Array.isArray(open) && open.length >= 1 && open.length <= MAX_PREFIXES && open.every((p) => typeof p === "string" && PLIES.test(p));
    if (!ok) bad(`"open" lists 1 to ${MAX_PREFIXES} openings, each UCI plies separated by single spaces`);
    by = { open: (open as string[]).map((p) => p.split(" ").slice(0, 8).join(" ")) };
  }
  let before: FindQuery["before"] = null;
  if (o.before !== undefined) {
    const m = typeof o.before === "string" ? CURSOR.exec(o.before) : null;
    if (!m) bad('"before" is the "next" of an earlier answer');
    before = { day: m![1]!, h: m![2]! };
  }
  return { by, before };
}
