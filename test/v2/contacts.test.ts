// v2 section 6: contactOffer and the forgetting rule, and Contact Invites.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newToken, sha256Hex } from "../../src/secrets";
import { call, freshV6, oneWindow, stub } from "../helpers";
import { DAY, append2, create2, events2, play2, publicLog, publishNow, start2, tc } from "./helpers";

const half = () => newToken();
const offer = (gameId: string, secret: string, seq: number, ply: number, contact: string = half()) =>
  append2(gameId, secret, { seq, ply, kind: "contactOffer", contact });

describe("contactOffer", () => {
  it("is taken once from each Seat, repeats the ply, and leaves the log and draw offer as they were", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.white, { seq: 2, ply: 1, kind: "drawOffer" });
    const mine = half();
    const sent = await offer(game.gameId, game.white, 3, 1, mine);
    expect(sent.status).toBe(201);
    expect(sent.json.entry).toMatchObject({ kind: "contactOffer", ply: 1, side: "white", contact: mine });
    expect((await offer(game.gameId, game.white, 4, 1)).json.error.code).toBe("contact_already_offered");
    expect((await offer(game.gameId, game.black, 4, 1)).status).toBe(201);
    const read = await events2(game.gameId, game.black);
    expect(read.json).toMatchObject({ status: "active", openDrawBy: "white", latestPly: 1 });
  });

  it("is taken on a closed log, after the rematch answer included", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await append2(game.gameId, game.black, { seq: 2, ply: 1, kind: "resign" });
    await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "rematchOffer", rematch: { gameId: "f".repeat(64), joinToken: "t".repeat(43) } });
    await append2(game.gameId, game.white, { seq: 4, ply: 1, kind: "rematchDecline" });
    expect((await offer(game.gameId, game.white, 5, 1)).status).toBe(201);
    expect((await append2(game.gameId, game.white, { seq: 6, ply: 1, kind: "drawOffer" })).json.error.code).toBe("game_closed");
  });

  it("needs a started Game and a 43-character contact, which no other kind carries", async () => {
    const created = await create2();
    expect((await offer(created.gameId, created.seatSecret, 1, 0)).json.error.code).toBe("game_not_started");
    const game = await start2();
    for (const contact of ["", "short", "x".repeat(44)]) {
      expect((await offer(game.gameId, game.white, 1, 0, contact)).json.error.code, contact).toBe("bad_request");
    }
    expect((await append2(game.gameId, game.white, { seq: 1, ply: 1, kind: "move", uci: "e2e4", contact: half() })).json.error.code).toBe("bad_request");
  });

  it("is not counted toward the 2,000-entry cap", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    await runInDurableObject(stub(game.gameId), (_i, state) => {
      const meta = JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json);
      meta.latestSeq = 2_000;
      state.storage.sql.exec("UPDATE meta SET json = ? WHERE id = 1", JSON.stringify(meta));
    });
    expect((await offer(game.gameId, game.black, 2_001, 1)).status).toBe(201);
  });

  it("is re-appended idempotently with the same contact only", async () => {
    const game = await start2();
    const mine = half();
    expect((await offer(game.gameId, game.white, 1, 0, mine)).status).toBe(201);
    expect((await offer(game.gameId, game.white, 1, 0, mine)).status).toBe(200);
    expect((await offer(game.gameId, game.white, 1, 0)).json.error.code).toBe("seq_conflict");
  });
});

describe("forgetting (PV20)", () => {
  const stored = (gameId: string) =>
    runInDurableObject(stub(gameId), (_i, state) =>
      state.storage.sql.exec<{ contact: string | null; contact_forgotten: number | null }>("SELECT contact, contact_forgotten FROM entries WHERE kind = 'contactOffer'").toArray(),
    );

  it("blanks a contact once both Seats have read past it, and reads then say contactForgotten", async () => {
    const game = await start2();
    const mine = half();
    await offer(game.gameId, game.white, 1, 0, mine);
    // The append's own answer doesn't count, nor a read by one Seat alone.
    expect((await events2(game.gameId, game.white)).json.entries[0].contact).toBe(mine);
    expect(await stored(game.gameId)).toEqual([{ contact: mine, contact_forgotten: null }]);
    // The second Seat receives it in this very read; then the Relay forgets it.
    const received = await events2(game.gameId, game.black);
    expect(received.json.entries[0]).toMatchObject({ kind: "contactOffer", contact: mine });
    expect(await stored(game.gameId)).toEqual([{ contact: null, contact_forgotten: 1 }]);
    const after = await events2(game.gameId, game.white);
    expect(after.json.entries[0]).not.toHaveProperty("contact");
    expect(after.json.entries[0].contactForgotten).toBe(true);
  });

  it("forgets both halves when each Seat reads only from its own last seq, as a phone does", async () => {
    const game = await start2();
    await offer(game.gameId, game.white, 1, 0);
    expect((await events2(game.gameId, game.black, 0)).json.entries).toHaveLength(1);
    await offer(game.gameId, game.black, 2, 0);
    expect((await events2(game.gameId, game.white, 1)).json.entries).toHaveLength(1);
    expect((await stored(game.gameId)).map((r) => r.contact_forgotten)).toEqual([1, null]);
    expect((await events2(game.gameId, game.black, 2)).json.entries).toEqual([]);
    expect(await stored(game.gameId)).toEqual([
      { contact: null, contact_forgotten: 1 },
      { contact: null, contact_forgotten: 1 },
    ]);
  });

  it("counts a since past the latest seq only up to the latest seq", async () => {
    const game = await start2();
    await events2(game.gameId, game.white, 5);
    await offer(game.gameId, game.black, 1, 0);
    await events2(game.gameId, game.black, 1);
    expect((await stored(game.gameId))[0]!.contact).not.toBeNull();
  });

  it("counts /sync as a read, and only entries actually returned", async () => {
    const game = await start2();
    await play2(game, ["e2e4"]);
    // White has read up to seq 1 when Black offers, and Black reads everything: nothing is forgotten yet.
    await events2(game.gameId, game.white);
    await offer(game.gameId, game.black, 2, 1);
    await call("POST", "/v2/sync", { body: { v: "2.0", games: [{ gameId: game.gameId, seatSecret: game.black, since: 0 }] } });
    expect((await stored(game.gameId))[0]!.contact).not.toBeNull();
    // White's sync from seq 1 returns seq 2.
    await call("POST", "/v2/sync", { body: { v: "2.0", games: [{ gameId: game.gameId, seatSecret: game.white, since: 1 }] } });
    expect((await stored(game.gameId))[0]!.contact).toBeNull();
  });

  it("never puts a contact in the Public Log", async () => {
    await publicLog().open(Date.now());
    const game = await start2();
    const mine = half();
    await play2(game, ["e2e4"]);
    await offer(game.gameId, game.white, 2, 1, mine);
    await append2(game.gameId, game.black, { seq: 3, ply: 1, kind: "resign" });
    await publishNow(game.gameId);
    const h = await sha256Hex(game.gameId);
    const json = await runInDurableObject(publicLog(), (_i, state) => state.storage.sql.exec<{ json: string }>("SELECT json FROM entries WHERE game = ?", h).one().json);
    expect(json).not.toContain(mine);
    expect(json).not.toContain("contact");
  });
});

describe("Contact Invites", () => {
  const id = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const put = (inviteId: string, seatSecret: string, side = "white", days = 3) =>
    call("PUT", `/v2/contact-invites/${inviteId}`, { ip: freshV6(), body: { v: "2.0", side, timeControl: tc(days), seatSecret } });
  const redeem = (inviteId: string, seatSecret: string) =>
    call("POST", `/v2/contact-invites/${inviteId}/redeem`, { body: { v: "2.0", seatSecret } });

  it("open with the creator's own secret: 201, then 200 with the same body on a retry (PV22)", async () => {
    const inviteId = id();
    const creator = newToken();
    const opened = await put(inviteId, creator, "black", 7);
    expect(opened.status).toBe(201);
    expect(opened.json).toMatchObject({ v: "2.0", side: "black", timeControl: tc(7) });
    expect(Object.keys(opened.json)).toEqual(["v", "gameId", "side", "timeControl", "inviteExpiresAt", "serverTime"]);
    expect(opened.json.inviteExpiresAt - opened.json.serverTime).toBe(2 * DAY);
    const retry = await put(inviteId, creator, "black", 7);
    expect(retry.status).toBe(200);
    expect({ ...retry.json, serverTime: 0 }).toEqual({ ...opened.json, serverTime: 0 });
    expect((await put(inviteId, newToken())).json.error.code).toBe("invite_used");
  });

  it("are read without auth while open, with the joiner's side", async () => {
    const inviteId = id();
    const opened = await put(inviteId, newToken(), "white", 1);
    const read = await call("GET", `/v2/contact-invites/${inviteId}`);
    expect(read.json).toEqual({ timeControl: tc(1), side: "black", inviteExpiresAt: opened.json.inviteExpiresAt });
    expect((await call("GET", `/v2/contact-invites/${id()}`)).json.error.code).toBe("invite_not_found");
  });

  it("redeem as a code does: idempotent for the same secret, invite_used for another, gone from GET", async () => {
    const inviteId = id();
    const creator = newToken();
    const opened = await put(inviteId, creator);
    const joiner = newToken();
    const redeemed = await redeem(inviteId, joiner);
    expect(redeemed.status).toBe(200);
    expect(redeemed.json).toMatchObject({ v: "2.0", gameId: opened.json.gameId, side: "black", timeControl: tc(3) });
    expect((await redeem(inviteId, joiner)).json.startedAt).toBe(redeemed.json.startedAt);
    expect((await redeem(inviteId, newToken())).json.error.code).toBe("invite_used");
    expect((await call("GET", `/v2/contact-invites/${inviteId}`)).json.error.code).toBe("invite_not_found");
    // The creator's retry still answers the same Game; anyone else gets invite_used.
    expect({ ...(await put(inviteId, creator)).json, serverTime: 0 }).toEqual({ ...opened.json, serverTime: 0 });
    expect((await put(inviteId, newToken())).json.error.code).toBe("invite_used");
    expect((await events2(opened.json.gameId, joiner)).json).toMatchObject({ status: "active", side: "black" });
    expect((await redeem(id(), newToken())).json.error.code).toBe("invite_not_found");
  });

  it("cancel with the creator's secret only, as v1's cancel", async () => {
    const inviteId = id();
    const creator = newToken();
    const opened = await put(inviteId, creator);
    expect((await call("DELETE", `/v2/contact-invites/${inviteId}`, { secret: newToken() })).json.error.code).toBe("bad_seat_secret");
    const cancelled = await call("DELETE", `/v2/contact-invites/${inviteId}`, { secret: creator });
    expect(cancelled.json).toEqual({ cancelled: true, gameId: opened.json.gameId });
    expect((await call("DELETE", `/v2/contact-invites/${inviteId}`, { secret: creator })).json.error.code).toBe("game_not_found");
    // The id may be opened again, by either phone.
    expect((await put(inviteId, newToken())).status).toBe(201);
    const started = id();
    const starter = newToken();
    await put(started, starter);
    await redeem(started, newToken());
    expect((await call("DELETE", `/v2/contact-invites/${started}`, { secret: starter })).json.error.code).toBe("invite_redeemed");
  });

  it("open again once an unredeemed invite has expired", async () => {
    const inviteId = id();
    const first = await put(inviteId, newToken());
    await runInDurableObject(stub(first.json.gameId), (_i, state) => {
      const meta = JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json);
      meta.invite.expiresAt = Date.now() - 1;
      state.storage.sql.exec("UPDATE meta SET json = ? WHERE id = 1", JSON.stringify(meta));
    });
    expect((await call("GET", `/v2/contact-invites/${inviteId}`)).json.error.code).toBe("invite_not_found");
    const second = await put(inviteId, newToken());
    expect(second.status).toBe(201);
    const joiner = newToken();
    expect((await redeem(inviteId, joiner)).json.gameId).toBe(second.json.gameId);
    expect((await events2(second.json.gameId, joiner)).json.status).toBe("active");
  });

  it("refuse a malformed id or body with bad_request", async () => {
    for (const bad of ["A".repeat(64), "a".repeat(63), "g".repeat(64)]) {
      expect((await put(bad, newToken())).json.error.code, bad).toBe("bad_request");
      expect((await call("GET", `/v2/contact-invites/${bad}`)).json.error.code).toBe("bad_request");
    }
    expect((await put(id(), "short")).json.error.code).toBe("bad_request");
    expect((await call("PUT", `/v2/contact-invites/${id()}`, { ip: freshV6(), body: { v: "2.0", side: "white", timeControl: { kind: "live", base: 1, increment: 0 }, seatSecret: newToken() } })).json.error.code).toBe("unsupported_time_control");
  });

  it("are rate-limited on PUT as creates are", async () => {
    await oneWindow();
    const ip = "198.51.100.77";
    for (let i = 0; i < 10; i++) {
      expect((await call("PUT", `/v2/contact-invites/${id()}`, { ip, body: { v: "2.0", side: "white", timeControl: tc(3), seatSecret: newToken() } })).status).toBe(201);
    }
    const limited = await call("PUT", `/v2/contact-invites/${id()}`, { ip, body: { v: "2.0", side: "white", timeControl: tc(3), seatSecret: newToken() } });
    expect(limited.json.error.code).toBe("rate_limited");
  });
});
