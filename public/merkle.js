// A Log Day's Merkle root and inclusion proofs (ADR 0007, protocol/protocol.md "The Public Log"): the
// Merkle Tree Hash and audit paths of RFC 6962 section 2.1, with SHA-256, unchanged, so that its
// published test vectors check this code.
//
// One copy serves the page, the Worker (src/log.ts) and the Node scripts (scripts/verify-log.mjs,
// scripts/relay-page-test.mjs), so every reader builds the root the same way. It uses only WebCrypto,
// which browsers, workerd and Node 20 or later all have, and it is async because WebCrypto is.

/** The root of a day with no entries: SHA-256 of no bytes (RFC 6962 section 2.1). */
export const EMPTY_ROOT = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const HASH = /^[0-9a-f]{64}$/;
const LEAF = Uint8Array.of(0);
const NODE = Uint8Array.of(1);

/**
 * @param {string} hex 64 lowercase hex characters
 * @returns {Uint8Array}
 */
export function hexBytes(hex) {
  if (!HASH.test(hex)) throw new Error(`not a SHA-256 hash in lowercase hex: ${JSON.stringify(hex)}`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export const bytesHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * @param {Uint8Array[]} parts
 * @returns {Promise<Uint8Array>}
 */
async function sha256(...parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", all));
}

/**
 * The leaf hash of [data]: SHA-256(0x00 || data). An entry's leaf covers its Entry Hash's 32 bytes.
 * @param {Uint8Array} data
 */
export const leafHash = (data) => sha256(LEAF, data);

/**
 * @param {Uint8Array} left
 * @param {Uint8Array} right
 */
const nodeHash = (left, right) => sha256(NODE, left, right);

/**
 * The largest power of two smaller than [n], for n > 1: the size of the left subtree.
 * @param {number} n
 */
function split(n) {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/**
 * The Merkle Tree Hash of leaves [lo, hi) given their leaf hashes, hi > lo.
 * @param {Uint8Array[]} leaves
 * @param {number} lo
 * @param {number} hi
 * @returns {Promise<Uint8Array>}
 */
async function subtree(leaves, lo, hi) {
  if (hi - lo === 1) return /** @type {Uint8Array} */ (leaves[lo]);
  const k = split(hi - lo);
  const [left, right] = await Promise.all([subtree(leaves, lo, lo + k), subtree(leaves, lo + k, hi)]);
  return nodeHash(left, right);
}

/**
 * The Merkle Tree Hash over [leaves], already leaf-hashed (RFC 6962 section 2.1).
 * @param {Uint8Array[]} leaves
 * @returns {Promise<Uint8Array>}
 */
export async function treeHash(leaves) {
  return leaves.length ? subtree(leaves, 0, leaves.length) : sha256();
}

/**
 * The audit path of leaf [i] (0-based) among [leaves], already leaf-hashed: the sibling subtree
 * hashes from the leaf up to the root (RFC 6962 section 2.1.1).
 * @param {Uint8Array[]} leaves
 * @param {number} i
 * @returns {Promise<Uint8Array[]>}
 */
export async function treePath(leaves, i) {
  if (!Number.isInteger(i) || i < 0 || i >= leaves.length) throw new Error(`no leaf ${i} among ${leaves.length}`);
  const path = [];
  let lo = 0;
  let hi = leaves.length;
  // Walk down from the root, then reverse: RFC 6962 lists the path leaf first.
  while (hi - lo > 1) {
    const k = split(hi - lo);
    if (i < lo + k) {
      path.push(await subtree(leaves, lo + k, hi));
      hi = lo + k;
    } else {
      path.push(await subtree(leaves, lo, lo + k));
      lo += k;
    }
  }
  return path.reverse();
}

/**
 * The root that leaf hash [leaf] at position [i] of a tree of [count] leaves gives with [path], or null
 * if the path cannot belong to such a tree (RFC 9162 section 2.1.3.2, which states RFC 6962's check as
 * an algorithm).
 * @param {Uint8Array} leaf
 * @param {number} i
 * @param {number} count
 * @param {Uint8Array[]} path
 * @returns {Promise<Uint8Array | null>}
 */
export async function rootFromPath(leaf, i, count, path) {
  if (!Number.isInteger(i) || !Number.isInteger(count) || i < 0 || i >= count) return null;
  let fn = i;
  let sn = count - 1;
  let r = leaf;
  for (const p of path) {
    if (sn === 0) return null;
    if (fn % 2 === 1 || fn === sn) {
      r = await nodeHash(p, r);
      while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      r = await nodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 ? r : null;
}

/**
 * @param {string[]} hashes
 * @returns {Promise<Uint8Array[]>}
 */
const leavesOf = (hashes) => Promise.all(hashes.map((h) => leafHash(hexBytes(h))));

/**
 * A Log Day's `root`: the Merkle Tree Hash of its Entry Hashes, in the order given (ascending, as
 * the day record lists them), in lowercase hex. Throws on a string that is not an Entry Hash.
 * @param {string[]} hashes
 * @returns {Promise<string>}
 */
export async function merkleRoot(hashes) {
  return bytesHex(await treeHash(await leavesOf(hashes)));
}

/**
 * Every level of a day's tree in lowercase hex, from the leaf hashes (level 0) up to the root alone,
 * built in pairs with a lone last node carried up unchanged. This is the same tree as RFC 6962's
 * split rule, so its top is the day's `root`. The Relay stores the levels when it seals a day, so
 * that a proof is read, not recomputed (about 2 x count hashes once, instead of on every request).
 * A day with no entries has one level holding the empty root.
 * @param {string[]} hashes
 * @returns {Promise<string[][]>}
 */
export async function merkleLevels(hashes) {
  if (!hashes.length) return [[EMPTY_ROOT]];
  // One hash at a time: thousands of WebCrypto calls at once cost more than the same calls in turn.
  let level = [];
  for (const h of hashes) level.push(await leafHash(hexBytes(h)));
  const levels = [level];
  while (level.length > 1) {
    const up = [];
    for (let j = 0; j + 1 < level.length; j += 2) up.push(await nodeHash(level[j], level[j + 1]));
    if (level.length % 2) up.push(/** @type {Uint8Array} */ (level[level.length - 1]));
    levels.push((level = up));
  }
  return levels.map((l) => l.map(bytesHex));
}

/**
 * The positions, level by level from 0, of the hashes that make up the audit path of entry [i] in a
 * day of [count] entries: [level, position] pairs, as merkleLevels numbers them. A lone last node has
 * no sibling on its level and adds nothing.
 * @param {number} count
 * @param {number} i
 * @returns {[number, number][]}
 */
export function pathPositions(count, i) {
  if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error(`no entry ${i} among ${count}`);
  const out = [];
  for (let level = 0, size = count; size > 1; level++, size = Math.ceil(size / 2), i = Math.floor(i / 2)) {
    const sibling = i ^ 1;
    if (sibling < size) out.push(/** @type {[number, number]} */ ([level, sibling]));
  }
  return out;
}

/**
 * The inclusion proof of entry [i] among a day's Entry Hashes [hashes], in lowercase hex.
 * @param {string[]} hashes
 * @param {number} i
 * @returns {Promise<string[]>}
 */
export async function auditPath(hashes, i) {
  return (await treePath(await leavesOf(hashes), i)).map(bytesHex);
}

/**
 * The root an entry's Entry Hash [h], its position [i], its day's [count] and its [proof] give, in
 * lowercase hex, or null if they cannot (a malformed hash, a position outside the day, a proof of
 * the wrong length). The entry is in the day when this equals the day's `root`.
 * @param {string} h
 * @param {number} i
 * @param {number} count
 * @param {string[]} proof
 * @returns {Promise<string | null>}
 */
export async function rootFromProof(h, i, count, proof) {
  let leaf, path;
  try {
    leaf = await leafHash(hexBytes(h));
    path = proof.map(hexBytes);
  } catch {
    return null;
  }
  const root = await rootFromPath(leaf, i, count, path);
  return root ? bytesHex(root) : null;
}
