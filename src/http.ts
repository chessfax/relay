// What every route handler, legacy or v3, reads from a request: the body, the bearer, a rate limit and
// the Game it names. Each failure is a ProtocolError, which the Worker turns into the answer.

import type { CorrespondenceGame } from "./game";
import { respond } from "./game";
import { GAME_ID, MAX_BODY_BYTES, ProtocolError, TOKEN, fail, type Reply } from "./protocol";
import { sha256Hex } from "./secrets";

/**
 * The JSON body, at most MAX_BODY_BYTES (R5). Content-Length is checked first, and the bytes are
 * counted as they are read, because a chunked body has no Content-Length.
 */
export async function body(request: Request): Promise<unknown> {
  const tooLarge = () => new ProtocolError(fail("body_too_large", `A request body is at most ${MAX_BODY_BYTES} bytes`));
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ProtocolError(fail("bad_request", "The body must be JSON"));
  }
}

export function gameStub(env: Env, gameId: string): DurableObjectStub<CorrespondenceGame> {
  const notFound = new ProtocolError(fail("game_not_found", "No such Game"));
  if (!GAME_ID.test(gameId)) throw notFound;
  try {
    return env.GAME.get(env.GAME.idFromString(gameId));
  } catch {
    throw notFound;
  }
}

export async function bearerHash(request: Request): Promise<string> {
  const secret = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!secret) throw new ProtocolError(fail("bad_seat_secret", "Send the seat secret as Authorization: Bearer <secret>"));
  return sha256Hex(secret);
}

/** A Ticket's bearer: the seat secret the phone chose, 43 base64url characters, hashed. */
export async function ticketHash(request: Request): Promise<string> {
  const secret = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!secret || !TOKEN.test(secret)) {
    throw new ProtocolError(fail("bad_seat_secret", "Send the Ticket's seat secret as Authorization: Bearer <secret>"));
  }
  return sha256Hex(secret);
}

/** Adds the secrets (known only here, never stored) to a successful Durable Object reply. */
export function withSecrets(reply: Reply, secrets: Record<string, string>): Response {
  if (reply.status >= 300) return respond(reply);
  return respond({ status: reply.status, body: { ...(reply.body as object), ...secrets } });
}

/**
 * Counts one request against [perClient] under its client key (L1), then against [wide] under its
 * wide key (L5), both from clientKeys, so a limiter never sees an address. Null when both let it
 * go on, else the `429 rate_limited` reply, with Retry-After set to the limiters' 60-second period.
 * The narrow limit goes first, so a request it refuses is not also charged to the /48: one busy /64
 * spends at most its own 10 of its /48's 100 a minute.
 */
export async function limited(
  keys: { client: string; wide: string },
  perClient: RateLimit,
  wide: RateLimit,
  what: string,
): Promise<Response | null> {
  const passed = (await perClient.limit({ key: keys.client })).success && (await wide.limit({ key: keys.wide })).success;
  if (passed) return null;
  return respond(fail("rate_limited", `Too many ${what}; wait a minute`), { "Retry-After": "60" });
}
