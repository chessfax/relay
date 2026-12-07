// The one-use ticket that opens /v3/live ("The live socket (v3)"): base64url(nonce || AES-256-GCM(key,
// nonce, gameId || seatHash || expiresAt, aad)), 100 bytes as 134 characters. The key is 32 random bytes
// that live only in the memory of the AddressKey instance "live-ticket" (src/address-key.ts); so does the
// list of the nonces already opened, each kept until its ticket expires.

export const TICKET_TTL_MS = 60_000;
/** 133 characters, then a last one whose 4 spare bits are zero. */
export const TICKET = /^[A-Za-z0-9_-]{133}[AQgw]$/;
const AAD = new TextEncoder().encode("chessfax.v3 live ticket");
const HEX64 = /^[0-9a-f]{64}$/;

export interface LiveTicketClaims {
  gameId: string;
  seatHash: string;
  expiresAt: number;
}

const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
const bytesHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export class TicketKeeper {
  private readonly key = crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) as Promise<CryptoKey>;
  /** The nonce of each ticket opened, until its ticket expires. */
  private readonly used = new Map<string, number>();

  async seal(gameId: string, seatHash: string, now: number): Promise<{ ticket: string; expiresAt: number }> {
    if (!HEX64.test(gameId) || !HEX64.test(seatHash)) throw new Error("a ticket names a Game id and a seat hash, 64 hex each");
    const expiresAt = now + TICKET_TTL_MS;
    const plain = new Uint8Array(72);
    plain.set(hexBytes(gameId), 0);
    plain.set(hexBytes(seatHash), 32);
    new DataView(plain.buffer).setBigUint64(64, BigInt(expiresAt));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: AAD }, await this.key, plain));
    const out = new Uint8Array(12 + sealed.length);
    out.set(nonce);
    out.set(sealed, 12);
    return { ticket: toBase64Url(out), expiresAt };
  }

  /** The ticket's claims, or null if it is malformed, forged, made under another key, expired or used. */
  async open(ticket: string, now: number): Promise<LiveTicketClaims | null> {
    if (!TICKET.test(ticket)) return null;
    const bytes = fromBase64Url(ticket);
    const nonce = bytes.slice(0, 12);
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: AAD }, await this.key, bytes.slice(12)));
    } catch {
      return null;
    }
    const expiresAt = Number(new DataView(plain.buffer).getBigUint64(64));
    for (const [n, until] of this.used) if (until <= now) this.used.delete(n);
    const id = bytesHex(nonce);
    if (now >= expiresAt || this.used.has(id)) return null;
    this.used.set(id, expiresAt);
    return { gameId: bytesHex(plain.slice(0, 32)), seatHash: bytesHex(plain.slice(32, 64)), expiresAt };
  }
}

/**
 * The ticket from a `Sec-WebSocket-Protocol` list of exactly `chessfax.v3` and `ticket.<ticket>`, in any
 * order, values split on "," and trimmed of spaces and tabs, compared as written; null for any other list.
 */
export function parseLiveProtocols(header: string | null): string | null {
  if (header === null) return null;
  const values = header.split(",").map((v) => v.replace(/^[ \t]+|[ \t]+$/g, ""));
  if (values.length !== 2 || !values.includes("chessfax.v3")) return null;
  const ticket = values.find((v) => v.startsWith("ticket."))?.slice("ticket.".length);
  return ticket !== undefined && TICKET.test(ticket) ? ticket : null;
}
