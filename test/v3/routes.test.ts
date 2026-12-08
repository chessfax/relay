// The v3 requests (protocol.md "v3.0"): fixed paths with the ids in the body, the order of checks, and the
// pin rules. Case names are those of protocol/vectors/requests-v3.json.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newToken, sha256Hex } from "../../src/secrets";
import { call, create, digest, freshV6, join, oneWindow, redeem } from "../helpers";
import { append2, create2, events2, redeem2, resetMatchmaker, start2, tc } from "../v2/helpers";
import { append3, create3, post3, read3, redeem3, sync3 } from "./helpers";

const ID = "5f0c".padEnd(64, "1e");

afterEach(() => vi.restoreAllMocks());

describe("creating and taking a Seat", () => {
  it("creates with the default pin (v3_rematch_of_v1_game), or the gameV asked for (v3_create_gamev_2, _3)", async () => {
    expect(await create3()).toMatchObject({ v: "2.0", side: "white", timeControl: tc(3), inviteCode: expect.any(String), seatSecret: expect.any(String) });
    expect(await create3({ gameV: "2.0", invite: "token" })).toMatchObject({ v: "2.0", joinToken: expect.any(String) });
    expect(await create3({ gameV: "3.0" })).toMatchObject({ v: "3.0" });
  });

  it("refuses gameV 1.0 and any other (v3_create_gamev_1, v3_create_bad_gamev)", async () => {
    for (const gameV of ["1.0", "9.0", 2]) {
      const res = await post3("/games", { gameV, side: "white", timeControl: tc(3) });
      expect(res.json.error.code, String(gameV)).toBe("bad_request");
    }
  });

  it("reads v as the request major: another served major is bad_request, an unserved one unsupported_version", async () => {
    const other = await post3("/games", { v: "2.0", side: "white", timeControl: tc(3) });
    expect(other.json.error.code).toBe("bad_request");
    const unserved = await post3("/games", { v: "4.0", side: "white", timeControl: tc(3) });
    expect(unserved.json.error).toMatchObject({ code: "unsupported_version", majors: [1, 2, 3] });
    expect((await post3("/contact-invites/read", { v: "3.1", contactInviteId: "7a".repeat(32), later: true })).json.error.code).toBe("invite_not_found");
  });

  it("redeems an Invite Code of any pin, read as v1 reads a code", async () => {
    const v1 = await create("white");
    const seat = newToken();
    const code = v1.inviteCode!.toLowerCase().replace("-", " ").replace(/0/g, "o");
    const redeemed = await redeem3(code, seat);
    expect(redeemed.json).toMatchObject({ v: "1.0", gameId: v1.gameId, side: "black" });
    expect((await read3(v1.gameId, seat)).game).toMatchObject({ v: "1.0", status: "active", daysPerMove: 3 });
    expect((await redeem3(v1.inviteCode!, seat)).status).toBe(200);
  });

  it("refuses a malformed Invite Code or a missing one (malformed_invite_code)", async () => {
    expect((await post3("/invites/redeem", { inviteCode: "ABC", seatSecret: newToken() })).json.error.code).toBe("bad_request");
    expect((await post3("/invites/redeem", { seatSecret: newToken() })).json.error.code).toBe("bad_request");
  });

  it("joins a v2 Game created through /v2/, and one created through /v3/ is joined through /v2/", async () => {
    const v2 = await create2("white", 3, "token");
    const seat = newToken();
    expect((await post3("/games/join", { gameId: v2.gameId, joinToken: v2.joinToken, seatSecret: seat })).json).toMatchObject({ v: "2.0", side: "black" });
    const v3made = await create3({ invite: "token" });
    const joined = await call("POST", `/v2/games/${v3made.gameId}/join`, { body: { v: "2.0", joinToken: v3made.joinToken, seatSecret: newToken() } });
    expect(joined.json).toMatchObject({ v: "2.0", side: "black" });
  });

  it("refuses a v1 join of a v2 Game (v1_join_on_v2_game)", async () => {
    const v3made = await create3({ invite: "token" });
    const res = await join(v3made.gameId, v3made.joinToken);
    expect(res.json.error).toMatchObject({ code: "version_mismatch", gameV: "2.0" });
  });

  it("cancels an invite with the creator's bearer", async () => {
    const created = await create3();
    expect((await post3("/invites/cancel", { gameId: created.gameId }, { secret: newToken() })).json.error.code).toBe("bad_seat_secret");
    expect((await post3("/invites/cancel", { gameId: created.gameId }, { secret: created.seatSecret })).json).toEqual({ cancelled: true, gameId: created.gameId });
  });
});

describe("playing a Game of any pin through /v3/", () => {
  it("appends to a v1 Game with v1's entries, and the v1 phone reads them (v3_append_on_v1_game, v3_sync_on_v1_game)", async () => {
    const created = await create("white");
    const black = (await redeem(created.inviteCode!)).json.seatSecret;
    expect((await append3(created.gameId, created.seatSecret, "1.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status).toBe(201);
    expect((await append3(created.gameId, black, "1.0", { seq: 2, ply: 1, kind: "contactOffer", contact: newToken() })).json.error.code).toBe("bad_request");
    const read = await call("GET", `/v1/games/${created.gameId}/events`, { secret: black });
    expect(read.json.entries).toMatchObject([{ v: "1.0", kind: "move", uci: "e2e4" }]);
    expect((await read3(created.gameId, black)).game).toMatchObject({ v: "1.0", latestSeq: 1, daysPerMove: 3 });
  });

  it("appends to a v2 Game with v \"2.0\", and the v2 phone reads it (v3_append_on_v2_game, v2_on_v2_game)", async () => {
    const game = await start2();
    expect((await append3(game.gameId, game.white, "2.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" })).status).toBe(201);
    expect((await append2(game.gameId, game.black, { seq: 2, ply: 2, kind: "move", uci: "e7e5" })).status).toBe(201);
    const read = await events2(game.gameId, game.white);
    expect(read.json).toMatchObject({ v: "2.0", latestSeq: 2 });
  });

  it("appends to a v3 Game with v \"3.0\" and v2's kinds; v2 refuses it (v3_append_on_v3_game)", async () => {
    const created = await create3({ gameV: "3.0" });
    const black = newToken();
    await redeem3(created.inviteCode, black);
    expect((await append3(created.gameId, created.seatSecret, "3.0", { seq: 1, ply: 0, kind: "contactOffer", contact: newToken() })).status).toBe(201);
    expect((await events2(created.gameId, black)).json.error).toMatchObject({ code: "version_mismatch", gameV: "3.0" });
  });

  it("refuses an append whose v is not the Game's pin (append_v3_on_v2_game, append_unserved_v)", async () => {
    const game = await start2();
    const res = await append3(game.gameId, game.white, "3.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: "version_mismatch", gameV: "2.0" });
    const unserved = await append3(game.gameId, game.white, "9.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    expect(unserved.json.error).toMatchObject({ code: "unsupported_version", majors: [1, 2, 3] });
  });

  it("offers a rematch with two Game ids in the body (rematch_offer)", async () => {
    const game = await start2();
    await append3(game.gameId, game.white, "2.0", { seq: 1, ply: 1, kind: "move", uci: "e2e4" });
    await append3(game.gameId, game.black, "2.0", { seq: 2, ply: 1, kind: "resign" });
    const next = await create3({ gameV: "2.0", invite: "token" });
    const offer = await append3(game.gameId, game.white, "2.0", { seq: 3, ply: 1, kind: "rematchOffer", rematch: { gameId: next.gameId, joinToken: next.joinToken } });
    expect(offer.status).toBe(201);
    expect(offer.json.entry).toMatchObject({ gameId: game.gameId, rematch: { gameId: next.gameId } });
  });

  it("reports one Game's error inside the 200 of a sync", async () => {
    const game = await start2();
    const res = await sync3([
      { gameId: game.gameId, seatSecret: game.white },
      { gameId: "5F0C", seatSecret: game.white },
      { gameId: game.gameId, seatSecret: newToken() },
    ]);
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: any) => r.ok || r.error.code)).toEqual([true, "game_not_found", "bad_seat_secret"]);
    expect((await post3("/sync", { games: [{ gameId: game.gameId, seatSecret: "short" }] })).json.error.code).toBe("bad_request");
  });

  it("refuses a v2 read of a v1 Game, as before (v2_on_v1_game)", async () => {
    const created = await create("white");
    expect((await events2(created.gameId, created.seatSecret)).json.error).toMatchObject({ code: "version_mismatch", gameV: "1.0" });
  });
});

describe("the order of checks", () => {
  const append = { v: "2.0", gameId: ID, seq: 3, ply: 2, kind: "move", uci: "e7e5", hash: digest(3) };

  it("checks the body's size before the bearer (order_size_before_bearer)", async () => {
    const res = await call("POST", "/v3/events", { headers: { "Content-Type": "application/json" }, body: { pad: "x".repeat(5000) } });
    expect(res.json.error.code).toBe("body_too_large");
  });

  it("checks v before the ids, and the ids before the bearer (order_v_before_id, order_id_before_bearer)", async () => {
    expect((await call("POST", "/v3/events", { body: { ...append, v: "9.0", gameId: "5F0C" } })).json.error.code).toBe("unsupported_version");
    expect((await call("POST", "/v3/events", { body: { ...append, gameId: "5F0C" } })).json.error.code).toBe("game_not_found");
    expect((await call("POST", "/v3/events", { body: append })).json.error.code).toBe("bad_seat_secret");
  });

  it("checks the other fields before the bearer, and the Game after it", async () => {
    expect((await call("POST", "/v3/events", { body: { ...append, kind: "nope" } })).json.error.code).toBe("bad_request");
    expect((await call("POST", "/v3/events", { body: append, secret: newToken() })).json.error.code).toBe("game_not_found");
  });

  it("refuses a missing id, a missing body and a malformed id (missing_id, missing_body, malformed_*)", async () => {
    const { gameId: _gone, ...noId } = append;
    expect((await call("POST", "/v3/events", { body: noId, secret: newToken() })).json.error.code).toBe("bad_request");
    expect((await call("POST", "/v3/events", { secret: newToken() })).json.error.code).toBe("bad_request");
    expect((await post3("/contact-invites/read", { contactInviteId: "7A1D" })).json.error.code).toBe("bad_request");
    expect((await post3("/games/join", { gameId: "5F0C", joinToken: newToken(), seatSecret: newToken() })).json.error.code).toBe("game_not_found");
  });

  it("answers an unknown path 404 and a wrong method 405 (not_found, method_not_allowed)", async () => {
    expect((await call("POST", "/v3/games/events", { body: {} })).json.error.code).toBe("not_found");
    const wrong = await call("GET", "/v3/games");
    expect(wrong.status).toBe(405);
    expect(wrong.json.error.code).toBe("method_not_allowed");
    expect((await call("DELETE", "/v3/match")).status).toBe(405);
  });

  it("refuses any query string, a bare ? included, after the path (query_string, empty_query_string)", async () => {
    expect((await call("POST", "/v3/sync?since=3", { body: { v: "3.0", games: [] } })).json.error.code).toBe("bad_request");
    const bare = await call("GET", "/v3/match?", { secret: newToken() });
    expect(bare.status).toBe(400);
    expect(bare.json.error.code).toBe("bad_request");
    expect((await call("GET", "/v3/nope?x=1")).json.error.code).toBe("not_found");
  });

  it("counts a create before the body is read (rate_limited_create)", async () => {
    await oneWindow();
    const ip = freshV6();
    for (let i = 0; i < 10; i++) expect((await call("POST", "/v3/games", { ip, body: {} })).json.error.code).toBe("bad_request");
    const refused = await call("POST", "/v3/games", { ip, body: {} });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
  });
});

describe("the internal headers", () => {
  it("never let a client name a Seat by its hash (seat_hash_header_ignored_v3, _v2)", async () => {
    const game = await start2();
    const headers = { "X-Relay-Major": "3", "X-Relay-Seat-Hash": await sha256Hex(game.white) };
    const v3 = await call("POST", "/v3/events", { headers, body: { v: "2.0", gameId: game.gameId, seq: 1, ply: 1, kind: "move", uci: "e2e4", hash: digest(1) } });
    expect(v3.json.error.code).toBe("bad_seat_secret");
    const v2 = await call("GET", `/v2/games/${game.gameId}/events?since=0`, { headers });
    expect(v2.json.error.code).toBe("bad_seat_secret");
  });
});

describe("Find an opponent", () => {
  beforeEach(resetMatchmaker);

  it("pairs a /v2/ Ticket with a /v3/ one into a Game of the default pin (cross_major_pairing)", async () => {
    const [two, three] = [newToken(), newToken()];
    await call("POST", "/v2/match", { ip: freshV6(), body: { v: "2.0", timeControl: tc(3), seatSecret: two } });
    const opened = await post3("/match", { timeControl: tc(3), seatSecret: three });
    expect(opened.json).toMatchObject({ status: "matched", v: "2.0" });
    const read = await call("GET", "/v3/match", { secret: three });
    expect(read.json).toEqual({ ...opened.json, serverTime: read.json.serverTime });
    expect((await call("GET", "/v2/match", { secret: two })).json).toMatchObject({ status: "matched", v: "2.0", gameId: opened.json.gameId });
    const cancel = await post3("/match/cancel", {}, { secret: two });
    expect(cancel.status).toBe(409);
    expect(cancel.json.error).toMatchObject({ code: "ticket_matched", v: "2.0", gameId: opened.json.gameId });
    expect((await read3(opened.json.gameId, three)).game).toMatchObject({ v: "2.0", status: "active" });
    expect((await events2(opened.json.gameId, two)).json).toMatchObject({ v: "2.0", status: "active" });
  });

  it("cancels a waiting Ticket, and refuses a malformed Ticket bearer", async () => {
    const seat = newToken();
    expect((await post3("/match", { timeControl: tc(7), seatSecret: seat })).json.status).toBe("waiting");
    expect((await call("GET", "/v3/match", { secret: "short" })).json.error.code).toBe("bad_seat_secret");
    expect((await post3("/match/cancel", {}, { secret: seat })).json).toEqual({ cancelled: true });
    expect((await call("GET", "/v3/match", { secret: seat })).json.error.code).toBe("ticket_not_found");
  });
});

describe("Contact Invites", () => {
  it("opens, reads, redeems and cancels with the id in the body, the Game on the default pin", async () => {
    const id = crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
    const creator = newToken();
    const opened = await post3("/contact-invites/open", { contactInviteId: id, side: "white", timeControl: tc(3), seatSecret: creator });
    expect(opened.status).toBe(201);
    expect(opened.json).toMatchObject({ v: "2.0", side: "white" });
    expect((await post3("/contact-invites/read", { contactInviteId: id })).json).toMatchObject({ side: "black", timeControl: tc(3) });
    const read2 = await call("GET", `/v2/contact-invites/${id}`);
    expect(read2.json).toMatchObject({ side: "black" });
    const joiner = newToken();
    expect((await post3("/contact-invites/redeem", { contactInviteId: id, seatSecret: joiner })).json).toMatchObject({ v: "2.0", side: "black" });
    expect((await post3("/contact-invites/cancel", { contactInviteId: id }, { secret: creator })).json.error.code).toBe("invite_redeemed");
  });
});

describe("analytics", () => {
  it("counts a v3 request as major v3 under its v2 route name", async () => {
    const spy = vi.spyOn(env.ANALYTICS!, "writeDataPoint");
    await post3("/sync", { games: [{ gameId: ID, seatSecret: newToken() }] });
    await post3("/match/cancel", {}, { secret: newToken() });
    const requests = spy.mock.calls.map(([p]) => p!).filter((p) => p.blobs!.length === 5 && p.indexes![0] === p.blobs![1]).map((p) => p.blobs);
    expect(requests).toEqual([
      ["v3", "sync", "2xx", "-", "other"],
      ["v3", "match_cancel", "4xx", "ticket_not_found", "other"],
    ]);
  });
});
