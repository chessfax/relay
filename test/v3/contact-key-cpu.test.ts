// The Relay's time per contactOffer append with a contactKey (PV70), in workerd: the body's form check,
// then the Game's whole append (seat check, referee, insert, meta, alarm) run inside its Durable Object.
// performance.now() moves in whole milliseconds here, so each sample times BATCH appends, each undone
// before the next, minus BATCH undos alone. A sample is wall time, an upper bound on CPU: it includes
// the Heartbeat and storage awaits. Workers Free allows 10 ms of CPU per request. The figures printed
// are the measurement (quiet machine, 5 runs: p50 0.04 to 0.08 ms, p99 0.08 to 0.24 ms per append;
// parse about 0.001 ms; run with --disableConsoleIntercept to see them); the bounds only catch a large
// regression, since the full suite runs files in parallel on a loaded machine.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import vectorsText from "../../protocol/vectors/contacts-v3.2.json?raw";
import { DEFAULT_SERVED } from "../../src/majors";
import { parseAppend } from "../../src/protocol";
import { sha256Hex } from "../../src/secrets";
import { stub, trueHash } from "../helpers";
import { start2 } from "../v2/helpers";

const KEY = (JSON.parse(vectorsText) as { keys: { name: string; contactKey: string }[] }).keys.find((k) => k.name === "valid")!.contactKey;
const GAMES = 40;
const BATCH = 25;
const PARSE_REPEAT = 20_000;

const quantile = (sorted: number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
const round = (ms: number): number => Math.round(ms * 1000) / 1000;

describe("a contactOffer with a contactKey", () => {
  it("checks its form in microseconds", async () => {
    const body = { v: "2.0", seq: 1, ply: 0, kind: "contactOffer", contactKey: KEY, hash: "0".repeat(64) };
    const t = performance.now();
    for (let i = 0; i < PARSE_REPEAT; i++) parseAppend(body, { major: 2, served: DEFAULT_SERVED });
    const perParse = (performance.now() - t) / PARSE_REPEAT;
    console.warn(`contactKey parse per append (ms): ${round(perParse)}`);
    expect(perParse).toBeLessThan(0.5);
  });

  it("is appended in well under the Workers Free limit", async () => {
    const samples: number[] = [];
    for (let g = 0; g < GAMES; g++) {
      const game = await start2();
      const seat = await sha256Hex(game.white);
      const e = { v: "2.0", seq: 1, ply: 0, kind: "contactOffer" as const, contactKey: KEY };
      const append = { ...e, hash: await trueHash(game.gameId, e) };
      samples.push(
        await runInDurableObject(stub(game.gameId), async (instance, state) => {
          const sql = state.storage.sql;
          const meta = sql.exec<{ json: string }>("SELECT json FROM meta WHERE id = 1").one().json;
          const rules = sql.exec<{ seq: number; state: string | null }>("SELECT seq, state FROM rules WHERE id = 1").one();
          const undo = () => {
            sql.exec("DELETE FROM entries WHERE seq = 1");
            sql.exec("UPDATE meta SET json = ? WHERE id = 1", meta);
            sql.exec("UPDATE rules SET seq = ?, state = ? WHERE id = 1", rules.seq, rules.state);
          };
          let t = performance.now();
          for (let i = 0; i < BATCH; i++) {
            const reply = await instance.append(seat, append, 2);
            if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
            undo();
          }
          const withAppends = performance.now() - t;
          t = performance.now();
          for (let i = 0; i < BATCH; i++) undo();
          return (withAppends - (performance.now() - t)) / BATCH;
        }),
      );
    }
    samples.sort((a, b) => a - b);
    const report = { samples: samples.length, batch: BATCH, p50: round(quantile(samples, 0.5)), p99: round(quantile(samples, 0.99)), max: round(samples.at(-1)!) };
    console.warn(`contactKey append per append, wall time inside the Game (ms): ${JSON.stringify(report)}`);
    expect(report.p99).toBeLessThan(5);
  });
});
