// What a request does once it is parsed, shared by the legacy handlers and the v3 routes: they differ in
// where the ids come from and in the order of checks, never in what follows.

import { errorWord, recordRefusal, type ClientWord, type RequestMajor } from "./analytics";
import { gameStub, withSecrets } from "./http";
import { ProtocolError, type CreateRequest, type ErrorBody, type Reply, type SyncItem } from "./protocol";
import { displayInviteCode, newInviteCode, newToken, sha256Hex } from "./secrets";

/** How many fresh Invite Codes to try before giving up on a collision (40-bit codes: never in practice). */
const CODE_ATTEMPTS = 5;

/** Creates a Game for a request on [major], with a fresh creator seat secret and an Invite Code or a join token. */
export async function createGame(env: Env, req: CreateRequest, major: number): Promise<Response> {
  const seatSecret = newToken();
  const seatHash = await sha256Hex(seatSecret);
  if (req.invite === "token") {
    const joinToken = newToken();
    const stub = env.GAME.get(env.GAME.newUniqueId());
    const reply = await stub.create(req, seatHash, await sha256Hex(joinToken), major);
    return withSecrets(reply!, { seatSecret, joinToken });
  }
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = newInviteCode();
    const stub = env.GAME.getByName(`invite:${code}`);
    const reply = await stub.create(req, seatHash, await sha256Hex(code), major);
    if (reply) return withSecrets(reply, { seatSecret, inviteCode: displayInviteCode(code) });
  }
  throw new Error("no free Invite Code after several attempts");
}

/**
 * Reads each Game of a sync batch as request major [major]; one Game's error is its own result, counted
 * as a refusal by its code and [client] alone.
 */
export async function sync(env: Env, items: SyncItem[], major: number, client: ClientWord): Promise<Response> {
  const results = await Promise.all(
    items.map(async ({ gameId, seatSecret, since }) => {
      let reply: Reply;
      try {
        reply = await gameStub(env, gameId).read(await sha256Hex(seatSecret), since, major);
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        reply = e.reply;
      }
      if (reply.status === 200) return { gameId, ok: true, game: reply.body };
      recordRefusal(env, `v${major}` as RequestMajor, "sync", "game", errorWord((reply.body as ErrorBody).error.code), client);
      return { gameId, ok: false, ...(reply.body as object) };
    }),
  );
  return Response.json({ results });
}
