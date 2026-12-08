// v2 test helpers. The v1 ones in ../helpers.ts stay as they are; these speak /v2/ with a typed Time
// Control, and reach the singletons (Heartbeat, PublicLog, Matchmaker) to set their state.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { Side } from "../../src/protocol";
import { newToken } from "../../src/secrets";
import { call, freshIp, freshV6, stub, trueHash, type Res } from "../helpers";

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const MINUTE = 60_000;

export const tc = (days = 3) => ({ kind: "correspondence", days });

export interface Game2 {
  gameId: string;
  white: string;
  black: string;
}

export async function create2(side: Side = "white", days = 3, invite: "code" | "token" = "code"): Promise<any> {
  const res = await call("POST", "/v2/games", { ip: freshV6(), body: { v: "2.0", side, timeControl: tc(days), invite } });
  if (res.status !== 201) throw new Error(`create failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

export const redeem2 = (code: string, secret: string = newToken()) =>
  call("POST", `/v2/invites/${encodeURIComponent(code)}/redeem`, { ip: freshIp(), body: { v: "2.0", seatSecret: secret } });

/** A started v2 Game: White created it and Black redeemed its Invite Code. */
export async function start2(days = 3): Promise<Game2> {
  const created = await create2("white", days);
  const secret = newToken();
  const redeemed = await redeem2(created.inviteCode, secret);
  if (redeemed.status !== 200) throw new Error(`redeem failed: ${JSON.stringify(redeemed.json)}`);
  return { gameId: created.gameId, white: created.seatSecret, black: secret };
}

export interface Append2 {
  seq: number;
  ply: number;
  kind: string;
  uci?: string;
  end?: boolean;
  result?: string;
  contact?: string;
  hash?: string;
  rematch?: { gameId: string; joinToken: string };
}

/** Appends [e] with its true hash unless [e] names one. */
export const append2 = async (gameId: string, secret: string, e: Append2): Promise<Res> =>
  call("POST", `/v2/games/${gameId}/events`, { secret, body: { v: "2.0", hash: await trueHash(gameId, e), ...e } });

export const events2 = (gameId: string, secret: string, since = 0) =>
  call("GET", `/v2/games/${gameId}/events?since=${since}`, { secret });

/** Plays [ucis] from the start as entries 1..n; [last] is merged into the final Move. */
export async function play2(game: Game2, ucis: string[], last: Partial<Append2> = {}): Promise<void> {
  for (const [i, uci] of ucis.entries()) {
    const ply = i + 1;
    const extra = i === ucis.length - 1 ? last : {};
    const res = await append2(game.gameId, ply % 2 === 1 ? game.white : game.black, { seq: ply, ply, kind: "move", uci, ...extra });
    if (res.status !== 201) throw new Error(`move ${uci} failed: ${JSON.stringify(res.json)}`);
  }
}

/** Moves the Game's clocks [ms] into the past: its start, its latest Move, its creation and its close. */
export async function age(gameId: string, ms: number): Promise<void> {
  await runInDurableObject(stub(gameId), (_instance, state) => {
    const sql = state.storage.sql;
    const meta = JSON.parse(sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json);
    meta.createdAt -= ms;
    meta.startedAt -= ms;
    if (meta.lastMoveAt !== null) meta.lastMoveAt -= ms;
    for (const key of ["endedAt", "publishAt", "timeUpDeadline"]) if (typeof meta[key] === "number") meta[key] -= ms;
    sql.exec("UPDATE meta SET json = ? WHERE id = 1", JSON.stringify(meta));
    sql.exec("UPDATE entries SET server_time = server_time - ?", ms);
  });
}

/**
 * Runs the Game's alarm, which sends a finished Game to the Public Log, and waits until the Public
 * Log has acknowledged it. The runtime may already be running the alarm, set to fire at once.
 */
export async function publishNow(gameId: string): Promise<void> {
  await runDurableObjectAlarm(stub(gameId));
  await vi.waitFor(async () => {
    if ((await meta(gameId)).published === false) {
      await runDurableObjectAlarm(stub(gameId));
      throw new Error("not yet in the Public Log");
    }
  });
}

export const meta = (gameId: string) =>
  runInDurableObject(stub(gameId), (_i, state) =>
    JSON.parse(state.storage.sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json),
  );

export const heartbeat = () => env.HEARTBEAT.getByName("heartbeat");
export const publicLog = () => env.PUBLIC_LOG.getByName("log-2");
export const matchmaker = () => env.MATCHMAKER.getByName("matchmaker");

/** Replaces every beat with [beats]. */
export async function setBeats(beats: number[]): Promise<void> {
  await runInDurableObject(heartbeat(), (_i, state) => {
    state.storage.sql.exec("DELETE FROM beats");
    for (const at of beats) state.storage.sql.exec("INSERT INTO beats (at) VALUES (?)", at);
  });
}

/** Beats every 5 minutes from [from] to [to], both included when they fall on the step. */
export function steadyBeats(from: number, to: number): number[] {
  const beats: number[] = [];
  for (let at = from; at <= to; at += 5 * MINUTE) beats.push(at);
  return beats;
}

/** Empties the Public Log, its first day included. */
export async function resetLog(): Promise<void> {
  await runInDurableObject(publicLog(), (_i, state) => {
    for (const table of ["entries", "days", "nodes", "log_meta"]) state.storage.sql.exec(`DELETE FROM ${table}`);
  });
}

export async function resetMatchmaker(): Promise<void> {
  await runInDurableObject(matchmaker(), (_i, state) => {
    for (const table of ["tickets", "source_counts"]) state.storage.sql.exec(`DELETE FROM ${table}`);
  });
}

export const utc = (iso: string) => Date.parse(iso);
