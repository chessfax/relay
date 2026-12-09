// What the web client needs from the rules beyond ../chess.js, built only on its exports. ../chess.js is
// a byte copy of chessfax/protocol's rules/chess.js, the rules the Relay's referee runs (PV71), and
// scripts/protocol-check.sh refuses any change to it here, so the web client's additions live in this
// file.

import { endOf, positionKey, replay, squareName } from "../chess.js";

/** A Move written in UCI: e2e4, e7e8q, e1g1. */
export const uciOf = (move) => squareName(move.from) + squareName(move.to) + move.promo;

/**
 * The Move [uci] played on [pos] by chess.js's strict reader: { pos, from, to, san }, or null when it is
 * not a legal Move there.
 */
export function playUci(pos, uci) {
  const step = replay([uci], pos);
  return step.error ? null : step.plies[1];
}

/** The Position's digest, as entries carry it in `hash`: SHA-256, lowercase hex, of its position key. */
export async function digest(pos) {
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(positionKey(pos)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * How the Game stands after a Move to [pos], whose key is the last of [keys], the keys of every
 * Position so far: chess.js's endOf, with the third occurrence of a Position as a repetition.
 */
export function endAfter(pos, keys) {
  const last = keys.at(-1);
  return endOf(pos, keys.filter((k) => k === last).length >= 3);
}

/** The Result on the wire of the end [end] reached with [pos] to move: the mover wins a checkmate, else a draw. */
export const endResult = (end, pos) => (end === "checkmate" ? (pos.white ? "0-1" : "1-0") : "1/2-1/2");
