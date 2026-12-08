// The Workers Cache API in front of the Public Log reads of v3 ("The Public Log (v3)"): a repeated read
// of a sealed day, an entry or a search costs no Durable Object request.

import type { Community } from "./community";
import { respond } from "./game";
import type { Reply } from "./protocol";
import { sha256Hex } from "./secrets";

/** What a read asked for, after parsing: never `v` or an unknown field, so neither can skip the cache. */
export type LogRead =
  | { kind: "day"; day: string }
  | { kind: "entry"; day: string; h: string }
  | { kind: "find"; code?: { lo: number; hi: number }; open?: string[]; before?: string };

/** JSON with every object's keys sorted and no whitespace. */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (typeof x === "object" && x !== null) {
    const entries = Object.entries(x).filter(([, v]) => v !== undefined);
    return `{${entries
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(x);
}

/** `https://log-cache.invalid/<kind>/<sha256 of the canonical JSON of the community and the parsed fields>`. */
export async function cacheKey(community: Community, { kind, ...fields }: LogRead): Promise<string> {
  return `https://log-cache.invalid/${kind}/${await sha256Hex(canonical({ community, ...fields }))}`;
}

/**
 * The answer to [read], from the cache or from [compute]. Only a 200 is stored, with
 * `Cache-Control: max-age=300`; the client's copy carries no Cache-Control, so no browser or proxy keeps it.
 */
export async function cachedLogRead(community: Community, read: LogRead, compute: () => Promise<Reply>): Promise<Response> {
  const key = new Request(await cacheKey(community, read));
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return respond({ status: 200, body: await hit.json() });
  const reply = await compute();
  if (reply.status === 200) {
    try {
      await cache.put(key, respond(reply, { "Cache-Control": "max-age=300" }));
    } catch {
      // Not stored: the next read computes it again.
    }
  }
  return respond(reply);
}
