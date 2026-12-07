#!/usr/bin/env node
// The daily check of what runs at https://chessfax.com (README.md "The daily check").
//
// It never runs the deployed commit's code. In the workflow, a job with no secrets and no write
// permission builds the deployed commit and hands over only {name: sha256} and the tool versions
// (--built). This script then reads the commit's files from git objects as data, reads the
// Cloudflare API and the public address, and judges.
//
//   node scripts/running-check.mjs --commit <sha> --built <file> [options]
//       Run from a checkout of main with full history (the commit must be on origin/main).
//       --previous <file>      the last record that verified a version (history since then)
//       --api-answers <file>   replay recorded API answers instead of calling the API
//       --record <file>        also write the result as JSON
//   node scripts/running-check.mjs --no-api --root <checkout of the deployed commit, after npm ci>
//       The public half, which anyone can repeat: /health, the commit is on origin/main, a build
//       of it, and the served files and headers. Builds with the checkout's own wrangler.
//   node scripts/running-check.mjs --self-test
//
//   --url <base URL> (default https://chessfax.com), --worker <name> (default chessfax),
//   --hostnames <a,b> (default chessfax.com,chess-relay.yarosz.com)
//
// Environment, API mode: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_READ_TOKEN; optional
// CLOUDFLARE_LOGPUSH_TOKEN. Exit 0 on "pass" or "pass, with items not checked", 1 on "fail",
// 2 on "could not check".

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, minimalEnv } from "./bundle.mjs";

const API = "https://api.cloudflare.com/client/v4";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const COMMIT = /^[0-9a-f]{40}$/;

export const PASS = "pass";
export const FAIL = "fail";
export const NOT_CHECKED = "not checked";
export const COULD_NOT = "could not check";
export const PASS_PARTLY = "pass, with items not checked";

/** The run's result from its items: any fail, then any could-not-check, then any not-checked. */
export function overall(items) {
  if (items.some((i) => i.status === FAIL)) return FAIL;
  if (items.some((i) => i.status === COULD_NOT)) return COULD_NOT;
  if (items.some((i) => i.status === NOT_CHECKED)) return PASS_PARTLY;
  return PASS;
}

class CouldNotCheck extends Error {}
const need = (value, what) => {
  if (value === undefined) throw new CouldNotCheck(`${what} is missing from the answer`);
  return value;
};

/** JSON with comments and trailing commas (wrangler.jsonc), read as data. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new Error("unclosed comment");
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** The header rules of a _headers file: [{pattern, headers: {lower-case name: value}}]. */
export function parseHeadersFile(text) {
  const rules = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: {} });
      continue;
    }
    const m = line.trim().match(/^([^:]+):\s*(.*)$/);
    if (!m || !rules.length) throw new Error(`a _headers line is not understood: ${line}`);
    rules.at(-1).headers[m[1].trim().toLowerCase()] = m[2].trim();
  }
  return rules;
}

/** The headers the rules give a path. Only literal paths and "*" splats are understood. */
export function headersFor(rules, path) {
  const out = {};
  for (const { pattern, headers } of rules) {
    if (pattern.includes(":")) throw new Error(`a _headers placeholder is not understood: ${pattern}`);
    const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    if (re.test(path)) Object.assign(out, headers);
  }
  return out;
}

/** The bindings wrangler.jsonc's top level declares, in the API's shape, for comparison. */
export function declaredBindings(config, commit) {
  const known = new Set(["durable_objects", "analytics_engine_datasets", "assets", "ratelimits", "vars"]);
  const bindingKeys = ["kv_namespaces", "r2_buckets", "d1_databases", "services", "queues", "hyperdrive", "vectorize",
    "ai", "browser", "workflows", "send_email", "mtls_certificates", "dispatch_namespaces", "secrets_store_secrets",
    "tail_consumers", "version_metadata", "images", "pipelines"];
  const unknown = bindingKeys.filter((k) => config[k] !== undefined && !known.has(k));
  if (unknown.length) throw new CouldNotCheck(`wrangler.jsonc declares ${unknown.join(", ")}, which this check does not compare`);
  const out = [];
  for (const b of config.durable_objects?.bindings ?? []) {
    out.push({ type: "durable_object_namespace", name: b.name, class_name: b.class_name, ...(b.script_name ? { script_name: b.script_name } : {}) });
  }
  for (const b of config.analytics_engine_datasets ?? []) out.push({ type: "analytics_engine", name: b.binding, dataset: b.dataset });
  if (config.assets?.binding) out.push({ type: "assets", name: config.assets.binding });
  for (const b of config.ratelimits ?? []) out.push({ type: "ratelimit", name: b.name, namespace_id: String(b.namespace_id), simple: b.simple });
  for (const [name, value] of Object.entries(config.vars ?? {})) {
    out.push(typeof value === "string" ? { type: "plain_text", name, text: value } : { type: "json", name, json: value });
  }
  out.push({ type: "plain_text", name: "RELAY_COMMIT", text: commit });
  return out;
}

/** A running binding in the declared shape; ids Cloudflare assigns (namespace_id of a DO) are left out. */
function comparable(b, worker) {
  switch (b.type) {
    case "durable_object_namespace":
      return { type: b.type, name: b.name, class_name: b.class_name, ...(b.script_name && b.script_name !== worker ? { script_name: b.script_name } : {}) };
    case "analytics_engine":
      return { type: b.type, name: b.name, dataset: b.dataset };
    case "assets":
      return { type: b.type, name: b.name };
    case "ratelimit":
      return { type: b.type, name: b.name, namespace_id: String(b.namespace_id), simple: b.simple };
    case "plain_text":
      return { type: b.type, name: b.name, text: b.text };
    case "json":
      return { type: b.type, name: b.name, json: b.json };
    default:
      return { type: b.type, name: b.name, ...(b.service ? { service: b.service } : {}), ...(b.script_name ? { script_name: b.script_name } : {}) };
  }
}

const canon = (o) => JSON.stringify(o, Object.keys(o).sort());
const describe = (b) => `${b.type} ${b.name}${b.class_name ? ` (${b.class_name}${b.script_name ? ` in ${b.script_name}` : ""})` : ""}${b.service ? ` -> ${b.service}` : ""}`;

/**
 * Turns what was read into items. Pure: every input is in `facts`.
 * facts: {url, commit, worker, hostnames, onMain, built: {commit, modules, toolchain},
 *         health: {before, after}, assets: [{path, local, served, headers}], headersFile, config,
 *         api: null | {...readApi's answer}, previous: null | {checked_at, verified_version}}
 */
export function judge(facts) {
  const items = [];
  const add = (status, name, detail) => items.push({ status, name, detail });
  const guard = (name, f) => {
    try {
      f();
    } catch (e) {
      if (!(e instanceof CouldNotCheck)) throw e;
      add(COULD_NOT, name, e.message);
    }
  };

  if (!facts.onMain) {
    add(FAIL, "The commit /health reports is on main", `${facts.commit} is not an ancestor of origin/main: commit not on main`);
    return items;
  }
  add(PASS, "The commit /health reports is on main", `${facts.commit} is an ancestor of origin/main`);

  const { before, after } = facts.health;
  const steady = before === facts.commit && after === facts.commit && facts.built.commit === facts.commit;
  add(
    steady ? PASS : COULD_NOT,
    "/health named the same commit for the whole run, and the build is of that commit",
    `before ${before}, after ${after}, built ${facts.built.commit}`,
  );

  const rules = parseHeadersFile(facts.headersFile ?? "");
  const badAssets = facts.assets.filter((a) => a.local !== a.served);
  add(
    badAssets.length ? FAIL : PASS,
    `Every file of the commit's public/ is served unchanged (${facts.assets.length} files)`,
    badAssets.length ? `different or missing: ${badAssets.map((a) => `${a.path} (${a.served.startsWith("HTTP") ? a.served : "different bytes"})`).join(", ")}` : "all the same",
  );
  const badHeaders = [];
  for (const a of facts.assets) {
    const urlPath = "/" + a.path.replace(/(^|\/)index\.html$/, "$1");
    for (const [name, value] of Object.entries(headersFor(rules, urlPath))) {
      if (a.headers?.[name] !== value) badHeaders.push(`${urlPath} ${name}: ${JSON.stringify(a.headers?.[name] ?? null)}`);
    }
  }
  add(
    badHeaders.length ? FAIL : PASS,
    "Every served file has the headers the commit's public/_headers gives it",
    badHeaders.length ? `different or missing: ${badHeaders.join("; ")}` : `all ${facts.assets.length} files`,
  );

  const api = facts.api;
  if (api === null) {
    add(NOT_CHECKED, "Everything read through the Cloudflare API", "Not checked: run with --no-api. The running code, the deployment, the hostnames, routes, bindings and logging settings need the owner's read-only token.");
    return items;
  }

  guard("The deployment: one version takes all traffic, and the download is that version", () => {
    const d = need(api.deployment, "the current deployment");
    const versions = need(d.versions, "the deployment's versions");
    const ok = versions.length === 1 && versions[0].percentage === 100;
    const detail = `deployment ${d.id} at ${d.created_on}: ${versions.map((v) => `${v.version_id} at ${v.percentage}%`).join(", ")}`;
    if (!ok) return add(FAIL, "The deployment: one version takes all traffic", detail);
    if (need(api.newestVersion, "the newest version") !== versions[0].version_id) {
      throw new CouldNotCheck(`${detail}; the newest uploaded version is ${api.newestVersion}, and the script download serves the newest, so the downloaded code may not be the deployed version's`);
    }
    if (api.deploymentAfter !== d.id) throw new CouldNotCheck(`${detail}; the deployment changed to ${api.deploymentAfter} during the run`);
    add(PASS, "The deployment: one version takes all traffic, and the download is that version", detail);
  });

  const names = [...new Set([...Object.keys(facts.built.modules), ...Object.keys(api.running ?? {})])].sort();
  guard(`The running code is the build of ${facts.commit}`, () => {
    need(api.running, "the downloaded code");
    const differ = names.filter((n) => facts.built.modules[n] !== api.running[n]);
    add(
      differ.length ? FAIL : PASS,
      `The running code is the build of ${facts.commit}`,
      names.map((n) => `${n}: built ${facts.built.modules[n] ?? "(none)"}, running ${api.running[n] ?? "(none)"}`).join("; "),
    );
  });

  guard("The hostnames belong to this Worker, and only they do", () => {
    const domains = need(api.domains, "the custom domains");
    const ours = domains.filter((d) => d.service === facts.worker);
    const problems = [];
    for (const h of facts.hostnames) {
      const d = domains.find((x) => x.hostname === h);
      if (!d) problems.push(`${h}: no custom domain`);
      else if (d.service !== facts.worker || d.environment !== "production") problems.push(`${h}: bound to another Worker or environment`);
    }
    for (const d of ours) if (!facts.hostnames.includes(d.hostname)) problems.push(`${d.hostname}: also bound to ${facts.worker}`);
    add(problems.length ? FAIL : PASS, "The hostnames belong to this Worker, and only they do", problems.join("; ") || `${facts.hostnames.join(", ")} -> ${facts.worker}`);
  });

  guard("No Worker route on the hostnames' zones", () => {
    const routes = need(api.routes, "the zones' Worker routes");
    const all = Object.entries(routes).flatMap(([zone, list]) => need(list, `the routes of ${zone}`).map((r) => ({ ...r, zone })));
    const shown = all.filter((r) => r.script === facts.worker || facts.hostnames.some((h) => r.pattern?.includes(h)) || r.zone === facts.hostnames[0]);
    const withheld = all.length - shown.length;
    add(
      all.length ? FAIL : PASS,
      "No Worker route on the hostnames' zones",
      all.length
        ? [...shown.map((r) => `${r.zone}: ${r.pattern} -> ${r.script ?? "(none)"}`), ...(withheld ? [`${withheld} other route(s), patterns not published`] : [])].join("; ")
        : `none on ${Object.keys(routes).join(", ")}`,
    );
  });

  guard("No workers.dev address", () => {
    const s = need(api.subdomain, "the workers.dev setting");
    const enabled = need(s.enabled, "workers.dev enabled");
    add(enabled === false ? PASS : FAIL, "No workers.dev address", `enabled: ${JSON.stringify(enabled)}, previews_enabled: ${JSON.stringify(s.previews_enabled ?? null)}`);
  });

  guard("The deployed version's bindings are the ones wrangler.jsonc declares", () => {
    const running = need(api.version?.bindings, "the version's bindings").map((b) => comparable(b, facts.worker));
    const declared = declaredBindings(facts.config, facts.commit);
    const want = declared.map(canon);
    const have = running.map(canon);
    const missing = declared.filter((b, i) => !have.includes(want[i]));
    const extra = running.filter((b, i) => !want.includes(have[i]));
    const foreign = running.filter((b) => b.script_name || b.type === "service");
    add(
      missing.length || extra.length || foreign.length ? FAIL : PASS,
      "The deployed version's bindings are the ones wrangler.jsonc declares",
      [
        ...missing.map((b) => `declared, not running: ${describe(b)}`),
        ...extra.map((b) => `running, not declared: ${describe(b)}`),
        ...foreign.map((b) => `points at another Worker: ${describe(b)}`),
      ].join("; ") || `${running.length} bindings, the same; none points at another Worker`,
    );
  });

  guard("Compatibility date and flags are the ones wrangler.jsonc declares", () => {
    const date = need(api.settings?.compatibility_date, "compatibility_date");
    const flags = need(api.settings?.compatibility_flags, "compatibility_flags");
    const versionDate = need(api.version?.compatibility_date, "the version's compatibility_date");
    const wantFlags = [...(facts.config.compatibility_flags ?? [])].sort();
    const ok = date === facts.config.compatibility_date && versionDate === date && JSON.stringify([...flags].sort()) === JSON.stringify(wantFlags);
    add(ok ? PASS : FAIL, "Compatibility date and flags are the ones wrangler.jsonc declares", `running ${date} ${JSON.stringify(flags)}, declared ${facts.config.compatibility_date} ${JSON.stringify(wantFlags)}`);
  });

  guard("Cron schedules are the ones wrangler.jsonc declares", () => {
    const crons = need(api.schedules, "the schedules").map((s) => s.cron).sort();
    const want = [...(facts.config.triggers?.crons ?? [])].sort();
    add(JSON.stringify(crons) === JSON.stringify(want) ? PASS : FAIL, "Cron schedules are the ones wrangler.jsonc declares", `running ${JSON.stringify(crons)}, declared ${JSON.stringify(want)}`);
  });

  guard("The deployed version's _headers, run_worker_first and migration tag are the commit's", () => {
    const a = need(api.version?.assets, "the version's assets settings");
    const raw = need(a.raw_headers, "raw_headers");
    const first = need(a.raw_run_worker_first, "raw_run_worker_first");
    const tag = need(api.version?.migration_tag, "migration_tag");
    const wantTag = facts.config.migrations?.at(-1)?.tag;
    const problems = [];
    if (raw !== facts.headersFile) problems.push("_headers differs from the commit's public/_headers");
    if (JSON.stringify(first) !== JSON.stringify(facts.config.assets?.run_worker_first)) problems.push(`run_worker_first ${JSON.stringify(first)}`);
    if (tag !== wantTag) problems.push(`migration tag ${tag}, declared ${wantTag}`);
    add(problems.length ? FAIL : PASS, "The deployed version's _headers, run_worker_first and migration tag are the commit's", problems.join("; ") || `the same; migration tag ${tag}`);
  });

  guard("Logpush for the Worker is off", () => {
    const v = need(api.scriptSettings?.logpush, "logpush");
    if (v === true) return add(FAIL, "Logpush for the Worker is off", "logpush: true");
    if (v !== false) throw new CouldNotCheck(`logpush is ${JSON.stringify(v)}, neither true nor false`);
    add(PASS, "Logpush for the Worker is off", "logpush: false");
  });
  guard("The Worker has no tail consumers", () => {
    const t = need(api.scriptSettings?.tail_consumers, "tail_consumers");
    if (t !== null && !Array.isArray(t)) throw new CouldNotCheck(`tail_consumers is ${JSON.stringify(t)}`);
    add(t?.length ? FAIL : PASS, "The Worker has no tail consumers", `tail_consumers: ${JSON.stringify(t)}`);
  });
  guard("Workers Logs and traces are off", () => {
    const o = need(api.scriptSettings?.observability, "observability");
    if (o === null) return add(PASS, "Workers Logs and traces are off", "observability: null");
    if (typeof o !== "object" || typeof o.enabled !== "boolean") throw new CouldNotCheck(`observability is ${JSON.stringify(o)}`);
    const on = o.enabled || o.logs?.enabled === true || o.traces?.enabled === true;
    add(on ? FAIL : PASS, "Workers Logs and traces are off", `observability: ${JSON.stringify(o)}`);
  });
  guard("No live tail session is open", () => {
    if (api.tails === "forbidden") {
      return add(NOT_CHECKED, "No live tail session is open", "Not checked: the token may not list tails (Cloudflare accepts Workers Tail Read, which can also start one, or one of the newer read-only Workers roles; README.md).");
    }
    const t = need(api.tails, "the tail sessions");
    add(t.length ? FAIL : PASS, "No live tail session is open", `${t.length} open`);
  });

  guard("Every deployment since the previous record ran verified code", () => {
    if (!facts.previous) return add(NOT_CHECKED, "Every deployment since the previous record ran verified code", "Not checked: there is no earlier record that verified a version.");
    const known = new Set([facts.previous.verified_version, api.verifiedVersion].filter(Boolean));
    const since = need(api.history, "the deployment history").filter((d) => d.created_on > facts.previous.checked_at);
    const bad = since.filter((d) => d.versions.length !== 1 || d.versions[0].percentage !== 100 || !known.has(d.versions[0].version_id));
    add(
      bad.length ? FAIL : PASS,
      "Every deployment since the previous record ran verified code",
      bad.length
        ? bad.map((d) => `${d.created_on}: ${d.versions.map((v) => `${v.version_id} at ${v.percentage}% (says ${api.commitOf?.[v.version_id] ?? "?"})`).join(", ")}`).join("; ")
        : `${since.length} deployment(s) since ${facts.previous.checked_at}, each of a verified version`,
    );
  });

  if (api.logpush == null) {
    add(NOT_CHECKED, "Logpush jobs on the account and the zones", "Not checked: Cloudflare lets only a token with Logs Write list Logpush jobs, and that permission can also create them, so this check's token does not have it.");
  } else {
    const all = [
      ...api.logpush.account.map((j) => ({ ...j, where: "account" })),
      ...Object.entries(api.logpush.zones).flatMap(([z, jobs]) => jobs.map((j) => ({ ...j, where: z }))),
    ];
    const on = all.filter((j) => j.enabled);
    add(on.length ? FAIL : PASS, "No Logpush job is on, on the account or the zones", all.length ? all.map((j) => `${j.where} job ${j.id} ${j.dataset} ${j.enabled ? "on" : "off"}`).join("; ") : "no jobs");
  }
  return items;
}

export function report(facts, items, extra = {}) {
  return {
    result: overall(items),
    url: facts.url,
    commit: facts.commit,
    toolchain: facts.built?.toolchain ?? null,
    verified_version:
      items.some((i) => i.name.startsWith("The running code is the build") && i.status === PASS) &&
      items.some((i) => i.name.startsWith("The deployment:") && i.status === PASS)
        ? facts.api?.verifiedVersion ?? null
        : null,
    ...extra,
    items,
  };
}

const HEADLINE = { [PASS]: "Pass", [PASS_PARTLY]: "Pass, with items not checked", [FAIL]: "Fail", [COULD_NOT]: "Could not check" };

export function markdown(r) {
  const lines = [
    `## ${HEADLINE[r.result] ?? r.result}: ${r.url} runs commit ${r.commit}`,
    "",
    ...(r.toolchain ? [`Built with wrangler ${r.toolchain.wrangler}, esbuild ${r.toolchain.esbuild}, Node ${r.toolchain.node}.`, ""] : []),
    ...(r.reason ? [`${r.reason}`, ""] : []),
    "| Result | Check | Detail |",
    "|---|---|---|",
    ...(r.items ?? []).map((i) => `| ${i.status} | ${i.name} | ${i.detail.replaceAll("|", "\\|")} |`),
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

class ApiError extends Error {
  constructor(path, status, text) {
    super(`GET ${path}: HTTP ${status} ${text.slice(0, 300)}`);
    this.status = status;
  }
}

/** A GET against the API: JSON answers must say success: true; the download comes back raw. */
function apiClient(token) {
  return async (path, { raw = false } = {}) => {
    const res = await fetch(API + path, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new ApiError(path, res.status, await res.text());
    if (raw) return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") };
    const json = await res.json();
    if (json.success !== true) throw new CouldNotCheck(`GET ${path}: success is ${JSON.stringify(json.success)}`);
    return json;
  };
}

/** Recorded answers, keyed by path, in place of the API (--api-answers). */
function replayClient(answers) {
  return async (path, { raw = false } = {}) => {
    const key = path.split("?")[0];
    const a = answers.get[key];
    if (a === undefined) throw new CouldNotCheck(`no recorded answer for GET ${key}`);
    if (a.status && a.status !== 200) throw new ApiError(key, a.status, a.text ?? "");
    if (raw) return a;
    if (a.success !== true) throw new CouldNotCheck(`GET ${key}: success is ${JSON.stringify(a.success)}`);
    return a;
  };
}

/** What the Cloudflare API says, in the shape `judge` reads. */
export async function readApi(get, { account, worker, hostnames, logpushGet }) {
  const W = `/accounts/${account}/workers/scripts/${worker}`;
  const deployments = async () => {
    const all = [];
    for (let page = 1; ; page++) {
      const answer = await get(`${W}/deployments?page=${page}`);
      all.push(...need(answer.result?.deployments, "deployments"));
      const pages = answer.result_info?.total_pages ?? 1;
      if (page >= pages) return all;
      if (page >= 20) throw new CouldNotCheck(`the deployment history has more than ${page} pages`);
    }
  };
  const newestFirst = (list) => [...list].sort((a, b) => (a.created_on < b.created_on ? 1 : -1));

  const history = newestFirst(await deployments());
  const deployment = history[0];
  const deployed = deployment?.versions?.length === 1 ? deployment.versions[0].version_id : null;
  const versions = need((await get(`${W}/versions?per_page=1`)).result?.items, "versions");
  const versionAnswer = deployed ? need((await get(`${W}/versions/${deployed}`)).result, "the version") : null;
  const download = await get(W, { raw: true });
  const running = download.modules ?? (await modulesFromDownload(download.body, download.contentType));
  const after = newestFirst(await deployments())[0];

  const domains = need((await get(`/accounts/${account}/workers/domains`)).result, "custom domains");
  const zoneIds = {};
  for (const h of hostnames) {
    const d = domains.find((x) => x.hostname === h);
    if (d) zoneIds[d.zone_name] = d.zone_id;
  }
  const routes = {};
  for (const [name, id] of Object.entries(zoneIds)) routes[name] = (await get(`/zones/${id}/workers/routes`)).result;

  let tails;
  try {
    tails = (await get(`${W}/tails`)).result;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 403) throw e;
    tails = "forbidden";
  }

  const commitOf = {};
  for (const d of history) {
    for (const v of d.versions ?? []) {
      if (commitOf[v.version_id] !== undefined) continue;
      const detail = v.version_id === deployed ? versionAnswer : (await get(`${W}/versions/${v.version_id}`).catch(() => null))?.result;
      commitOf[v.version_id] = detail?.resources?.bindings?.find((b) => b.name === "RELAY_COMMIT")?.text ?? "?";
    }
  }

  let logpush = null;
  if (logpushGet) {
    const jobs = async (path) => (await logpushGet(path)).result.map((j) => ({ id: j.id, dataset: j.dataset, enabled: j.enabled }));
    logpush = { account: await jobs(`/accounts/${account}/logpush/jobs`), zones: {} };
    for (const [name, id] of Object.entries(zoneIds)) logpush.zones[name] = await jobs(`/zones/${id}/logpush/jobs`);
  }

  const r = versionAnswer?.resources;
  return {
    deployment,
    deploymentAfter: after?.id,
    newestVersion: versions[0]?.id,
    verifiedVersion: deployed,
    version: versionAnswer && {
      bindings: r?.bindings,
      compatibility_date: r?.script_runtime?.compatibility_date,
      migration_tag: r?.script_runtime?.migration_tag,
      assets: r?.script_runtime?.assets,
    },
    running,
    domains: domains.map((d) => ({ hostname: d.hostname, service: d.service, environment: d.environment, zone_name: d.zone_name })),
    routes,
    subdomain: (await get(`${W}/subdomain`)).result,
    settings: (await get(`${W}/settings`)).result,
    scriptSettings: (await get(`${W}/script-settings`)).result,
    schedules: need((await get(`${W}/schedules`)).result, "schedules").schedules,
    tails,
    history,
    commitOf,
    logpush,
  };
}

/** The commit's files, read from git objects (data only; nothing of the commit runs). */
function gitRepo(repo) {
  const git = (args, encoding = "utf8") => {
    const run = spawnSync("git", args, { cwd: repo, encoding, env: minimalEnv(), maxBuffer: 64 << 20 });
    return { ok: run.status === 0, out: run.stdout };
  };
  return {
    isOnMain: (commit) => git(["merge-base", "--is-ancestor", commit, "origin/main"]).ok,
    head: () => git(["rev-parse", "HEAD"]).out.trim(),
    file: (commit, path) => {
      const r = git(["cat-file", "blob", `${commit}:${path}`], "buffer");
      if (!r.ok) throw new Error(`${path} is not in ${commit}`);
      return r.out;
    },
    files: (commit, dir) => {
      const r = git(["ls-tree", "-r", "-z", "--name-only", commit, "--", dir]);
      return r.ok ? r.out.split("\0").filter(Boolean).sort() : [];
    },
  };
}

async function readHealth(url) {
  const res = await fetch(`${url}/health`, { redirect: "manual" });
  const commit = res.ok ? (await res.json()).commit : null;
  if (!COMMIT.test(commit ?? "")) throw new CouldNotCheck(`/health reports ${JSON.stringify(commit)}, not a 40-hex commit`);
  return commit;
}

/** Each file of the commit's public/ with its SHA-256 there, as served, and the served headers. */
async function readAssets(url, repo, commit) {
  const assets = [];
  for (const file of repo.files(commit, "public")) {
    const path = file.slice("public/".length);
    if (path.split("/").pop().startsWith("_")) continue;
    const local = sha256(repo.file(commit, file));
    const urlPath = path.replace(/(^|\/)index\.html$/, "$1").split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`${url}/${urlPath}`, { headers: { "accept-encoding": "identity" }, redirect: "manual" });
    const served = res.ok ? sha256(Buffer.from(await res.arrayBuffer())) : `HTTP ${res.status}`;
    assets.push({ path, local, served, headers: Object.fromEntries(res.headers) });
  }
  return assets;
}

/** The build job's hand-over, checked for shape: it comes from a job that ran the deployed commit's tools. */
function readBuilt(file) {
  let built;
  try {
    built = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new CouldNotCheck(`the build job's result is not readable JSON (${e.message})`);
  }
  const hashes = Object.entries(built?.modules ?? {});
  const ok = COMMIT.test(built?.commit ?? "") && hashes.length > 0 && hashes.every(([n, h]) => typeof n === "string" && /^[0-9a-f]{64}$/.test(h)) &&
    ["wrangler", "esbuild", "node"].every((k) => typeof built?.toolchain?.[k] === "string");
  if (!ok) throw new CouldNotCheck("the build job's result is not {commit, modules: {name: sha256}, toolchain}");
  return { commit: built.commit, modules: Object.fromEntries(hashes), toolchain: { wrangler: built.toolchain.wrangler, esbuild: built.toolchain.esbuild, node: built.toolchain.node } };
}

const arg = (argv, name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};

async function runOnce(argv, opts) {
  const { url, worker, hostnames, noApi } = opts;
  const repoDir = noApi ? resolve(arg(argv, "--root", ".")) : resolve(".");
  const repo = gitRepo(repoDir);
  const before = noApi ? await readHealth(url) : arg(argv, "--commit");
  if (!COMMIT.test(before ?? "")) throw new CouldNotCheck(`the commit given is ${JSON.stringify(before)}, not a 40-hex commit`);
  const facts = { url, worker, hostnames, commit: before, previous: null, api: null };
  facts.onMain = repo.isOnMain(before);
  if (!facts.onMain) return facts;

  facts.config = parseJsonc(repo.file(before, "wrangler.jsonc").toString("utf8"));
  facts.headersFile = repo.file(before, "public/_headers").toString("utf8");
  if (noApi) {
    const head = repo.head();
    if (head !== before) throw new CouldNotCheck(`the checkout is ${head}, /health reports ${before}: check out that commit first`);
    facts.built = { commit: head, ...build(repoDir, resolve(arg(argv, "--outdir", join(repoDir, ".wrangler", "bundle")))) };
  } else {
    facts.built = readBuilt(need(arg(argv, "--built"), "--built"));
    if (arg(argv, "--previous")) facts.previous = JSON.parse(readFileSync(arg(argv, "--previous"), "utf8"));
    const answers = arg(argv, "--api-answers");
    const get = answers ? replayClient(JSON.parse(readFileSync(answers, "utf8"))) : apiClient(process.env.CLOUDFLARE_READ_TOKEN);
    const account = answers ? JSON.parse(readFileSync(answers, "utf8")).account : process.env.CLOUDFLARE_ACCOUNT_ID;
    const logpushGet = process.env.CLOUDFLARE_LOGPUSH_TOKEN ? apiClient(process.env.CLOUDFLARE_LOGPUSH_TOKEN) : null;
    facts.health = { before: await readHealth(url) };
    facts.api = await readApi(get, { account, worker, hostnames, logpushGet });
  }
  facts.assets = await readAssets(url, repo, before);
  facts.health = { before: noApi ? before : facts.health.before, after: await readHealth(url) };
  return facts;
}

async function main(argv) {
  const noApi = argv.includes("--no-api");
  const opts = {
    noApi,
    url: arg(argv, "--url", "https://chessfax.com").replace(/\/$/, ""),
    worker: arg(argv, "--worker", "chessfax"),
    hostnames: arg(argv, "--hostnames", "chessfax.com,chess-relay.yarosz.com").split(","),
  };
  const stamp = {
    checked_at: new Date().toISOString(),
    run_url: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    checker_commit: gitRepo(resolve(fileURLToPath(import.meta.url), "..", "..")).head(),
    mode: noApi ? "public half (--no-api)" : arg(argv, "--api-answers") ? "replayed API answers" : "API",
  };

  let r;
  try {
    let facts = await runOnce(argv, opts);
    let items = judge(facts);
    const moved = items.some((i) => i.name.startsWith("/health named") && i.status === COULD_NOT) ||
      items.some((i) => i.status === COULD_NOT && /changed to .* during the run/.test(i.detail));
    if (moved) {
      facts = await runOnce(argv, opts);
      items = judge(facts);
    }
    r = report(facts, items, stamp);
  } catch (e) {
    if (!(e instanceof CouldNotCheck) && !(e instanceof ApiError) && !(e instanceof TypeError)) throw e;
    r = { result: COULD_NOT, url: opts.url, commit: arg(argv, "--commit") ?? null, toolchain: null, verified_version: null, ...stamp, reason: e.message, items: [] };
  }

  process.stdout.write(markdown(r));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown(r));
  if (arg(argv, "--record")) writeFileSync(arg(argv, "--record"), JSON.stringify(r, null, 2) + "\n");
  process.exitCode = { [PASS]: 0, [PASS_PARTLY]: 0, [FAIL]: 1 }[r.result] ?? 2;
}

async function selfTest() {
  const commit = "c".repeat(40);
  const config = parseJsonc(`// a comment
  { "name": "w", "compatibility_date": "2026-08-01", /* block */ "triggers": { "crons": ["*/5 * * * *"] },
    "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": ["/health", "/v*"] },
    "durable_objects": { "bindings": [ { "name": "GAME", "class_name": "Game" }, ] },
    "migrations": [ { "tag": "v1" } ], "url": "https://x//y" }`);
  const headersFile = "# c\n/*\n  X-Frame-Options: DENY\n";
  const bindings = [
    { type: "durable_object_namespace", name: "GAME", class_name: "Game", namespace_id: "n" },
    { type: "assets", name: "ASSETS" },
    { type: "plain_text", name: "RELAY_COMMIT", text: commit },
  ];
  const deployment = { id: "d1", created_on: "2026-12-06T00:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] };
  const good = {
    url: "https://relay.example", worker: "w", hostnames: ["relay.example", "old.example"], commit, onMain: true,
    built: { commit, modules: { "index.js": "a".repeat(64) }, toolchain: { wrangler: "w", esbuild: "e", node: "n" } },
    health: { before: commit, after: commit }, config, headersFile,
    assets: [{ path: "index.html", local: "1", served: "1", headers: { "x-frame-options": "DENY" } }],
    previous: { checked_at: "2026-12-05T00:00:00Z", verified_version: "v0" },
    api: {
      deployment, deploymentAfter: "d1", newestVersion: "v1", verifiedVersion: "v1",
      version: { bindings, compatibility_date: "2026-08-01", migration_tag: "v1", assets: { raw_headers: headersFile, raw_run_worker_first: ["/health", "/v*"] } },
      running: { "index.js": "a".repeat(64) },
      domains: [
        { hostname: "relay.example", service: "w", environment: "production" },
        { hostname: "old.example", service: "w", environment: "production" },
        { hostname: "other.example", service: "other", environment: "production" },
      ],
      routes: { "relay.example": [], "old.example": [] },
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-08-01", compatibility_flags: [] },
      scriptSettings: { logpush: false, tail_consumers: null, observability: null },
      schedules: [{ cron: "*/5 * * * *" }],
      tails: [], history: [deployment, { ...deployment, id: "d0", created_on: "2026-12-04T00:00:00Z", versions: [{ version_id: "v0", percentage: 100 }] }],
      commitOf: { v1: commit, v0: "b".repeat(40) }, logpush: null,
    },
  };
  const api = (patch) => ({ ...good, api: { ...good.api, ...patch } });
  const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
  const cases = [
    ["everything the same, Logpush jobs unreadable", good, PASS_PARTLY],
    ["everything the same, Logpush jobs read and off", api({ logpush: { account: [], zones: {} } }), PASS],
    ["a commit not on main", { ...good, onMain: false }, FAIL],
    ["/health changed during the run", { ...good, health: { before: commit, after: "d".repeat(40) } }, COULD_NOT],
    ["a build of another commit", { ...good, built: { ...good.built, commit: "e".repeat(40) } }, COULD_NOT],
    ["a changed build", api({ running: { "index.js": "b".repeat(64) } }), FAIL],
    ["an extra running module", api({ running: { ...good.api.running, "x.js": "1" } }), FAIL],
    ["a changed page file", { ...good, assets: [{ ...good.assets[0], served: "2" }] }, FAIL],
    ["a page file not served", { ...good, assets: [{ ...good.assets[0], served: "HTTP 404" }] }, FAIL],
    ["a missing page header", { ...good, assets: [{ ...good.assets[0], headers: {} }] }, FAIL],
    ["a second version in the deployment", api({ deployment: { ...deployment, versions: [{ version_id: "v1", percentage: 90 }, { version_id: "v9", percentage: 10 }] } }), FAIL],
    ["a newer version uploaded, not deployed", api({ newestVersion: "v2" }), COULD_NOT],
    ["the deployment changed during the run", api({ deploymentAfter: "d2" }), COULD_NOT],
    ["a hostname bound to another Worker", api({ domains: [good.api.domains[0], { ...good.api.domains[1], service: "evil" }] }), FAIL],
    ["a hostname with no custom domain", api({ domains: [good.api.domains[0]] }), FAIL],
    ["an extra hostname bound to the Worker", api({ domains: [...good.api.domains, { hostname: "x.example", service: "w", environment: "production" }] }), FAIL],
    ["a route present", api({ routes: { "relay.example": [{ id: "r", pattern: "relay.example/*", script: "evil" }], "old.example": [] } }), FAIL],
    ["a workers.dev address", api({ subdomain: { enabled: true } }), FAIL],
    ["a Durable Object of another Worker", api({ version: { ...good.api.version, bindings: [...bindings.slice(1), { ...bindings[0], script_name: "evil" }] } }), FAIL],
    ["a service binding", api({ version: { ...good.api.version, bindings: [...bindings, { type: "service", name: "S", service: "evil" }] } }), FAIL],
    ["a missing binding", api({ version: { ...good.api.version, bindings: bindings.slice(1) } }), FAIL],
    ["RELAY_COMMIT not the commit", api({ version: { ...good.api.version, bindings: [...bindings.slice(0, 2), { ...bindings[2], text: "unknown" }] } }), FAIL],
    ["another compatibility date", api({ settings: { ...good.api.settings, compatibility_date: "2025-01-01" } }), FAIL],
    ["a compatibility flag", api({ settings: { ...good.api.settings, compatibility_flags: ["nodejs_compat"] } }), FAIL],
    ["another cron", api({ schedules: [{ cron: "* * * * *" }] }), FAIL],
    ["another _headers", api({ version: { ...good.api.version, assets: { ...good.api.version.assets, raw_headers: "/*\n" } } }), FAIL],
    ["Logpush on for the Worker", api({ scriptSettings: { ...good.api.scriptSettings, logpush: true } }), FAIL],
    ["logpush absent", api({ scriptSettings: without(good.api.scriptSettings, "logpush") }), COULD_NOT],
    ["logpush null", api({ scriptSettings: { ...good.api.scriptSettings, logpush: null } }), COULD_NOT],
    ["a tail consumer", api({ scriptSettings: { ...good.api.scriptSettings, tail_consumers: [{ service: "t" }] } }), FAIL],
    ["tail_consumers empty", api({ scriptSettings: { ...good.api.scriptSettings, tail_consumers: [] } }), PASS_PARTLY],
    ["tail_consumers absent", api({ scriptSettings: without(good.api.scriptSettings, "tail_consumers") }), COULD_NOT],
    ["Workers Logs on", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: true } } }), FAIL],
    ["Workers Logs off", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false } } }), PASS_PARTLY],
    ["only traces on", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, traces: { enabled: true } } } }), FAIL],
    ["observability absent", api({ scriptSettings: without(good.api.scriptSettings, "observability") }), COULD_NOT],
    ["observability with no enabled field", api({ scriptSettings: { ...good.api.scriptSettings, observability: { logs: {} } } }), COULD_NOT],
    ["settings absent", api({ settings: undefined }), COULD_NOT],
    ["a live tail", api({ tails: [{ id: "t" }] }), FAIL],
    ["tails unreadable", api({ tails: "forbidden" }), PASS_PARTLY],
    ["an unverified deployment between two runs", api({ history: [deployment, { id: "dx", created_on: "2026-12-05T12:00:00Z", versions: [{ version_id: "vx", percentage: 100 }] }] }), FAIL],
    ["no previous record", { ...good, previous: null }, PASS_PARTLY],
    ["a zone Logpush job on", api({ logpush: { account: [], zones: { z: [{ id: 2, dataset: "http_requests", enabled: true }] } } }), FAIL],
    ["the public half only", { ...good, api: null }, PASS_PARTLY],
  ];
  let failed = 0;
  for (const [name, facts, expected] of cases) {
    const got = overall(judge(facts));
    if (got !== expected) failed++;
    console.log(`${got === expected ? "ok  " : "FAIL"} ${name}: ${got}`);
  }
  const r = report(good, judge(good));
  const shown = r.verified_version === "v1" && !JSON.stringify(r).includes("other.example");
  if (!shown) failed++;
  console.log(`${shown ? "ok  " : "FAIL"} a pass records the verified version and publishes no other Worker's hostname`);
  const head = markdown(report(good, judge(good))).split("\n")[0];
  const partly = head.startsWith("## Pass, with items not checked:");
  if (!partly) failed++;
  console.log(`${partly ? "ok  " : "FAIL"} the heading says "Pass, with items not checked" when an item was not checked`);
  const jsonc = config.url === "https://x//y" && config.durable_objects.bindings.length === 1;
  if (!jsonc) failed++;
  console.log(`${jsonc ? "ok  " : "FAIL"} wrangler.jsonc comments and trailing commas are read, "//" inside a string kept`);

  const js = "var x = 1;\nexport default { fetch() { return new Response(\"é\") } };\n";
  const multipart = `--B\r\nContent-Disposition: form-data; name="index.js"; filename="index.js"\r\nContent-Type: application/javascript+module\r\n\r\n${js}\r\n--B--\r\n`;
  const parsed = await modulesFromDownload(Buffer.from(multipart, "utf8"), "multipart/form-data; boundary=B");
  const same = parsed["index.js"] === sha256(Buffer.from(js, "utf8")) && Object.keys(parsed).length === 1;
  if (!same) failed++;
  console.log(`${same ? "ok  " : "FAIL"} a downloaded module's bytes hash as uploaded`);
  const bare = multipart.replace('; filename="index.js"', "");
  const sameBare = (await modulesFromDownload(Buffer.from(bare, "utf8"), "multipart/form-data; boundary=B"))["index.js"] === sha256(Buffer.from(js, "utf8"));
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
    console.error(e.stack ?? e.message);
    process.exitCode = 2;
  });
}
