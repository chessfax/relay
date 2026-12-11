// The referee's CPU per append, in workerd: the chess module judging every Move of every Game of
// games.json from its stored state, as one append does, and a rebuild at REBUILD_MAX_PLY. Workers
// Free allows 10 ms of CPU per request (Durable Objects included); the bounds below leave the rest
// of an append its room. performance.now() moves in whole milliseconds here, so each Position is
// judged REPEAT times and the time divided. The figures printed are the measurement (quiet machine:
// p99 0.18 ms per append, 7 ms to rebuild 150 Moves); the bounds only catch a large regression, since
// the full suite runs files in parallel and a loaded machine slows these numbers several times.
import { describe, expect, it } from "vitest";
import gamesText from "../../protocol/vectors/games.json?raw";
import { RULES, type Judged } from "../../src/rules";

const chess = RULES.chess;
const REPEAT = 50;
const games = (JSON.parse(gamesText) as { cases: { start?: string; events?: unknown[]; moves: string[]; digests: string[]; result: { result: string } | null }[] }).cases
  .filter((g) => !g.start && !g.events);

const entriesOf = (g: (typeof games)[number]): Judged[] =>
  g.moves.map((uci, i) => {
    const last = i === g.moves.length - 1 && g.result !== null;
    return { kind: "move", side: i % 2 === 0 ? "white" : "black", uci, hash: g.digests[i]!, ...(last ? { end: true, result: g.result!.result } : {}) };
  });

const quantile = (sorted: number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
const round = (ms: number): number => Math.round(ms * 1000) / 1000;

function replay(entries: Judged[]): string {
  let state = chess.start();
  for (const entry of entries) {
    const verdict = chess.judge(state, entry);
    if (!verdict.ok) throw new Error(JSON.stringify(verdict));
    state = verdict.state;
  }
  return state;
}

describe("the referee's CPU", () => {
  it("judges one append in well under the Workers Free limit", () => {
    const times: number[] = [];
    for (const g of games) {
      let state = chess.start();
      for (const entry of entriesOf(g)) {
        const t = performance.now();
        for (let i = 0; i < REPEAT; i++) chess.judge(state, entry);
        times.push((performance.now() - t) / REPEAT);
        const verdict = chess.judge(state, entry);
        if (!verdict.ok) throw new Error(JSON.stringify(verdict));
        state = verdict.state;
      }
    }
    times.sort((a, b) => a - b);
    const report = { appends: times.length, p50: round(quantile(times, 0.5)), p99: round(quantile(times, 0.99)), max: round(times.at(-1)!) };
    console.warn(`referee CPU per append (ms): ${JSON.stringify(report)}`);
    expect(report.p99).toBeLessThan(3);
  });

  it(`rebuilds the state of a 150-Move Game in one request`, () => {
    const g = games.find((x) => x.moves.length > 150)!;
    const entries = entriesOf(g).slice(0, 150);
    const runs: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      replay(entries);
      runs.push(performance.now() - t);
    }
    runs.sort((a, b) => a - b);
    const report = { median: round(quantile(runs, 0.5)), max: round(runs.at(-1)!) };
    console.warn(`referee CPU to rebuild 150 Moves (ms): ${JSON.stringify(report)}`);
    expect(report.median).toBeLessThan(20);
  });

  it("takes the time rule's Result at a close by time from the stored state (PV86)", () => {
    // What a close by time adds when the rules row is current, as it is after every judged append:
    // one timeResult() on the state at the latest entry. A missing or stale row costs the rebuild above,
    // once per Game, since the state rebuilt is kept.
    const times: number[] = [];
    for (const g of games) {
      let state = chess.start();
      for (const entry of entriesOf(g)) {
        const verdict = chess.judge(state, entry);
        if (!verdict.ok) throw new Error(JSON.stringify(verdict));
        state = verdict.state;
        const t = performance.now();
        for (let i = 0; i < REPEAT; i++) chess.timeResult(state);
        times.push((performance.now() - t) / REPEAT);
      }
    }
    times.sort((a, b) => a - b);
    const report = { positions: times.length, p50: round(quantile(times, 0.5)), p99: round(quantile(times, 0.99)), max: round(times.at(-1)!) };
    console.warn(`time rule CPU at a close (ms): ${JSON.stringify(report)}`);
    expect(report.p99).toBeLessThan(3);
  });
});
