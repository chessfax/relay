// The four Worker secrets of protocol v3.4's rating notes (README.md "Deploying", "The note secrets"),
// read once per isolate: the Ed25519 keys that sign notes, which of them the Relay accepts, the token
// key (tokens and the keyed hashes every table of notes is keyed by) and the seal secret (AES-256-GCM
// for every sealed value). None of them is ever written to a Durable Object's storage.

import { b64u, dayNumber, unb64u } from "../../protocol/rating/note.js";

/** PKCS #8 for an Ed25519 private key, before its 32-byte seed (RFC 8410). */
const PKCS8_ED25519 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export interface NoteKey {
  kid: number;
  /** 32 raw bytes, as note.js `verify` takes them. */
  publicKey: Uint8Array;
  privateKey: CryptoKey;
  /** The last UTC day (days since 1970) its notes are accepted; null while it signs or has no end. */
  acceptedUntil: number | null;
}

/** The accepted keys, and the one that signs every new note. */
export interface Keyring {
  signing: NoteKey;
  accepted: ReadonlyMap<number, NoteKey>;
}

export interface NoteSecrets {
  keyring: Keyring;
  /** HMAC-SHA256 under the token key, for keyed hashes. */
  hmac: CryptoKey;
  /** The token key's raw bytes, for note.js `token`. */
  tokenKey: Uint8Array;
  seal: CryptoKey;
}

export interface KeySpec {
  kid: number;
  /** The 32-byte Ed25519 seed. */
  seed: Uint8Array;
  acceptedUntil: string | null;
}

const configError = (what: string): never => {
  throw new Error(`note secrets: ${what} (README.md "The note secrets")`);
};

function bytes32(text: unknown, name: string): Uint8Array {
  const raw = typeof text === "string" ? unb64u(text.trim()) : null;
  return raw && raw.length === 32 ? raw : configError(`${name} must be 32 bytes as 43 unpadded base64url characters`);
}

function jsonObject(text: string | undefined, name: string): Record<string, unknown> {
  if (!text) return configError(`${name} is not set`);
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  return configError(`${name} must be a JSON object`);
}

const kidOf = (key: string): number => (/^[1-9]\d{0,2}$/.test(key) && Number(key) <= 255 ? Number(key) : configError(`kid ${key} is not 1 to 255`));

/**
 * The keyring of [specs], signing with [signing]. Every key's public half is derived from its seed, so
 * the public list can never disagree with the keys that sign.
 */
export async function keyringFrom(specs: KeySpec[], signing: number): Promise<Keyring> {
  const accepted = new Map<number, NoteKey>();
  for (const spec of specs) {
    const pkcs8 = new Uint8Array(PKCS8_ED25519.length + 32);
    pkcs8.set(PKCS8_ED25519);
    pkcs8.set(spec.seed, PKCS8_ED25519.length);
    const privateKey = (await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"])) as CryptoKey;
    const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
    const until = spec.acceptedUntil === null ? null : dayNumber(spec.acceptedUntil);
    if (until !== null && !Number.isInteger(until)) configError(`kid ${spec.kid}'s acceptedUntil is not a YYYY-MM-DD date`);
    accepted.set(spec.kid, { kid: spec.kid, publicKey: unb64u(jwk.x!)!, privateKey, acceptedUntil: until });
  }
  const signer = accepted.get(signing) ?? configError(`the signing kid ${signing} is not accepted`);
  if (signer.acceptedUntil !== null) {
    configError(`the signing kid ${signing} (the highest accepted kid) has an acceptedUntil; add a new signing kid above it first, as null`);
  }
  return { signing: signer, accepted };
}

/**
 * NOTE_SIGNING_KEYS is a JSON object of kid to seed, NOTE_ACCEPTED_KIDS a JSON object of kid to the
 * last day its notes are accepted (`"YYYY-MM-DD"`), or null. The highest accepted kid signs.
 */
async function load(env: Env): Promise<NoteSecrets> {
  const seeds = jsonObject(env.NOTE_SIGNING_KEYS, "NOTE_SIGNING_KEYS");
  const accepted = jsonObject(env.NOTE_ACCEPTED_KIDS, "NOTE_ACCEPTED_KIDS");
  const specs: KeySpec[] = Object.entries(accepted).map(([key, until]) => {
    const kid = kidOf(key);
    if (until !== null && typeof until !== "string") configError(`kid ${kid}'s acceptedUntil must be a date or null`);
    return { kid, seed: bytes32(seeds[key], `the seed of kid ${kid}`), acceptedUntil: until as string | null };
  });
  if (!specs.length) configError("NOTE_ACCEPTED_KIDS names no key");
  const keyring = await keyringFrom(specs, Math.max(...specs.map((s) => s.kid)));
  const tokenKey = bytes32(env.NOTE_TOKEN_KEY, "NOTE_TOKEN_KEY");
  const hmac = await crypto.subtle.importKey("raw", tokenKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return { keyring, hmac, tokenKey, seal: await sealKeyOf(env) };
}

let cached: { raw: string; secrets: Promise<NoteSecrets> } | null = null;

/** The note secrets of [env], read once per isolate. Throws, failing the request, if one is missing or malformed. */
export function noteSecrets(env: Env): Promise<NoteSecrets> {
  const raw = JSON.stringify([env.NOTE_SIGNING_KEYS, env.NOTE_ACCEPTED_KIDS, env.NOTE_TOKEN_KEY, env.NOTE_SEAL_SECRET]);
  if (cached?.raw !== raw) {
    const secrets = load(env);
    cached = { raw, secrets };
    secrets.catch(() => {
      if (cached?.secrets === secrets) cached = null;
    });
  }
  return cached.secrets;
}

let sealCached: { raw: string; key: Promise<CryptoKey> } | null = null;

/** The AES-256-GCM key: HKDF-SHA256 of NOTE_SEAL_SECRET, so the secret itself never encrypts. */
function sealKeyOf(env: Env): Promise<CryptoKey> {
  const raw = env.NOTE_SEAL_SECRET ?? "";
  if (sealCached?.raw !== raw) {
    const key = (async () => {
      const ikm = await crypto.subtle.importKey("raw", bytes32(raw, "NOTE_SEAL_SECRET"), "HKDF", false, ["deriveKey"]);
      const info = new TextEncoder().encode("chessfax-note-3.4/seal");
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, ikm, { name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
    })();
    sealCached = { raw, key };
  }
  return sealCached.key;
}

const NONCE = 12;

/** [value] as JSON, encrypted under the seal key with a fresh random nonce; [label] names where it is kept. */
export async function seal(env: Env, label: string, value: unknown): Promise<ArrayBuffer> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const plain = new TextEncoder().encode(JSON.stringify(value));
  const additionalData = new TextEncoder().encode(label);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData }, await sealKeyOf(env), plain));
  const out = new Uint8Array(NONCE + cipher.length);
  out.set(nonce);
  out.set(cipher, NONCE);
  return out.buffer;
}

/** The value [sealed] holds; throws if it was not sealed under [label] with this key. */
export async function unseal<T>(env: Env, label: string, sealed: ArrayBuffer): Promise<T> {
  const all = new Uint8Array(sealed);
  const additionalData = new TextEncoder().encode(label);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, NONCE), additionalData }, await sealKeyOf(env), all.slice(NONCE));
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

/** A sealed value as text, for a JSON column (the Game's meta). */
export const sealText = async (env: Env, label: string, value: unknown): Promise<string> => b64u(new Uint8Array(await seal(env, label, value)));
export const unsealText = <T>(env: Env, label: string, text: string): Promise<T> => unseal<T>(env, label, unb64u(text)!.slice().buffer);

/** A keyed hash: HMAC-SHA256 under the token key of [label] and [parts]. Labels keep the uses of the key apart. */
export async function keyed(secrets: Pick<NoteSecrets, "hmac">, label: string, ...parts: Uint8Array[]): Promise<ArrayBuffer> {
  const head = new TextEncoder().encode(`chessfax-note-3.4/key/${label}\0`);
  const all = new Uint8Array(head.length + parts.reduce((n, p) => n + p.length, 0));
  all.set(head);
  let at = head.length;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return crypto.subtle.sign("HMAC", secrets.hmac, all);
}

/** The public list of `GET /v3/note/keys` on [day]: every accepted key, the signing key first. */
export function publicKeys(keyring: Keyring, day: number) {
  return [...keyring.accepted.values()]
    .filter((k) => isAccepted(k, day))
    .sort((a, b) => b.kid - a.kid)
    .map((k) => ({
      kid: k.kid,
      publicKey: b64u(k.publicKey),
      signs: k.kid === keyring.signing.kid,
      acceptedUntil: k.acceptedUntil === null ? null : new Date(k.acceptedUntil * 86_400_000).toISOString().slice(0, 10),
    }));
}

/** Whether [key]'s notes are accepted on [day]: through its acceptedUntil, then never. */
export const isAccepted = (key: NoteKey, day: number): boolean => key.acceptedUntil === null || day <= key.acceptedUntil;
