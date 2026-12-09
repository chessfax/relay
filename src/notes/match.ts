// POST /v3/match with a note ("Using a note once"): the store of notes holds the note, the Matchmaker
// opens the Ticket with the hold's token, and the store records the use with the answer. The three
// steps are separate calls so each can be retried: a try that finds the note held repeats the
// Matchmaker's step with the recorded body, on the community it was held for, which does nothing the
// second time, and finishes. The Matchmaker's answer for a token is final, so a note let go after a
// refusal is never also used by a Ticket opened with that token.

import { decode } from "../../protocol/rating/note.js";
import type { Community } from "../community";
import type { Matchmaker } from "../matchmaker";
import { bad, type Reply, type TimeControl } from "../protocol";
import type { Answer, NoteStore } from "./store";

export interface NotedMatch {
  v: string;
  timeControl: TimeControl;
  /** The community the request's URL names; a held request replays on the one it was held for. */
  community: Community;
  /** The Ticket's seat hash, hex. */
  seatHash: string;
  /** A note, or "new". */
  note: string;
}

/** [answer] byte for byte, as the store keeps it. */
export const sendAnswer = (answer: Answer, headers: Record<string, string> = {}): Response =>
  new Response(answer.text, { status: answer.status, headers: { "Content-Type": "application/json", ...headers } });

/**
 * A body's `note` at step 10 of the order of checks: absent, "new" where [allowNew], or a well-formed
 * note; anything else is `400 bad_request`. The key, signature and expiry are the store's.
 */
export function parseNote(value: unknown, allowNew: boolean): string | null {
  if (value === undefined) return null;
  if (value === "new" && allowNew) return "new";
  if (typeof value !== "string" || "error" in decode(value)) bad('"note" must be a note the Relay signed' + (allowNew ? ', or "new"' : ""));
  return value as string;
}

export async function matchWithNote(
  store: DurableObjectStub<NoteStore>,
  matchmakerOf: (c: Community) => DurableObjectStub<Matchmaker>,
  req: NotedMatch,
  source: string,
  now: number = Date.now(),
): Promise<Response> {
  const held = await store.hold(req.note, req.seatHash, { v: req.v, timeControl: req.timeControl, community: req.community }, now);
  if (held.kind !== "held") return sendAnswer(held.answer);
  const { body } = held.hold;
  // A Reply's body is unknown, which the RPC types can't carry: the Matchmaker's own type, restated.
  const step = (await matchmakerOf(body.community).enterNoted(body.v, req.seatHash, body.timeControl, source, held.hold)) as unknown as { opened: boolean; reply: Reply };
  if (!step.opened) {
    await store.release(req.note, req.seatHash, held.hold.token);
    const status = step.reply.status;
    return sendAnswer({ status, text: JSON.stringify(step.reply.body) }, status === 429 ? { "Retry-After": "60" } : {});
  }
  return sendAnswer(await store.finish(req.note, req.seatHash, step.reply.body as Record<string, unknown>));
}
