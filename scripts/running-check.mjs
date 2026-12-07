#!/usr/bin/env node
// The daily public check of what runs at https://chessfax.com (README.md "The daily check").
// It reads the commit the Relay reports at /health, builds that commit with its own pinned wrangler,
// downloads the code the Worker runs through the Cloudflare API with a read-only token, and compares
// them module by module. It compares every file of the commit's public/ with what the address serves,
// reads the Worker's logging settings, and reports each zone's plan. Logpush jobs are read only when a
// second token with Logs: Write is given; otherwise they are reported as not checked.
//
//   node scripts/running-check.mjs --root <checkout of the deployed commit> [options]
//     --url <base URL>            default https://chessfax.com
//     --worker <name>             default chessfax
//     --zones <a,b>               default chessfax.com,yarosz.com
//     --outdir <dir>              where to build, default <root>/.wrangler/bundle
//     --record <file>             also write the result as JSON
//     --api-facts <file>          read the Cloudflare API's answers from a file instead of the API
//     --change-build              append a byte to the built index.js first (shows that a changed
//                                 build fails)
//   node scripts/running-check.mjs --self-test
//
// Environment: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_READ_TOKEN (Workers Scripts: Read, Zone: Read);
// optional CLOUDFLARE_LOGPUSH_TOKEN (Logs: Write, account and zones). Exit 0 on pass, 1 on fail.

import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "./bundle.mjs";

const API = "https://api.cloudflare.com/client/v4";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Cloudflare's documentation on which plans can have Logpush, quoted so the published result says
// only what the page says.
const LOGPUSH_PLANS = {
  url: "https://developers.cloudflare.com/logs/logpush/",
  says: "Logpush is available on the Free, Pro, Business and Enterprise plans",
};

const PASS = "pass";
const FAIL = "fail";
const NOT_CHECKED = "not checked";
const INFO = "information";

/**
 * Turns what was read into the published result. Pure: every input is in `facts` and `built`.
 * facts: { url, commit, running: {name: sha256}, settings: {logpush, tail_consumers, observability},
 *          assets: [{path, local, served}], zones: {name: plan}, logpush: null | {account: [job],
 *          zones: {name: [job]}} } where job is {id, dataset, enabled}.
 * built: { modules: {name: sha256}, toolchain: {wrangler, esbuild, node} }.
 */
export function judge(facts, built) {
  const items = [];
  const add = (status, name, detail) => items.push({ status, name, detail });

  const names = [...new Set([...Object.keys(built.modules), ...Object.keys(facts.running)])].sort();
  const differ = names.filter((n) => built.modules[n] !== facts.running[n]);
  add(
    differ.length ? FAIL : PASS,
    `The running code is the build of ${facts.commit}`,
    names.map((n) => `${n}: built ${built.modules[n] ?? "(none)"}, running ${facts.running[n] ?? "(none)"}`).join("; "),
  );

  const badAssets = facts.assets.filter((a) => a.local !== a.served);
  add(
    badAssets.length ? FAIL : PASS,
    `Every file of the commit's public/ is served unchanged (${facts.assets.length} files)`,
    badAssets.length ? `different or missing: ${badAssets.map((a) => a.path).join(", ")}` : "all the same",
  );

  const s = facts.settings;
  add(s.logpush === true ? FAIL : PASS, "Logpush for the Worker is off", `logpush: ${JSON.stringify(s.logpush ?? null)}`);
  const tails = s.tail_consumers ?? [];
  add(tails.length ? FAIL : PASS, "The Worker has no tail consumers", `tail_consumers: ${JSON.stringify(tails)}`);
  const o = s.observability;
  const observing = o != null && (o.enabled === true || o.logs?.enabled === true || o.traces?.enabled === true);
  add(observing ? FAIL : PASS, "Workers Logs and traces are off", `observability: ${JSON.stringify(o ?? null)}`);

  if (facts.logpush == null) {
    add(
      NOT_CHECKED,
      "Logpush jobs on the account and the zones",
      "Not checked. Cloudflare lets only a token with Logs: Write read Logpush jobs, and that permission " +
        "can also create them, so this check's token does not have it. Nobody outside can see from this " +
        "check whether a Logpush job exists.",
    );
  } else {
    const all = [
      ...facts.logpush.account.map((j) => ({ ...j, where: "account" })),
      ...Object.entries(facts.logpush.zones).flatMap(([z, jobs]) => jobs.map((j) => ({ ...j, where: z }))),
    ];
    const on = all.filter((j) => j.enabled);
    add(
      on.length ? FAIL : PASS,
      "No Logpush job is on, on the account or the zones",
      all.length ? all.map((j) => `${j.where} job ${j.id} ${j.dataset} ${j.enabled ? "on" : "off"}`).join("; ") : "no jobs",
    );
  }

  add(
    INFO,
    "The zones' plans",
    `${Object.entries(facts.zones).map(([z, plan]) => `${z}: ${plan}`).join("; ")}. ` +
      `Cloudflare's documentation (${LOGPUSH_PLANS.url}) says ${LOGPUSH_PLANS.says}, ` +
      "so the plan does not show whether a Logpush job exists.",
  );

  return {
    url: facts.url,
    commit: facts.commit,
    toolchain: built.toolchain,
    result: items.some((i) => i.status === FAIL) ? FAIL : PASS,
    items,
  };
}

export function markdown(report) {
  const lines = [
    `## ${report.result === PASS ? "Pass" : "Fail"}: ${report.url} runs commit ${report.commit}`,
    "",
    `Built with wrangler ${report.toolchain.wrangler}, esbuild ${report.toolchain.esbuild}, Node ${report.toolchain.node}.`,
    "",
    "| Result | Check | Detail |",
    "|---|---|---|",
    ...report.items.map((i) => `| ${i.status} | ${i.name} | ${i.detail.replaceAll("|", "\\|")} |`),
  ];
  return lines.join("\n") + "\n";
}

/** The modules of a Worker as the script download serves them (multipart/form-data). */
export async function modulesFromDownload(body, contentType) {
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  const modules = {};
  for (const [name, value] of form.entries()) {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(await value.arrayBuffer());
    modules[name] = sha256(bytes);
  }
  return modules;
}

async function cf(token, path) {
  const res = await fetch(API + path, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

/** What the Cloudflare API says, in the shape `judge` reads. */
async function readApi({ account, token, logpushToken, worker, zones }) {
  const script = await cf(token, `/accounts/${account}/workers/scripts/${worker}`);
  const running = await modulesFromDownload(await script.arrayBuffer(), script.headers.get("content-type"));
  const settings = (await (await cf(token, `/accounts/${account}/workers/scripts/${worker}/script-settings`)).json()).result;
  const zoneIds = {};
  const plans = {};
  for (const name of zones) {
    const found = (await (await cf(token, `/zones?name=${encodeURIComponent(name)}`)).json()).result;
    if (found.length !== 1) throw new Error(`zone ${name}: the token reads ${found.length} zones of that name`);
    zoneIds[name] = found[0].id;
    plans[name] = found[0].plan?.name ?? "(unknown)";
  }
  let logpush = null;
  if (logpushToken) {
    const jobs = async (path) =>
      (await (await cf(logpushToken, path)).json()).result.map((j) => ({ id: j.id, dataset: j.dataset, enabled: j.enabled }));
    logpush = { account: await jobs(`/accounts/${account}/logpush/jobs`), zones: {} };
    for (const name of zones) logpush.zones[name] = await jobs(`/zones/${zoneIds[name]}/logpush/jobs`);
  }
  return {
    running,
    settings: { logpush: settings.logpush, tail_consumers: settings.tail_consumers, observability: settings.observability },
    zones: plans,
    logpush,
  };
}

function filesUnder(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(join(dir, prefix)).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) out.push(...filesUnder(dir, rel));
    else out.push(rel);
  }
  return out;
}

/** Each file of public/ with its SHA-256 here and as the address serves it. */
async function readAssets(url, publicDir) {
  const assets = [];
  // Workers Static Assets never serves files whose names start with "_" (_headers, _redirects).
  for (const path of filesUnder(publicDir).filter((p) => !p.split("/").pop().startsWith("_"))) {
    const local = sha256(readFileSync(join(publicDir, path)));
    const urlPath = path.replace(/(^|\/)index\.html$/, "$1").split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`${url}/${urlPath}`, { headers: { "accept-encoding": "identity" }, redirect: "manual" });
    const served = res.ok ? sha256(Buffer.from(await res.arrayBuffer())) : `HTTP ${res.status}`;
    assets.push({ path, local, served });
  }
  return assets;
}

async function main(argv) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const root = resolve(arg("--root", "."));
  const url = arg("--url", "https://chessfax.com").replace(/\/$/, "");
  const worker = arg("--worker", "chessfax");
  const zones = arg("--zones", "chessfax.com,yarosz.com").split(",");

  const health = await (await fetch(`${url}/health`)).json();
  const built = build(root, resolve(arg("--outdir", join(root, ".wrangler", "bundle"))));
  if (argv.includes("--change-build")) {
    const outdir = resolve(arg("--outdir", join(root, ".wrangler", "bundle")));
    appendFileSync(join(outdir, "index.js"), "\n");
    built.modules["index.js"] = sha256(readFileSync(join(outdir, "index.js")));
  }

  const apiFacts = arg("--api-facts")
    ? JSON.parse(readFileSync(arg("--api-facts"), "utf8"))
    : await readApi({
        account: process.env.CLOUDFLARE_ACCOUNT_ID,
        token: process.env.CLOUDFLARE_READ_TOKEN,
        logpushToken: process.env.CLOUDFLARE_LOGPUSH_TOKEN,
        worker,
        zones,
      });
  const facts = { url, commit: health.commit, assets: await readAssets(url, join(root, "public")), ...apiFacts };
  const report = { checked_at: new Date().toISOString(), ...judge(facts, built) };

  process.stdout.write(markdown(report));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown(report));
  if (arg("--record")) writeFileSync(arg("--record"), JSON.stringify(report, null, 2) + "\n");
  process.exitCode = report.result === PASS ? 0 : 1;
}

async function selfTest() {
  const built = { modules: { "index.js": "a".repeat(64) }, toolchain: { wrangler: "w", esbuild: "e", node: "n" } };
  const good = {
    url: "https://relay.example",
    commit: "c".repeat(40),
    running: { "index.js": "a".repeat(64) },
    settings: { logpush: false, tail_consumers: null, observability: null },
    assets: [{ path: "index.html", local: "1", served: "1" }],
    zones: { "relay.example": "Free Website" },
    logpush: null,
  };
  const cases = [
    ["the same build, Logpush jobs unreadable", good, PASS],
    ["a changed build", { ...good, running: { "index.js": "b".repeat(64) } }, FAIL],
    ["an extra running module", { ...good, running: { ...good.running, "x.js": "1" } }, FAIL],
    ["a changed page file", { ...good, assets: [{ path: "index.html", local: "1", served: "2" }] }, FAIL],
    ["a page file not served", { ...good, assets: [{ path: "index.html", local: "1", served: "HTTP 404" }] }, FAIL],
    ["Logpush on for the Worker", { ...good, settings: { ...good.settings, logpush: true } }, FAIL],
    ["a tail consumer", { ...good, settings: { ...good.settings, tail_consumers: [{ service: "t" }] } }, FAIL],
    ["Workers Logs on", { ...good, settings: { ...good.settings, observability: { enabled: true } } }, FAIL],
    ["Workers Logs off", { ...good, settings: { ...good.settings, observability: { enabled: false } } }, PASS],
    ["only traces on", { ...good, settings: { ...good.settings, observability: { enabled: false, traces: { enabled: true } } } }, FAIL],
    ["no Logpush jobs", { ...good, logpush: { account: [], zones: { "relay.example": [] } } }, PASS],
    ["a Logpush job off", { ...good, logpush: { account: [{ id: 1, dataset: "http_requests", enabled: false }], zones: {} } }, PASS],
    ["a zone Logpush job on", { ...good, logpush: { account: [], zones: { z: [{ id: 2, dataset: "http_requests", enabled: true }] } } }, FAIL],
  ];
  let failed = 0;
  for (const [name, facts, expected] of cases) {
    const got = judge(facts, built).result;
    if (got !== expected) failed++;
    console.log(`${got === expected ? "ok  " : "FAIL"} ${name}: ${got}`);
  }
  const unread = judge(good, built).items.find((i) => i.status === NOT_CHECKED);
  if (!unread?.detail.startsWith("Not checked.")) failed++;
  console.log(`${unread ? "ok  " : "FAIL"} unreadable Logpush jobs are reported as not checked`);

  const js = "var x = 1;\nexport default { fetch() { return new Response(\"é\") } };\n";
  const multipart = `--B\r\nContent-Disposition: form-data; name="index.js"; filename="index.js"\r\nContent-Type: application/javascript+module\r\n\r\n${js}\r\n--B--\r\n`;
  const parsed = await modulesFromDownload(Buffer.from(multipart, "utf8"), "multipart/form-data; boundary=B");
  const same = parsed["index.js"] === sha256(Buffer.from(js, "utf8")) && Object.keys(parsed).length === 1;
  if (!same) failed++;
  console.log(`${same ? "ok  " : "FAIL"} a downloaded module's bytes hash as uploaded`);
  const bare = multipart.replace('; filename="index.js"', "");
  const parsedBare = await modulesFromDownload(Buffer.from(bare, "utf8"), "multipart/form-data; boundary=B");
  const sameBare = parsedBare["index.js"] === sha256(Buffer.from(js, "utf8"));
  if (!sameBare) failed++;
  console.log(`${sameBare ? "ok  " : "FAIL"} the same for a part with no file name (as Cloudflare serves it)`);

  if (failed) {
    console.error(`${failed} self-test case(s) failed`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  (argv.includes("--self-test") ? selfTest() : main(argv)).catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
}
