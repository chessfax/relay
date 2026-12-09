// The rating note of protocol v3.4 "The note": its bytes, its signature and its Game tokens.
// MIT licence. No imports: it runs on WebCrypto (`crypto.subtle`), in a Worker, a browser or Node 22.

export const VERSION = 1;
export const MAX_OPEN = 5;
export const DOMAIN = "chessfax-note-3.4";
export const LIMITS = Object.freeze({
  rating: [10000, 400000],
  deviation: [3000, 35000],
  volatility: [1, 100000],
});
const HEAD = 39;
const SIG = 64;
const ascii = (s) => new TextEncoder().encode(s);

export function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Unpadded base64url to bytes, or null when [text] is not the canonical encoding of any bytes. */
export function unb64u(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return b64u(bytes) === text ? bytes : null;
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};

const compare = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

/** Days since 1970-01-01 (UTC) of a `YYYY-MM-DD` date, and back. */
export const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / 86400000;
export const dayDate = (n) => new Date(n * 86400000).toISOString().slice(0, 10);

const RANGES = Object.freeze({ ...LIMITS, kid: [1, 255], games: [0, 4294967295], conduct: [0, 65535] });

/** The first rule [note] breaks, or null. The same rules for a note read and a note about to be signed. */
function broken(note) {
  for (const [field, [lo, hi]] of Object.entries(RANGES)) {
    if (!Number.isInteger(note[field]) || note[field] < lo || note[field] > hi) return `${field} out of range`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(note.day) || !Number.isInteger(dayNumber(note.day)) || dayNumber(note.day) > 65535) return "day is not a date";
  if (!(note.id instanceof Uint8Array) || note.id.length !== 16) return "id is not 16 bytes";
  if (note.open.length > MAX_OPEN) return "more than 5 open Games";
  for (const t of note.open) if (!(t instanceof Uint8Array) || t.length !== 16) return "a token is not 16 bytes";
  return null;
}

/**
 * The body of [note]: { kid, rating, deviation, volatility, games, conduct, day (YYYY-MM-DD),
 * id (16 bytes), open (0 to 5 tokens of 16 bytes) }. Tokens are written in ascending byte order.
 * Throws on a note that decode would refuse.
 */
export function encodeBody(note) {
  const why = broken(note);
  if (why) throw new Error(`not a note: ${why}`);
  const open = [...note.open].sort(compare);
  for (let i = 1; i < open.length; i++) if (compare(open[i - 1], open[i]) === 0) throw new Error("not a note: the same token twice");
  const body = new Uint8Array(HEAD + 16 * open.length);
  const view = new DataView(body.buffer);
  view.setUint8(0, VERSION);
  view.setUint8(1, note.kid);
  view.setUint32(2, note.rating);
  view.setUint32(6, note.deviation);
  view.setUint32(10, note.volatility);
  view.setUint32(14, note.games);
  view.setUint16(18, note.conduct);
  view.setUint16(20, dayNumber(note.day));
  body.set(note.id, 22);
  view.setUint8(38, open.length);
  open.forEach((t, i) => body.set(t, HEAD + 16 * i));
  return body;
}

/** The bytes Ed25519 signs: the domain, a zero byte, the body. The domain is never sent. */
export const signedBytes = (body) => concat(ascii(DOMAIN), new Uint8Array([0]), body);

/**
 * Reads a note's text into { body, signature, note }, or gives { error } naming the first rule it
 * breaks. Checks the form only: the signature, the key and the expiry are the caller's.
 */
export function decode(text) {
  const raw = unb64u(text);
  if (!raw) return { error: "not canonical unpadded base64url" };
  if (raw.length < HEAD + SIG) return { error: "too short" };
  const body = raw.subarray(0, raw.length - SIG);
  const view = new DataView(body.buffer, body.byteOffset, body.length);
  if (view.getUint8(0) !== VERSION) return { error: "unknown version" };
  const n = view.getUint8(38);
  if (n > MAX_OPEN) return { error: "more than 5 open Games" };
  if (body.length !== HEAD + 16 * n) return { error: "length does not match the open count" };
  const note = {
    kid: view.getUint8(1),
    rating: view.getUint32(2),
    deviation: view.getUint32(6),
    volatility: view.getUint32(10),
    games: view.getUint32(14),
    conduct: view.getUint16(18),
    day: dayDate(view.getUint16(20)),
    id: body.slice(22, 38),
    open: Array.from({ length: n }, (_, i) => body.slice(HEAD + 16 * i, HEAD + 16 * (i + 1))),
  };
  const why = broken(note);
  if (why) return { error: why };
  for (let i = 1; i < n; i++) if (compare(note.open[i - 1], note.open[i]) >= 0) return { error: "open tokens not in ascending order" };
  return { body, signature: raw.slice(raw.length - SIG), note };
}

/** The note's text: the body and its Ed25519 signature under [privateKey] (a WebCrypto key). */
export async function sign(note, privateKey) {
  const body = encodeBody(note);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, signedBytes(body)));
  return b64u(concat(body, signature));
}

/** Whether [decoded] (from decode) is signed by [publicKey], 32 raw bytes. */
export async function verify(decoded, publicKey) {
  const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, decoded.signature, signedBytes(decoded.body));
}

async function hmac(key, ...parts) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, concat(...parts)));
}

/**
 * The token of the Game a Ticket opens: HMAC-SHA256 under the Relay's token key [key] of the label,
 * the Ticket's seat hash (32 bytes) and the moment it was opened ([openedAt], milliseconds, 8 bytes
 * big-endian), first 16 bytes. Only the Relay computes it; a Ticket opened again with the same seat
 * secret gets another token.
 */
export async function token(key, seatHash, openedAt) {
  const at = new Uint8Array(8);
  new DataView(at.buffer).setBigUint64(0, BigInt(openedAt));
  return (await hmac(key, ascii(`${DOMAIN}/open`), seatHash, at)).slice(0, 16);
}
