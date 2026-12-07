// The keys the rate limits and the Matchmaker's daily counts use for a client: an HMAC-SHA256 of the
// client's grouped address (src/limits.ts), never the address itself.
//
// The HMAC key is 32 random bytes held by the AddressKey Durable Object in memory only. It never calls
// ctx.storage: Cloudflare can restore a SQLite-backed Durable Object's storage to any point in the
// last 30 days (point-in-time recovery), so a key written there, even if deleted, could be read back
// and used to test guessed addresses against stored counts. A key held only in memory is gone when
// the object is evicted. The key is replaced on the first call of each UTC day, and on eviction; both
// reset the 60-second limits early, at worst.
//
// A second instance, "live-ticket", holds the key of the /v3/live tickets the same way (src/live-ticket.ts),
// so a flood of tickets never touches the instance that keys the rate limits.

import { DurableObject } from "cloudflare:workers";
import { utcDay } from "./log";
import { clientKey, wideClientKey } from "./limits";
import { TicketKeeper } from "./live-ticket";

export class AddressKey extends DurableObject<Env> {
  private current: { day: string; key: Promise<CryptoKey> } | null = null;
  private tickets = new TicketKeeper();

  sealTicket(gameId: string, seatHash: string, now: number = Date.now()): Promise<{ ticket: string; expiresAt: number }> {
    return this.tickets.seal(gameId, seatHash, now);
  }

  openTicket(ticket: string, now: number = Date.now()) {
    return this.tickets.open(ticket, now);
  }

  /** The hex HMAC of each of [keys] under the key of [now]'s UTC day. */
  async scramble(keys: string[], now: number = Date.now()): Promise<string[]> {
    const day = utcDay(now);
    // Set before any await, so concurrent calls on a new day share one key.
    if (this.current?.day !== day) {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      this.current = { day, key: crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
    }
    const key = await this.current.key;
    const encoder = new TextEncoder();
    return Promise.all(
      keys.map(async (k) => {
        const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(k));
        return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
      }),
    );
  }
}

/** The one object; a single instance keeps every key in step, so a client is the same client everywhere. */
const addressKey = (env: Env) => env.ADDRESS_KEY.getByName("today");

/**
 * A request's client keys: [client] for the per-client limits and the Matchmaker's counts (L1), [wide]
 * for the wide limits (L5). The only reader of `CF-Connecting-IP` in the Relay.
 */
export async function clientKeys(request: Request, env: Env): Promise<{ client: string; wide: string }> {
  const address = request.headers.get("CF-Connecting-IP");
  const [client, wide] = await addressKey(env).scramble([clientKey(address), wideClientKey(address)]);
  return { client: client!, wide: wide! };
}

const liveTicketKey = (env: Env) => env.ADDRESS_KEY.getByName("live-ticket");

export const sealLiveTicket = (env: Env, gameId: string, seatHash: string) => liveTicketKey(env).sealTicket(gameId, seatHash);
export const openLiveTicket = (env: Env, ticket: string) => liveTicketKey(env).openTicket(ticket);
