// protocol/vectors/rating-v3.4.json: the valid notes decode and verify, the refused ones get their code
// through the real route, the Glicko-2 grid is the reference's, and every scenario replays on the store
// of notes and real Matchmakers with the scenario's days injected (each request taken at noon UTC of
// its day plus its step's index in milliseconds, as the vectors' model takes it).
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { update } from "../../protocol/rating/glicko2.js";
import { decode, verify } from "../../protocol/rating/note.js";
import ratingText from "../../protocol/vectors/rating-v3.4.json?raw";
import { keyringFrom } from "../../src/notes/keys";
import { matchWithNote } from "../../src/notes/match";
import type { Result } from "../../src/notes/store";
import { DAY, tc } from "../v2/helpers";
import { post3 } from "./helpers";

const vectors = JSON.parse(ratingText);
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const keyBytes: Record<number, Uint8Array> = Object.fromEntries(
  [...vectors.keys, vectors.unpublishedKey].map((k: { kid: number; publicKey: string }) => [k.kid, Uint8Array.from(atob(k.publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))]),
);

/** A decoded note as the vectors show its fields. */
function shown(text: string) {
  const d = decode(text);
  if ("error" in d) throw new Error(`not a note: ${d.error}`);
  const n = d.note;
  return { kid: n.kid, rating: n.rating, deviation: n.deviation, volatility: n.volatility, games: n.games, conduct: n.conduct, day: n.day, id: hex(n.id), open: n.open.map(hex) };
}

describe("the notes of rating-v3.4.json", () => {
  it("decodes and verifies every valid note", async () => {
    for (const v of vectors.valid) {
      const d = decode(v.text);
      // The fields list the tokens as given; a note holds them in ascending order.
      expect(shown(v.text), v.name).toEqual({ ...v.fields, open: [...v.fields.open].sort() });
      expect(await verify(d as never, keyBytes[v.fields.kid]!), v.name).toBe(true);
    }
  });

  it("refuses every refused note through POST /v3/note/renew with the stated code", async () => {
    for (const r of vectors.refused) {
      const res = await post3("/note/renew", { v: "3.4", note: r.text });
      expect([res.status, res.json.error?.code], r.name).toEqual([r.relay === "bad_note" ? 401 : 400, r.relay]);
    }
  });

  it("gives the reference's Glicko-2 update for every case of the grid", () => {
    for (const u of vectors.glicko.updates) expect(update(u.before, u.opponent, u.score)).toEqual(u.after);
  });
});

/**
 * The keyring of the vectors' keys: [kids] accepted, [signing] signing. The model keeps signing with a
 * key it no longer accepts once a step takes it out, which the Worker secrets can't say.
 */
async function keyringOf(signing: number, kids: number[]) {
  const all = [...vectors.keys, vectors.unpublishedKey].map((k: { kid: number; seed: string }) => ({ kid: k.kid, seed: fromHex(k.seed), acceptedUntil: null }));
  const keyring = await keyringFrom(all, signing);
  const accepted = new Map([...keyring.accepted].filter(([kid]) => kids.includes(kid)));
  return { ...keyring, accepted };
}

const DUMMIES = 1_000;

describe("the scenarios of rating-v3.4.json", () => {
  vectors.scenarios.forEach((scenario: { name: string; steps: any[] }, n: number) => {
    it(scenario.name, async () => {
      const store = env.NOTES.getByName(`replay-${n}`);
      let signing = 1;
      let accepted = [1, 2, 9];
      const setKeys = async () => {
        const keyring = await keyringOf(signing, accepted);
        await runInDurableObject(store, (instance) => {
          (instance as unknown as { keyring: unknown }).keyring = keyring;
        });
      };
      await setKeys();
      // One Matchmaker per seat, so the model's Tickets, which never pair, don't pair here either.
      const matchmakerOf = (seat: string) => env.MATCHMAKER.getByName(`replay-${n}-${seat}`);
      let full = false;
      const ours = new Map<string, string>();
      const answers = new Map<string, string>();
      const tokens = new Map<string, string>();
      for (const [i, step] of scenario.steps.entries()) {
        const at = (day: string) => Date.parse(`${day}T12:00:00Z`) + i;
        if (step.rotate) {
          signing = step.rotate;
          await setKeys();
        } else if (step.acceptedKids) {
          accepted = step.acceptedKids;
          await setKeys();
        } else if (step.matchmakerFull !== undefined) {
          full = step.matchmakerFull;
          if (!full) {
            for (const seat of "ABCDEF") {
              await runInDurableObject(matchmakerOf(seat), (_i, state) => state.storage.sql.exec("DELETE FROM tickets WHERE seat_hash LIKE 'dummy-%'"));
            }
          }
        } else if (step.forget) {
          await runInDurableObject(matchmakerOf(step.forget), (_i, state) => state.storage.sql.exec("DELETE FROM tickets"));
        } else if (step.end) {
          await store.writeResult(tokens.get(step.end)!, step.result as Result, at(step.day));
        } else {
          const where = `step ${i} (${step.request} on ${step.day})`;
          const note = step.body.note === "new" ? "new" : ours.get(step.body.note);
          expect(note, `${where}: the note it sends`).toBeDefined();
          let status: number;
          let text: string;
          if (step.request === "match") {
            const mm = matchmakerOf(step.body.seat);
            if (full) {
              await runInDurableObject(mm, (_i, state) => {
                for (let d = 0; d < DUMMIES; d++) {
                  state.storage.sql.exec(
                    "INSERT OR IGNORE INTO tickets (seat_hash, v, major, tc, created_at, expires_at) VALUES (?, '3.0', 3, ?, ?, ?)",
                    `dummy-${d}`,
                    JSON.stringify(tc(7)),
                    Date.now(),
                    Date.now() + 7 * DAY,
                  );
                }
              });
            }
            const req = { v: "3.4", timeControl: { kind: "correspondence" as const, days: 3 }, community: "commons" as const, seatHash: step.body.seatHash, note: note! };
            if (step.hangUp) {
              const held = await store.hold(req.note, req.seatHash, { v: req.v, timeControl: req.timeControl, community: req.community }, at(step.day));
              if (held.kind !== "held") throw new Error(`${where}: not held`);
              const opened = (await mm.enterNoted(req.v, req.seatHash, req.timeControl, "replay", held.hold)) as unknown as { opened: boolean };
              expect(opened.opened, where).toBe(true);
              tokens.set(step.body.seat, held.hold.token);
              continue;
            }
            const res = await matchWithNote(store, () => mm, req, "replay", at(step.day));
            [status, text] = [res.status, await res.text()];
          } else {
            const answer = step.request === "settle" ? await store.settle(note!, at(step.day)) : await store.renew(note!, at(step.day));
            [status, text] = [answer.status, answer.text];
          }
          const got = JSON.parse(text);
          const want = step.expect;
          if (want.code) {
            expect([status, got.error?.code], where).toEqual([want.status, want.code]);
            continue;
          }
          expect(status, where).toBe(200);
          if (want.status) expect(got.status, where).toBe(want.status);
          expect(got.token, where).toBe(want.token);
          expect(got.settled, where).toEqual(want.settled);
          if (!want.note) {
            expect(got.note, where).toBeUndefined();
            continue;
          }
          const { id: _ours, ...fields } = shown(got.note);
          const { id: _theirs, ...expected } = want.fields;
          expect(fields, where).toEqual(expected);
          expect(await verify(decode(got.note) as never, keyBytes[fields.kid]!), `${where}: signed`).toBe(true);
          if (answers.has(want.note)) expect(text, `${where}: a retry's answer is the earlier one byte for byte`).toBe(answers.get(want.note));
          ours.set(want.note, got.note);
          answers.set(want.note, text);
          if (step.body.seat && got.token) tokens.set(step.body.seat, got.token);
        }
      }
    });
  });
});
