// protocol 3.2: a contactOffer may carry a Contact key in place of v2's half (PV70). The Relay checks
// its form only, and forgets it once both Seats' reads' `since` pass it. Cases from
// protocol/vectors/contacts-v3.2.json run on /v2/ and /v3/, on Games pinned "2.0" and "3.0".
import { SELF, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import vectorsText from "../../protocol/vectors/contacts-v3.2.json?raw";
import { newToken, sha256Hex } from "../../src/secrets";
import { ORIGIN, call, freshIp, stub, trueHash, type Res } from "../helpers";
import { append2, events2, play2, publicLog, publishNow, start2 } from "../v2/helpers";
import { append3, create3, read3, redeem3, sync3 } from "./helpers";

interface Offer {
  kind: string;
  contact?: string;
  contactKey?: string;
  contactForgotten?: true;
}
const vectors = JSON.parse(vectorsText) as {
  keys: { name: string; contactKey: string; relay: "accept" | "400" }[];
  appends: { name: string; stored: Offer[]; append: Offer; newSeq?: true; expect: { status: number; code?: string } }[];
};
const KEY = vectors.keys.find((k) => k.name === "valid")!.contactKey;
const OTHER_KEY = vectors.keys.find((k) => k.name === "valid_other")!.contactKey;

/** A started Game and how to append to it and read it on one request major. */
interface Route {
  name: string;
  start(): Promise<{ gameId: string; white: string; black: string }>;
  append(gameId: string, secret: string, e: Record<string, unknown>): Promise<Res>;
  read(gameId: string, secret: string, since: number): Promise<any>;
}

const v3Route = (pin: "2.0" | "3.0"): Route => ({
  name: `/v3/ on a Game pinned ${pin}`,
  async start() {
    const created = await create3({ gameV: pin });
    const black = newToken();
    expect((await redeem3(created.inviteCode, black)).status).toBe(200);
    return { gameId: created.gameId, white: created.seatSecret, black };
  },
  append: (gameId, secret, e) => append3(gameId, secret, pin, e),
  read: async (gameId, secret, since) => (await read3(gameId, secret, since)).game,
});

const ROUTES: Route[] = [
  {
    name: "/v2/ on a Game pinned 2.0",
    start: start2,
    append: (gameId, secret, e) => append2(gameId, secret, e as any),
    read: async (gameId, secret, since) => (await events2(gameId, secret, since)).json,
  },
  v3Route("2.0"),
  v3Route("3.0"),
];

const stored = (gameId: string) =>
  runInDurableObject(stub(gameId), (_i, state) =>
    state.storage.sql
      .exec<{ contact: string | null; contact_field: string | null; contact_forgotten: number | null }>(
        "SELECT contact, contact_field, contact_forgotten FROM entries WHERE kind = 'contactOffer' ORDER BY seq",
      )
      .toArray(),
  );

describe.each(ROUTES)("contactKey, $name", (route) => {
  it.each(vectors.keys)("vectors keys: $name is $relay", async ({ contactKey, relay }) => {
    const game = await route.start();
    const res = await route.append(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey });
    if (relay === "accept") {
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      expect(res.json.entry).toMatchObject({ kind: "contactOffer", contactKey });
    } else {
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
  });

  it.each(vectors.appends)("vectors appends: $name", async (c) => {
    const game = await route.start();
    let seq = 0;
    for (const offer of c.stored) {
      const sent = offer.contactForgotten ? { kind: offer.kind, contactKey: KEY } : offer;
      expect((await route.append(game.gameId, game.white, { seq: ++seq, ply: 0, ...sent })).status).toBe(201);
      if (offer.contactForgotten) {
        await route.read(game.gameId, game.white, seq);
        await route.read(game.gameId, game.black, seq);
        expect((await route.read(game.gameId, game.white, 0)).entries[seq - 1]).toEqual(expect.objectContaining(offer));
      }
    }
    const at = c.newSeq || c.stored.length === 0 ? seq + 1 : seq;
    const res = await route.append(game.gameId, game.white, { seq: at, ply: 0, ...c.append });
    expect(res.status, JSON.stringify(res.json)).toBe(c.expect.status);
    if (c.expect.code) expect(res.json.error.code).toBe(c.expect.code);
  });

  it("is forgotten only once both Seats' since pass it, not on the seq an answer returns", async () => {
    const game = await route.start();
    expect((await route.append(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY })).status).toBe(201);
    // Both Seats receive it in an answer: under v2's rule a half would now be gone.
    expect((await route.read(game.gameId, game.black, 0)).entries[0]).toMatchObject({ contactKey: KEY });
    expect((await route.read(game.gameId, game.white, 0)).entries[0]).toMatchObject({ contactKey: KEY });
    expect(await stored(game.gameId)).toEqual([{ contact: KEY, contact_field: "contactKey", contact_forgotten: null }]);
    // One Seat's since alone does not forget it.
    await route.read(game.gameId, game.black, 1);
    expect((await route.read(game.gameId, game.white, 0)).entries[0]).toMatchObject({ contactKey: KEY });
    // The second since does.
    expect((await route.read(game.gameId, game.white, 1)).entries).toEqual([]);
    expect(await stored(game.gameId)).toEqual([{ contact: null, contact_field: "contactKey", contact_forgotten: 1 }]);
    const after = (await route.read(game.gameId, game.black, 0)).entries[0];
    expect(after).not.toHaveProperty("contactKey");
    expect(after.contactForgotten).toBe(true);
    // A retry after forgetting gets the stored entry; another field at the same seq does not.
    const retry = await route.append(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey: OTHER_KEY });
    expect(retry.status).toBe(200);
    expect(retry.json.entry).toMatchObject({ seq: 1, contactForgotten: true });
    expect(retry.json.entry).not.toHaveProperty("contactKey");
    const half = await route.append(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact: newToken() });
    expect(half.json.error.code).toBe("seq_conflict");
  });

  it("counts a since past the latest seq only up to the latest seq", async () => {
    const game = await route.start();
    await route.read(game.gameId, game.white, 5);
    await route.read(game.gameId, game.black, 5);
    await route.append(game.gameId, game.black, { seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY });
    await route.read(game.gameId, game.black, 1);
    expect((await stored(game.gameId))[0]!.contact).toBe(KEY);
  });
});

describe("contactKey beside v2's contact", () => {
  it("forgets a half by v2's rule and a key by the since rule in the same Game", async () => {
    const game = await start2();
    const half = newToken();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact: half });
    await append2(game.gameId, game.black, { seq: 2, ply: 0, kind: "contactOffer", contactKey: KEY } as any);
    await events2(game.gameId, game.white, 0);
    await events2(game.gameId, game.black, 0);
    expect(await stored(game.gameId)).toEqual([
      { contact: null, contact_field: "contact", contact_forgotten: 1 },
      { contact: KEY, contact_field: "contactKey", contact_forgotten: null },
    ]);
    await events2(game.gameId, game.white, 2);
    await events2(game.gameId, game.black, 2);
    expect((await stored(game.gameId))[1]).toEqual({ contact: null, contact_field: "contactKey", contact_forgotten: 1 });
  });

  it("a forgotten half from before 3.2 (no contact_field) still matches a retry of a half, not a key", async () => {
    const game = await start2();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact: newToken() });
    await runInDurableObject(stub(game.gameId), (_i, state) => {
      state.storage.sql.exec("UPDATE entries SET contact = NULL, contact_field = NULL, contact_forgotten = 1 WHERE seq = 1");
    });
    expect((await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact: newToken() })).status).toBe(200);
    const key = await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY } as any);
    expect(key.json.error.code).toBe("seq_conflict");
  });

  it("adds contact_field to the entries of a Game stored before 3.2, and keeps its halves", async () => {
    const game = await start2();
    const half = newToken();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contact: half });
    // Rebuild the table as a build before 3.2 created it.
    await runInDurableObject(stub(game.gameId), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE entries DROP COLUMN contact_field");
      expect(sql.exec<{ name: string }>("PRAGMA table_info(entries)").toArray().map((c) => c.name)).not.toContain("contact_field");
    });
    // A new instance of the same Game, as after a deploy, runs the constructor again.
    const { gameId } = game;
    const columns = await runInDurableObject(stub(gameId), (instance, state) => {
      new (instance.constructor as any)(state, (instance as any).env);
      return state.storage.sql.exec<{ name: string }>("PRAGMA table_info(entries)").toArray().map((c) => c.name);
    });
    expect(columns).toContain("contact_field");
    expect((await events2(gameId, game.black, 0)).json.entries[0]).toMatchObject({ contact: half });
    expect((await append2(gameId, game.black, { seq: 2, ply: 0, kind: "contactOffer", contactKey: KEY } as any)).status).toBe(201);
  });

  it("counts /sync's since: an answer's entries alone don't forget a key", async () => {
    const game = await start2();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY } as any);
    const sync = (secret: string, since: number) =>
      call("POST", "/v2/sync", { body: { v: "2.0", games: [{ gameId: game.gameId, seatSecret: secret, since }] } });
    await sync(game.white, 0);
    await sync(game.black, 0);
    expect((await stored(game.gameId))[0]!.contact).toBe(KEY);
    await sync(game.white, 1);
    await sync3([{ gameId: game.gameId, seatSecret: game.black, since: 1 }]);
    expect((await stored(game.gameId))[0]!.contact).toBeNull();
    const result = (await sync(game.white, 0)).json.results[0];
    expect(result.game.entries[0]).toMatchObject({ kind: "contactOffer", contactForgotten: true });
    expect(result.game.entries[0]).not.toHaveProperty("contactKey");
  });

  it("is refused on any kind but contactOffer, and with both or neither field", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    const move = { seq: 2, ply: 2, kind: "move", uci: "e7e5", contactKey: KEY };
    expect((await append2(game.gameId, game.black, move as any)).json.error.code).toBe("bad_request");
    const contactKey = `${KEY}\n`;
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "contactOffer", contactKey } as any)).json.error.code).toBe("bad_request");
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "contactOffer", contactKey: 42 } as any)).json.error.code).toBe("bad_request");
  });

  it("is pushed live with contactKey", async () => {
    const game = await start2();
    const res = await SELF.fetch(`${ORIGIN}/v2/games/${game.gameId}/live`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${game.black}` } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const pushed = new Promise<any>((resolve) =>
      ws.addEventListener("message", (e) => {
        const m = JSON.parse(e.data as string);
        if (m.type === "entry") resolve(m);
      }),
    );
    ws.accept();
    await append2(game.gameId, game.white, { seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY } as any);
    expect((await pushed).entry).toMatchObject({ kind: "contactOffer", side: "white", contactKey: KEY });
    ws.close(1000);
  });

  it("never puts a contactKey in the Public Log", async () => {
    await publicLog().open(Date.now());
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "contactOffer", contactKey: KEY } as any);
    await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "resign" });
    await publishNow(game.gameId);
    const h = await sha256Hex(game.gameId);
    const json = await runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec<{ json: string }>("SELECT json FROM entries WHERE game = ?", h).one().json);
    expect(json).not.toContain(KEY);
    expect(json).not.toContain("contact");
  });

  it("is refused on a v1 Game, which has no contactOffer", async () => {
    const created = await call("POST", "/v1/games", { ip: freshIp(), body: { v: "1.0", side: "white", daysPerMove: 3 } });
    expect(created.status).toBe(201);
    const e = { v: "1.0", seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY };
    const res = await call("POST", `/v1/games/${created.json.gameId}/events`, { secret: created.json.seatSecret, body: { ...e, hash: await trueHash(created.json.gameId, e) } });
    expect(res.json.error.code).toBe("bad_request");
  });

  it("/health says protocol 3.2 or later", async () => {
    const [major, minor] = (await call("GET", "/health")).json.protocol.split(".").map(Number);
    expect(major === 3 && minor >= 2).toBe(true);
  });
});
