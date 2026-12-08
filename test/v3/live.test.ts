// The live socket (v3): a one-use ticket from POST /v3/live/ticket opens GET /v3/live, offered as the
// subprotocol list. Case names are those of protocol/vectors/requests-v3.json.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { forwardLive } from "../../src/forward";
import { TicketKeeper, parseLiveProtocols } from "../../src/live-ticket";
import { newToken, sha256Hex } from "../../src/secrets";
import vectorsText from "../../protocol/vectors/requests-v3.json?raw";
import { ORIGIN, create, redeem, start, stub } from "../helpers";
import { create2, start2 } from "../v2/helpers";
import { post3 } from "./helpers";

const vectors = JSON.parse(vectorsText) as { live: { valid: { header: string; ticket: string }[]; invalid: { header: string; why: string }[] } };
const liveKey = () => env.ADDRESS_KEY.getByName("live-ticket");

async function ticketFor(gameId: string, secret: string): Promise<string> {
  const res = await post3("/live/ticket", { gameId }, { secret });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.ticket;
}

const open = (protocols: string | null, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}/v3/live`, { headers: { Upgrade: "websocket", ...(protocols === null ? {} : { "Sec-WebSocket-Protocol": protocols }), ...headers } });

async function presenceOf(res: Response): Promise<any> {
  const ws = res.webSocket!;
  const first = new Promise<any>((resolve) => ws.addEventListener("message", (e) => resolve(JSON.parse(e.data as string)), { once: true }));
  ws.accept();
  const message = await first;
  ws.close(1000);
  return message;
}

describe("POST /v3/live/ticket", () => {
  it("answers a canonical 134-character ticket that expires within 60 seconds", async () => {
    const game = await start2();
    const before = Date.now();
    const res = await post3("/live/ticket", { gameId: game.gameId }, { secret: game.white });
    expect(Object.keys(res.json)).toEqual(["ticket", "expiresAt"]);
    expect(res.json.ticket).toMatch(/^[A-Za-z0-9_-]{133}[AQgw]$/);
    expect(res.json.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(res.json.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("checks the Game and the Seat as /live did (live_ticket_not_started)", async () => {
    const waiting = await create2();
    expect((await post3("/live/ticket", { gameId: waiting.gameId }, { secret: waiting.seatSecret })).json.error.code).toBe("game_not_started");
    const game = await start2();
    expect((await post3("/live/ticket", { gameId: game.gameId }, { secret: newToken() })).json.error.code).toBe("bad_seat_secret");
    expect((await post3("/live/ticket", { gameId: game.gameId })).json.error.code).toBe("bad_seat_secret");
    expect((await post3("/live/ticket", { gameId: "ab".repeat(32) }, { secret: game.white })).json.error.code).toBe("game_not_found");
  });
});

describe("GET /v3/live", () => {
  it("opens with the ticket in either order and answers 101 selecting chessfax.v3", async () => {
    const game = await start2();
    for (const list of [(t: string) => `chessfax.v3, ticket.${t}`, (t: string) => `ticket.${t},chessfax.v3`]) {
      const res = await open(list(await ticketFor(game.gameId, game.white)));
      expect(res.status).toBe(101);
      expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("chessfax.v3");
      expect(await presenceOf(res)).toMatchObject({ type: "presence", opponent: "gone" });
    }
  });

  it("opens a socket on a v1 Game and on a v2 Game, which v1 and v2 phones still open their way", async () => {
    const v1 = await start();
    expect((await open(`chessfax.v3, ticket.${await ticketFor(v1.gameId, v1.black)}`)).status).toBe(101);
    const v2 = await start2();
    expect((await open(`chessfax.v3, ticket.${await ticketFor(v2.gameId, v2.black)}`)).status).toBe(101);
    const old = await SELF.fetch(`${ORIGIN}/v1/games/${v1.gameId}/live`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${v1.white}` } });
    expect(old.status).toBe(101);
    expect(old.headers.get("Sec-WebSocket-Protocol")).toBeNull();
  });

  it("refuses a plain request with 426", async () => {
    const res = await SELF.fetch(`${ORIGIN}/v3/live`);
    expect(res.status).toBe(426);
  });

  it("refuses every malformed list with 400 before the upgrade (live.invalid)", async () => {
    expect(vectors.live.invalid.length).toBeGreaterThan(5);
    for (const { header, why } of [...vectors.live.invalid, { header: null, why: "no header" }]) {
      const res = await open(header);
      expect(res.status, why).toBe(400);
      expect(((await res.json()) as any).error.code, why).toBe("bad_request");
    }
  });

  it("parses the vectors' valid lists", () => {
    for (const { header, ticket } of vectors.live.valid) expect(parseLiveProtocols(header)).toBe(ticket);
  });

  it("refuses a ticket whose last character is not canonical with 400", async () => {
    const game = await start2();
    const ticket = await ticketFor(game.gameId, game.white);
    const res = await open(`chessfax.v3, ticket.${ticket.slice(0, -1)}${ticket.at(-1) === "A" ? "B" : "R"}`);
    expect(res.status).toBe(400);
  });

  it("refuses a forged, a reused, a stale and a replaced-key ticket with 401 bad_live_ticket", async () => {
    const game = await start2();
    const ticket = await ticketFor(game.gameId, game.white);
    const forged = `${ticket.slice(0, 40)}${ticket[40] === "x" ? "y" : "x"}${ticket.slice(41)}`;
    const refused = async (t: string) => {
      const res = await open(`chessfax.v3, ticket.${t}`);
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).error.code).toBe("bad_live_ticket");
    };
    await refused(forged);
    expect((await open(`chessfax.v3, ticket.${ticket}`)).status).toBe(101);
    await refused(ticket);

    const stale = await ticketFor(game.gameId, game.white);
    expect(await liveKey().openTicket(stale, Date.now() + 60_001)).toBeNull();
    const fresh = await ticketFor(game.gameId, game.white);
    expect(await liveKey().openTicket(fresh, Date.now())).toMatchObject({ gameId: game.gameId, seatHash: await sha256Hex(game.white) });

    const beforeReplace = await ticketFor(game.gameId, game.white);
    await runInDurableObject(liveKey(), (instance) => {
      (instance as unknown as { tickets: TicketKeeper }).tickets = new TicketKeeper();
    });
    await refused(beforeReplace);
    expect((await open(`chessfax.v3, ticket.${await ticketFor(game.gameId, game.white)}`)).status).toBe(101);
  });

  it("keeps the ticket key off the instance that scrambles addresses", async () => {
    const game = await start2();
    const ticket = await ticketFor(game.gameId, game.white);
    expect(await env.ADDRESS_KEY.getByName("today").openTicket(ticket)).toBeNull();
  });

  it("hands the Game no ticket, bearer or cookie, only the internal headers", async () => {
    let seen: Request | null = null;
    const fake = { fetch: async (r: Request) => ((seen = r), new Response(null)) };
    const request = new Request(`${ORIGIN}/v3/live`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "chessfax.v3, ticket.x", Authorization: "Bearer s", Cookie: "c=1" },
    });
    await forwardLive(request, fake, "ab".repeat(32));
    const headers = Object.fromEntries(seen!.headers);
    expect(headers).toMatchObject({ upgrade: "websocket", "x-relay-major": "3", "x-relay-seat-hash": "ab".repeat(32) });
    for (const name of ["sec-websocket-protocol", "authorization", "cookie"]) expect(headers[name]).toBeUndefined();
  });

  it("never lets a client name a Seat by its hash on /v1/ or /v2/ live", async () => {
    const game = await start2();
    const res = await SELF.fetch(`${ORIGIN}/v2/games/${game.gameId}/live`, {
      headers: { Upgrade: "websocket", "X-Relay-Major": "3", "X-Relay-Seat-Hash": await sha256Hex(game.white) },
    });
    expect(res.status).toBe(401);
  });

  it("records the Seat as heard on major 3", async () => {
    const created = await create("white");
    const black = await redeem(created.inviteCode!);
    await ticketFor(created.gameId, black.json.seatSecret);
    const ledger = await runInDurableObject(stub(created.gameId), (_i, state) =>
      state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM seat_ledger WHERE key = 'black'").one().value,
    );
    expect(ledger).toBe("3");
  });
});
