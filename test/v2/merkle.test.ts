// The Merkle root and inclusion proofs of a Log Day (ADR 0007), in public/merkle.js, the one copy
// that the Worker, the page and scripts/verify-log.mjs share. Checked against RFC 6962's published
// test vectors as the Certificate Transparency Go code carries them (transparency-dev/merkle, tag
// v0.0.1: testonly/constants.go for the leaves, subtree hashes and roots, proof/verify_test.go for
// the audit paths), then for every position of every day of 1 to 17 entries.
import { describe, expect, it } from "vitest";
import { EMPTY_ROOT, auditPath, bytesHex, leafHash, merkleLevels, merkleRoot, pathPositions, rootFromPath, rootFromProof, treeHash, treePath } from "../../public/merkle.js";
import { sha256Hex } from "../../src/secrets";

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/** RFC 6962 test leaves: arbitrary byte strings, the first one empty. */
const LEAF_INPUTS = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"];

/** The leaf hashes of LEAF_INPUTS (level 0 of the vectors' NodeHashes). */
const LEAF_HASHES = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
  "0298d122906dcfc10892cb53a73992fc5b9f493ea4c9badb27b791b4127a7fe7",
  "07506a85fd9dd2f120eb694f86011e5bb4662e5c415a62917033d4a9624487e7",
  "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
  "4271a26be0d8a84f0bd54c8c302e7cb3a3b5d1fa6780a40bcce2873477dab658",
  "b08693ec2e721597130641e8211e7eedccb4c26413963eee6c1e2ed16ffb1a5f",
  "46f6ffadd3d06a09ff3c5860d2755c8b9819db7df44251788c7d8e3180de8eb1",
];

/** The root of the tree of the first n LEAF_INPUTS, for n = 0 to 8. */
const ROOTS = [
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];

/** Audit paths: the vectors number leaves from 1, so leaf 1 is position 0. */
const PATHS: { leaf: number; size: number; path: string[] }[] = [
  {
    leaf: 1,
    size: 8,
    path: [
      "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
    ],
  },
  {
    leaf: 6,
    size: 8,
    path: [
      "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
      "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
      "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    ],
  },
  { leaf: 3, size: 3, path: ["fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125"] },
  {
    leaf: 2,
    size: 5,
    path: [
      "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
    ],
  },
];

const leaves = () => Promise.all(LEAF_INPUTS.map((hex) => leafHash(bytes(hex))));

describe("RFC 6962 test vectors", () => {
  it("leaf hashes", async () => {
    expect((await leaves()).map(bytesHex)).toEqual(LEAF_HASHES);
  });

  it("the Merkle Tree Hash of the first n leaves, n = 0 to 8", async () => {
    const all = await leaves();
    for (let n = 0; n <= 8; n++) expect(bytesHex(await treeHash(all.slice(0, n))), `n = ${n}`).toBe(ROOTS[n]);
    expect(ROOTS[0]).toBe(EMPTY_ROOT);
  });

  it("audit paths, and the roots they rebuild", async () => {
    const all = await leaves();
    for (const { leaf, size, path } of PATHS) {
      const tree = all.slice(0, size);
      expect((await treePath(tree, leaf - 1)).map(bytesHex), `leaf ${leaf} of ${size}`).toEqual(path);
      const root = await rootFromPath(all[leaf - 1]!, leaf - 1, size, path.map(bytes));
      expect(root && bytesHex(root)).toBe(ROOTS[size]);
    }
  });
});

describe("a Log Day's root and inclusion proofs", () => {
  const hashesOf = (n: number) => Promise.all(Array.from({ length: n }, (_, k) => sha256Hex(`entry ${k}`))).then((h) => h.sort());

  it("verify for every position of every day of 1 to 17 entries, and only there", async () => {
    for (let n = 1; n <= 17; n++) {
      const hashes = await hashesOf(n);
      const root = await merkleRoot(hashes);
      for (let i = 0; i < n; i++) {
        const proof = await auditPath(hashes, i);
        expect(proof.length, `${i} of ${n}`).toBeLessThanOrEqual(Math.ceil(Math.log2(n)));
        expect(await rootFromProof(hashes[i]!, i, n, proof), `${i} of ${n}`).toBe(root);
        // Another entry, another position or a changed step gives another root. (Another count can
        // give the same path shape, so the count is bound by the day's Fingerprint, not by the proof.)
        if (n > 1) expect(await rootFromProof(hashes[(i + 1) % n]!, i, n, proof)).not.toBe(root);
        if (n > 1) expect(await rootFromProof(hashes[i]!, (i + 1) % n, n, proof)).not.toBe(root);
        if (proof.length) {
          const changed = [...proof];
          changed[0] = changed[0]!.replace(/^./, (c) => (c === "0" ? "1" : "0"));
          expect(await rootFromProof(hashes[i]!, i, n, changed)).not.toBe(root);
          expect(await rootFromProof(hashes[i]!, i, n, proof.slice(1))).toBeNull();
        }
        expect(await rootFromProof(hashes[i]!, i, n, [...proof, root])).toBeNull();
      }
    }
  });

  it("stored levels give RFC 6962's root and audit paths, for every day of 0 to 40 entries", async () => {
    expect(await merkleLevels([])).toEqual([[EMPTY_ROOT]]);
    for (let n = 1; n <= 40; n++) {
      const hashes = await hashesOf(n);
      const levels = await merkleLevels(hashes);
      expect(levels.at(-1), `${n}`).toEqual([await merkleRoot(hashes)]);
      for (let i = 0; i < n; i++) {
        const read = pathPositions(n, i).map(([level, at]) => levels[level]![at]!);
        expect(read, `${i} of ${n}`).toEqual(await auditPath(hashes, i));
      }
    }
    expect(() => pathPositions(3, 3)).toThrow();
  });

  it("matches a hand-built tree of three entries: H(1 || H(1 || leaf0 || leaf1) || leaf2)", async () => {
    const hashes = await hashesOf(3);
    // Built from bytes with WebCrypto directly, apart from merkle.js.
    const digest = async (...parts: Uint8Array[]) => {
      const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
      parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
      return new Uint8Array(await crypto.subtle.digest("SHA-256", all));
    };
    const [a, b, c] = await Promise.all(hashes.map((h) => digest(Uint8Array.of(0), bytes(h))));
    const expected = await digest(Uint8Array.of(1), await digest(Uint8Array.of(1), a!, b!), c!);
    expect(await merkleRoot(hashes)).toBe(bytesHex(expected));
  });

  it("refuses what is not an Entry Hash, and positions outside the day", async () => {
    await expect(merkleRoot(["A".repeat(64)])).rejects.toThrow();
    await expect(auditPath(await hashesOf(2), 2)).rejects.toThrow();
    expect(await rootFromProof("zz", 0, 1, [])).toBeNull();
    expect(await rootFromProof("a".repeat(64), -1, 1, [])).toBeNull();
    expect(await rootFromProof("a".repeat(64), 0, 0, [])).toBeNull();
    expect(await merkleRoot([])).toBe(EMPTY_ROOT);
  });
});
