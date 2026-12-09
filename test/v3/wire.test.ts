// The wire table against the spec's list of v3 requests, and the request-major rules.
import { describe, expect, it } from "vitest";
import { DEFAULT_SERVED, gatePin, servedOf } from "../../src/majors";
import { WIRE, resolve, type WireName } from "../../src/wire";
import protocolText from "../../protocol/protocol.md?raw";
import vectorsText from "../../protocol/vectors/requests-v3.json?raw";

const vectors = JSON.parse(vectorsText) as { requests: { name: string; method: string; path: string }[] };

describe("the wire table", () => {
  it("names every v3 route as vectors/requests-v3.json does, with its method and path", () => {
    const spec = Object.fromEntries(vectors.requests.filter((r) => r.name !== "health").map((r) => [r.name, `${r.method} ${r.path}`]));
    // v3.4's requests are in protocol.md's "Requests (v3.4)" table, not in requests-v3.json; their
    // route names are those of "Analytics (v3.4)".
    const v34 = [...protocolText.matchAll(/^\| `(GET|POST) (\/v3\/note\/[a-z]+)` \|/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(v34).toEqual(["POST /v3/note/settle", "POST /v3/note/renew", "GET /v3/note/keys"]);
    expect(protocolText).toContain("with the route names `note_settle`, `note_renew` and `note_keys`");
    Object.assign(spec, { note_settle: v34[0], note_renew: v34[1], note_keys: v34[2] });
    const ours = Object.fromEntries(Object.entries(WIRE).flatMap(([name, majors]) => ((majors as Record<number, string>)[3] ? [[name, (majors as Record<number, string>)[3]]] : [])));
    expect(ours).toEqual(spec);
  });

  it("resolves a path, a wrong method and an unknown path", () => {
    expect(resolve(2, "GET", "/games/ab/events")).toEqual({ kind: "found", name: "events_read", params: ["ab"] });
    expect(resolve(2, "PATCH", "/games/ab/events")).toEqual({ kind: "method", allowed: ["GET", "POST"] });
    expect(resolve(1, "POST", "/match")).toEqual({ kind: "none" });
    expect(resolve(3, "POST", "/events")).toEqual({ kind: "found", name: "events_append", params: [] });
    expect(resolve(3, "GET", "/games")).toEqual({ kind: "method", allowed: ["POST"] });
    expect(resolve(3, "POST", "/games/events")).toEqual({ kind: "none" });
  });

  it("routes each legacy name on the majors that had it", () => {
    const names = (m: 1 | 2) => (Object.keys(WIRE) as WireName[]).filter((n) => m in WIRE[n]).sort();
    expect(names(1)).toEqual(["events_append", "events_read", "game_join", "games_create", "invite_cancel", "invite_redeem", "live", "sync"]);
    expect(names(2)).toHaveLength(19);
  });
});

describe("the served majors", () => {
  it("default to the build's list and may only be narrowed, keeping the newest", () => {
    expect(servedOf({})).toBe(DEFAULT_SERVED);
    const newest = DEFAULT_SERVED.list.at(-1)!;
    expect(servedOf({ SERVED_MAJORS: String(newest) }).list).toEqual([newest]);
    for (const bad of ["", "4", "1,1", "x", "1"]) expect(() => servedOf({ SERVED_MAJORS: bad })).toThrow(/SERVED_MAJORS/);
  });

  it("serve a Game's pin: 1 serves 1, 2 serves 2, 3 serves every pin", () => {
    expect(gatePin(1, "1.0")).toBeNull();
    expect(gatePin(2, "2.0")).toBeNull();
    for (const pin of ["1.0", "2.0", "3.0"]) expect(gatePin(3, pin)).toBeNull();
    expect(gatePin(2, "1.0")).toMatchObject({ status: 409, body: { error: { code: "version_mismatch", gameV: "1.0" } } });
    expect(gatePin(1, "3.0")?.status).toBe(409);
    expect(gatePin(3, "2.0", "2.4")).toBeNull();
    expect(gatePin(3, "2.0", "3.0")).toMatchObject({ body: { error: { code: "version_mismatch", gameV: "2.0" } } });
  });
});
