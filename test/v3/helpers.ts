// v3 test helpers: every request is a fixed path with the ids in the body.
import { newToken } from "../../src/secrets";
import { call, freshIp, freshV6, trueHash, type Res } from "../helpers";
import { tc } from "../v2/helpers";

export const post3 = (path: string, body: Record<string, unknown>, opts: { secret?: string; ip?: string; headers?: Record<string, string> } = {}) =>
  call("POST", `/v3${path}`, { body: { v: "3.0", ...body }, ip: opts.ip ?? freshV6(), ...opts });

export async function create3(extra: Record<string, unknown> = {}): Promise<any> {
  const res = await post3("/games", { side: "white", timeControl: tc(3), invite: "code", ...extra });
  if (res.status !== 201) throw new Error(`create failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

export const redeem3 = (inviteCode: string, seatSecret: string = newToken()) => post3("/invites/redeem", { inviteCode, seatSecret }, { ip: freshIp() });

export const sync3 = (games: { gameId: string; seatSecret: string; since?: number }[]) => post3("/sync", { games });

/** One Game read through /v3/sync: its `game`, or the result's error. */
export async function read3(gameId: string, seatSecret: string, since = 0): Promise<any> {
  const res = await sync3([{ gameId, seatSecret, since }]);
  return res.json.results[0];
}

/** Appends [e] with its true hash unless [e] names one. */
export const append3 = async (gameId: string, secret: string, v: string, e: Record<string, unknown>): Promise<Res> =>
  post3("/events", { hash: await trueHash(gameId, e as { seq: number; kind: string; uci?: string }), ...e, v, gameId }, { secret });
