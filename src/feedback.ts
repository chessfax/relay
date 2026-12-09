// Beta feedback (docs/feedback.md, decision log PV78): a player's message, kept in the FEEDBACK D1
// database for the owner to read with scripts/read-feedback.mjs, and deleted after 90 days. Not a
// protocol route. A row holds the message, the version, the beta features and the UTC day it
// arrived; nothing else from the request is kept, and the address reaches only the rate limits'
// client keys, as for every other limited route.

import { clientKeys } from "./address-key";
import { respond } from "./game";
import { recordEvent } from "./analytics";
import { body, limited } from "./http";
import { utcDay } from "./log";
import { DAY_MS, bad, fail } from "./protocol";

export const MAX_MESSAGE = 2_000;
export const MAX_FEATURES = 8;
/** Room for MAX_MESSAGE characters each sent as a `\uXXXX` escape, and the other fields. */
export const MAX_FEEDBACK_BYTES = 16_384;
export const KEPT_DAYS = 90;

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,23}$/;
const FEATURE = /^(?=.{1,32}$)[a-z0-9]+(-[a-z0-9]+)*$/;
const FIELDS: ReadonlySet<string> = new Set(["message", "version", "features"]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface Feedback {
  message: string;
  version: string;
  features: string[];
}

export function parseFeedback(raw: unknown): Feedback {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("The body must be a JSON object");
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !FIELDS.has(k));
  if (unknown.length) bad(`Unknown field "${unknown[0]}"; send only "message", "version" and "features"`);
  const { message, version, features } = o;
  if (typeof message !== "string" || !message.trim() || message.length > MAX_MESSAGE || LONE_SURROGATE.test(message)) {
    bad(`"message" is text of 1 to ${MAX_MESSAGE} characters, not only spaces`);
  }
  if (typeof version !== "string" || !VERSION.test(version)) bad('"version" is the app\'s version, such as "0.7.7"');
  if (!Array.isArray(features) || features.length > MAX_FEATURES) bad(`"features" is a list of at most ${MAX_FEATURES} names`);
  const names = features as unknown[];
  if (!names.every((f): f is string => typeof f === "string" && FEATURE.test(f))) {
    bad('Each of "features" is a short kebab-case name, such as "fax-numbers"');
  }
  if (new Set(names).size !== names.length) bad('"features" names each feature once');
  return { message: message as string, version: version as string, features: names as string[] };
}

interface Budget {
  name: string;
  sender: (keys: { client: string; wide: string }) => string;
  limit: number;
}

/**
 * What one sender may store in a UTC day, past the per-minute limiters: an address (L1) a few, its
 * IPv6 /48 (L5) more, and the whole Relay at most `relay-day`, which bounds what a flood can store
 * (a row is at most about 6 KB: 500 a day for 90 days is under 300 MB). Day budgets only: an hourly
 * one would store the hour a message arrived in its row's name.
 */
export const BUDGETS: readonly Budget[] = [
  { name: "client-day", sender: (k) => k.client, limit: 6 },
  { name: "wide-day", sender: (k) => k.wide, limit: 30 },
  { name: "relay-day", sender: () => "relay", limit: 500 },
];

/** POST /v3/feedback: 204 once stored. Counted before the body is read, like every limited route. */
export async function postFeedback(request: Request, env: Env, now: number = Date.now()): Promise<Response> {
  const keys = await clientKeys(request, env);
  const refused = await limited(keys, env.FEEDBACK_LIMITER, env.FEEDBACK_WIDE_LIMITER, "feedback messages");
  if (refused) return refused;
  // A browser sends a cross-origin POST of another type without asking first; this one it must ask
  // about, and the Relay never says yes, so no web page can spend these budgets for its visitors.
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    bad("Send the body as Content-Type: application/json");
  }
  const feedback = parseFeedback(await body(request, MAX_FEEDBACK_BYTES));
  const day = utcDay(now);
  const rows = BUDGETS.map((b) => ({ budget: b, name: b.name, sender: b.sender(keys) }));
  const counts = await env.FEEDBACK.batch<{ n: number }>(
    rows.map((r) => env.FEEDBACK.prepare("SELECT n FROM feedback_counts WHERE day = ? AND budget = ? AND sender = ?").bind(day, r.name, r.sender)),
  );
  const spent = rows.filter((r, i) => (counts[i]?.results[0]?.n ?? 0) >= r.budget.limit);
  if (spent.length) {
    if (spent.some((r) => r.name === "relay-day")) recordEvent(env, "feedback_relay_full");
    const wait = Math.ceil((DAY_MS - (now % DAY_MS)) / 1000);
    return respond(fail("rate_limited", "Too much feedback for now; try again tomorrow"), { "Retry-After": String(wait) });
  }
  // One transaction: the message and its counts are stored together or not at all. Requests checked
  // at once can all pass, so a budget can be overshot by as many as were in flight together.
  await env.FEEDBACK.batch([
    env.FEEDBACK.prepare("INSERT INTO feedback (id, day, version, features, message) VALUES (?, ?, ?, ?, ?)").bind(
      crypto.randomUUID(),
      day,
      feedback.version,
      JSON.stringify(feedback.features),
      feedback.message,
    ),
    ...rows.map((r) =>
      env.FEEDBACK.prepare(
        "INSERT INTO feedback_counts (day, budget, sender, n) VALUES (?, ?, ?, 1) ON CONFLICT (day, budget, sender) DO UPDATE SET n = n + 1",
      ).bind(day, r.name, r.sender),
    ),
  ]);
  return new Response(null, { status: 204 });
}

/**
 * The daily cron: deletes feedback that arrived more than KEPT_DAYS days before [now]'s day, and
 * every count of a day before it. Running it again deletes nothing more.
 */
export async function purgeFeedback(env: Env, now: number): Promise<void> {
  await env.FEEDBACK.batch([
    env.FEEDBACK.prepare("DELETE FROM feedback WHERE day < ?").bind(utcDay(now - KEPT_DAYS * DAY_MS)),
    env.FEEDBACK.prepare("DELETE FROM feedback_counts WHERE day < ?").bind(utcDay(now)),
  ]);
}
