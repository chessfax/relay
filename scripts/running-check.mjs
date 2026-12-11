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
//       --built-past <file>    the build job's builds of the commits past deployments say they run
//       --api-answers <file>   replay recorded API answers instead of calling the API
//       --record <file>        also write the result as JSON
//   node scripts/running-check.mjs --no-api --root <checkout of the deployed commit, after npm ci>
//       The public half, which anyone can repeat: /health, the commit is on origin/main, a build
//       of it, and the served files and headers. Builds with the checkout's own wrangler.
//   node scripts/running-check.mjs --past-commits --previous <file>
//       Print, as a JSON array, the commits (RELAY_COMMIT) of the versions deployed since that
//       record, for the build job to build. Prints [] when there is nothing to list.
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
/** The most past commits the build job builds in one run (.github/workflows/running-check.yml). */
export const MAX_PAST_BUILDS = 6;
const STEP12 = "Every deployment since the previous record ran verified code";
/** The deployments step 12 judges: those made after the previous record. */
const deployedSince = (history, previous) => history.filter((d) => d.created_on > previous.checked_at);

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

/**
 * The secret names a wrangler.jsonc's top-level `secrets.required` lists. The check takes them from
 * the checker's own commit on main, not the deployed one: secrets are installed with `wrangler secret
 * put`, outside any deploy, so which ones must exist is main's policy.
 */
export function requiredSecrets(config) {
  const names = config.secrets?.required ?? [];
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string")) throw new CouldNotCheck("the checker's wrangler.jsonc secrets.required is not a list of names");
  return names;
}

/** The bindings wrangler.jsonc's top level declares, plus [secrets] as secret_text, in the API's shape. */
export function declaredBindings(config, commit, secrets) {
  const known = new Set(["durable_objects", "analytics_engine_datasets", "assets", "ratelimits", "vars", "d1_databases"]);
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
  for (const b of config.d1_databases ?? []) out.push({ type: "d1", name: b.binding });
  for (const [name, value] of Object.entries(config.vars ?? {})) {
    out.push(typeof value === "string" ? { type: "plain_text", name, text: value } : { type: "json", name, json: value });
  }
  for (const name of secrets) out.push({ type: "secret_text", name });
  out.push({ type: "plain_text", name: "RELAY_COMMIT", text: commit });
  return out;
}

/**
 * A running binding in the declared shape; ids Cloudflare assigns (namespace_id of a DO, a D1
 * database's id) are left out. wrangler.jsonc names a D1 database, not its id, so only the binding's
 * name is compared.
 */
function comparable(b, worker) {
  switch (b.type) {
    case "durable_object_namespace":
      return { type: b.type, name: b.name, class_name: b.class_name, ...(b.script_name && b.script_name !== worker ? { script_name: b.script_name } : {}) };
    case "analytics_engine":
      return { type: b.type, name: b.name, dataset: b.dataset };
    case "assets":
    case "d1":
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

/** JSON with every object's keys sorted, at every depth, so equal values give equal strings. */
export function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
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

  if (facts.hasRedirects) {
    add(COULD_NOT, "The commit has no public/_redirects", "The commit has public/_redirects. Workers Static Assets reads it as configuration, and this check does not compare it (scripts/public-files-check.sh refuses one).");
  }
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
    if (need(api.newestVersionAfter, "the newest version after the download") !== api.newestVersion) {
      throw new CouldNotCheck(`${detail}; the newest uploaded version was ${api.newestVersion} before the download and ${api.newestVersionAfter} after it, so the downloaded code may be either`);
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
    const total = need(api.domainsTotal, "the custom domains' total_count");
    if (total !== domains.length) throw new CouldNotCheck(`the custom domain list holds ${domains.length} of ${total}, and the API has no page parameter for it`);
    for (const d of domains) if (typeof need(d.enabled, `enabled of ${d.hostname}`) !== "boolean") throw new CouldNotCheck(`enabled of a custom domain is ${JSON.stringify(d.enabled)}`);
    const ours = domains.filter((d) => d.service === facts.worker && d.enabled);
    const problems = [];
    for (const h of facts.hostnames) {
      const d = domains.find((x) => x.hostname === h);
      if (!d) problems.push(`${h}: no custom domain`);
      else if (d.service !== facts.worker) problems.push(`${h}: bound to another Worker`);
      else if (d.enabled !== true) problems.push(`${h}: custom domain not enabled`);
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
    if (!Array.isArray(facts.secrets)) throw new CouldNotCheck("the checker's list of required secrets was not read");
    const declared = declaredBindings(facts.config, facts.commit, facts.secrets);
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
    const parts = ["logs", "traces", "agents", "issues"].filter((k) => o[k] != null);
    for (const k of parts) {
      if (typeof o[k] !== "object" || typeof o[k].enabled !== "boolean") throw new CouldNotCheck(`observability.${k} is ${JSON.stringify(o[k])}`);
      if (o[k].destinations !== undefined && !Array.isArray(o[k].destinations)) throw new CouldNotCheck(`observability.${k}.destinations is ${JSON.stringify(o[k].destinations)}`);
    }
    const on = [
      ...(o.enabled ? ["observability"] : []),
      ...parts.filter((k) => o[k].enabled),
      ...parts.filter((k) => o[k].destinations?.length).map((k) => `${k} destinations`),
    ];
    add(on.length ? FAIL : PASS, "Workers Logs and traces are off", `${on.length ? `on: ${on.join(", ")}; ` : ""}observability: ${JSON.stringify(o)}`);
  });
  guard("No live tail session is open", () => {
    if (api.tails === "forbidden") {
      return add(NOT_CHECKED, "No live tail session is open", "Not checked: the token may not list tails (Cloudflare accepts Workers Tail Read, which can also start one, or one of the newer read-only Workers roles; README.md).");
    }
    const t = need(api.tails, "the tail sessions");
    add(t.length ? FAIL : PASS, "No live tail session is open", `${t.length} open`);
  });

  guard(STEP12, () => {
    if (facts.historyError) throw new CouldNotCheck(`the deployments since the previous record could not be listed for the build: ${facts.historyError}`);
    if (!facts.previous) return add(NOT_CHECKED, STEP12, "Not checked: there is no earlier record that verified a version.");
    const prev = facts.previous;
    const history = need(api.history, "the deployment history");
    if (!history.length || history.at(-1).created_on > prev.checked_at) {
      throw new CouldNotCheck(`the deployment history Cloudflare lists starts at ${history.at(-1)?.created_on ?? "(none)"}, after the previous record (${prev.checked_at}), so it may be cut short`);
    }
    const codes = api.codes ?? {};
    const expected = { ...facts.built.modules, ...(facts.headersFile != null ? { _headers: sha256(Buffer.from(facts.headersFile, "utf8")) } : {}) };
    const sameCode = (id) => codes[id] != null && (canon(codes[id]) === canon(expected) || (codes[prev.verified_version] != null && canon(codes[id]) === canon(codes[prev.verified_version])));
    const says = (id) => api.commitOf?.[id] ?? "?";
    const verdict = (d) => {
      if (d.versions.length !== 1 || d.versions[0].percentage !== 100) return "split";
      const id = d.versions[0].version_id;
      if (id === api.verifiedVersion || id === prev.verified_version) return "verified";
      if (sameCode(id)) return "same code";
      const own = COMMIT.test(says(id)) ? facts.commits?.[says(id)] : undefined;
      if (own && !own.onMain) return "commit not on main";
      if (codes[id] == null) return "unread";
      if (!own) return "no commit";
      if (!own.expected) return "commit not built";
      return canon(codes[id]) === canon(own.expected) ? "its commit's build" : "not its commit's build";
    };
    const OUTCOME = { verified: PASS, "same code": PASS, "its commit's build": PASS, unread: COULD_NOT, "commit not built": COULD_NOT };
    const since = deployedSince(history, prev).map((d) => ({ d, v: verdict(d) }));
    const withOutcome = (o) => since.filter(({ v }) => (OUTCOME[v] ?? FAIL) === o);
    const show = (list) => list.map(({ d, v }) => `${d.created_on}: ${d.versions.map((x) => `${x.version_id} at ${x.percentage}% (says ${says(x.version_id)})`).join(", ")}: ${v}`).join("; ");
    if (withOutcome(FAIL).length) return add(FAIL, STEP12, `not of verified code: ${show(withOutcome(FAIL))}`);
    if (withOutcome(COULD_NOT).length) throw new CouldNotCheck(`the code of these versions could not be read, or their commit was not built in this run: ${show(withOutcome(COULD_NOT))}`);
    const same = since.filter(({ v }) => v === "same code").map(({ d }) => d.versions[0].version_id);
    const built = since.filter(({ v }) => v === "its commit's build").map(({ d }) => `${d.versions[0].version_id} of ${says(d.versions[0].version_id)}`);
    add(PASS, STEP12, [
      `${since.length} deployment(s) since ${prev.checked_at}, each of a verified version`,
      ...(same.length ? [`of another version with the same modules and _headers (${same.join(", ")})`] : []),
      ...(built.length ? [`of a version whose modules and _headers equal a build of the commit on main it names (${built.join(", ")})`] : []),
    ].join(" or "));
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
    built_modules: facts.built?.modules ?? null,
    verified_version:
      items.some((i) => i.name.startsWith("The running code is the build") && i.status === PASS) &&
      items.some((i) => i.name.startsWith("The deployment:") && i.status === PASS) &&
      items.some((i) => i.name === STEP12 && (i.status === PASS || i.status === NOT_CHECKED))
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
    ...(r.built_modules ? [...Object.entries(r.built_modules).map(([n, h]) => `- built \`${n}\`: ${h}`), ""] : []),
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

/** Every deployment Cloudflare lists for the Worker, newest first. */
async function listDeployments(get, W) {
  const all = [];
  for (let page = 1; ; page++) {
    const answer = await get(`${W}/deployments?page=${page}`);
    all.push(...need(answer.result?.deployments, "deployments"));
    const pages = answer.result_info?.total_pages ?? 1;
    if (page >= pages) break;
    if (page >= 20) throw new CouldNotCheck(`the deployment history has more than ${page} pages`);
  }
  return all.sort((a, b) => (a.created_on < b.created_on ? 1 : -1));
}

const relayCommitOf = (version) => version?.resources?.bindings?.find((b) => b.name === "RELAY_COMMIT")?.text ?? "?";

/**
 * The distinct 40-hex commits that the versions deployed (whole) since `previous` name in
 * RELAY_COMMIT, newest first: what the build job builds so that step 12 can compare their code.
 */
export async function pastCommits(get, { account, worker, previous }) {
  const W = `/accounts/${account}/workers/scripts/${worker}`;
  const history = await listDeployments(get, W);
  const current = history[0]?.versions?.[0]?.version_id;
  const ids = deployedSince(history, previous)
    .filter((d) => d.versions?.length === 1)
    .map((d) => d.versions[0].version_id)
    .filter((id) => id !== current && id !== previous.verified_version);
  const commits = [];
  for (const id of new Set(ids)) {
    const c = relayCommitOf((await get(`${W}/versions/${id}`)).result);
    if (COMMIT.test(c) && !commits.includes(c)) commits.push(c);
  }
  return commits;
}

/** What the Cloudflare API says, in the shape `judge` reads. */
export async function readApi(get, { account, worker, hostnames, logpushGet, previous = null }) {
  const W = `/accounts/${account}/workers/scripts/${worker}`;
  const newest = async () => need((await get(`${W}/versions?per_page=1`)).result?.items, "versions")[0]?.id;
  const codeOf = async (id) => {
    const modules = need((await get(`/accounts/${account}/workers/workers/${worker}/versions/${id}?include=modules`)).result?.modules, `the modules of version ${id}`);
    return Object.fromEntries(modules.map((m) => [m.name, sha256(Buffer.from(need(m.content_base64, `the content of ${m.name} in ${id}`), "base64"))]));
  };
  const history = await listDeployments(get, W);
  const deployment = history[0];
  const deployed = deployment?.versions?.length === 1 ? deployment.versions[0].version_id : null;
  const newestVersion = await newest();
  const versionAnswer = deployed ? need((await get(`${W}/versions/${deployed}`)).result, "the version") : null;
  const download = await get(W, { raw: true });
  const running = download.modules ?? (await modulesFromDownload(download.body, download.contentType));
  const newestVersionAfter = await newest();
  const after = (await listDeployments(get, W))[0];

  const domainsAnswer = await get(`/accounts/${account}/workers/domains`);
  const domains = need(domainsAnswer.result, "custom domains");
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
      commitOf[v.version_id] = relayCommitOf(detail);
    }
  }

  const codes = {};
  if (previous) {
    const unknown = deployedSince(history, previous)
      .filter((d) => d.versions?.length === 1)
      .map((d) => d.versions[0].version_id)
      .filter((id) => id !== deployed && id !== previous.verified_version);
    const ids = [...new Set(unknown)];
    if (ids.length && previous.verified_version) ids.push(previous.verified_version);
    for (const id of ids) {
      try {
        codes[id] = await codeOf(id);
      } catch (e) {
        if (!(e instanceof ApiError) && !(e instanceof CouldNotCheck)) throw e;
        codes[id] = null;
      }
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
    newestVersion,
    newestVersionAfter,
    verifiedVersion: deployed,
    version: versionAnswer && {
      bindings: r?.bindings,
      compatibility_date: r?.script_runtime?.compatibility_date,
      migration_tag: r?.script_runtime?.migration_tag,
      assets: r?.script_runtime?.assets,
    },
    running,
    domains: domains.map((d) => ({ hostname: d.hostname, service: d.service, enabled: d.enabled, zone_name: d.zone_name })),
    domainsTotal: domainsAnswer.result_info?.total_count,
    routes,
    subdomain: (await get(`${W}/subdomain`)).result,
    settings: (await get(`${W}/settings`)).result,
    scriptSettings: (await get(`${W}/script-settings`)).result,
    schedules: need((await get(`${W}/schedules`)).result, "schedules").schedules,
    tails,
    history,
    commitOf,
    codes,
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
    if (path === "_headers" || path === "_redirects") continue;
    const local = sha256(repo.file(commit, file));
    const urlPath = path.replace(/(^|\/)index\.html$/, "$1").split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`${url}/${urlPath}`, { headers: { "accept-encoding": "identity" }, redirect: "manual" });
    const served = res.ok ? sha256(Buffer.from(await res.arrayBuffer())) : `HTTP ${res.status}`;
    assets.push({ path, local, served, headers: Object.fromEntries(res.headers) });
  }
  return assets;
}

const MODULE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}){0,4}$/;
const TOOL_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,40})?$/;

/**
 * The build job's hand-over, checked before anything of it reaches the record: it comes from a job
 * that ran the deployed commit's tools, so every string must match a pattern.
 */
export function parseBuilt(built) {
  const hashes = Object.entries(built?.modules ?? {});
  const ok = COMMIT.test(built?.commit ?? "") && hashes.length > 0 && hashes.length <= 50 &&
    hashes.every(([n, h]) => MODULE_NAME.test(n) && !n.split("/").includes("..") && typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) &&
    ["wrangler", "esbuild", "node"].every((k) => TOOL_VERSION.test(String(built?.toolchain?.[k] ?? "")) && typeof built.toolchain[k] === "string");
  if (!ok) throw new CouldNotCheck("the build job's result is not {commit: 40 hex, modules: {name: sha256}, toolchain: {wrangler, esbuild, node: x.y.z}}");
  return { commit: built.commit, modules: Object.fromEntries(hashes), toolchain: { wrangler: built.toolchain.wrangler, esbuild: built.toolchain.esbuild, node: built.toolchain.node } };
}

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new CouldNotCheck(`${what} is not readable JSON (${e.message})`);
  }
}

/**
 * The build job's builds of past commits, by commit: the first MAX_PAST_BUILDS entries that pass
 * parseBuilt. An entry that does not is left out, so only the deployment of its commit is "could not
 * check", not the whole run.
 */
export function parseBuiltPast(list) {
  const builds = {};
  for (const b of (Array.isArray(list) ? list : []).slice(0, MAX_PAST_BUILDS)) {
    try {
      const parsed = parseBuilt(b);
      builds[parsed.commit] = parsed;
    } catch (e) {
      if (!(e instanceof CouldNotCheck)) throw e;
    }
  }
  return builds;
}

/**
 * For each commit a version deployed since the previous record names: whether it is on main, and
 * what its build would upload (its modules and its public/_headers), or null when it was not built.
 * `builds` holds the current commit's build as well as the past ones.
 */
export function commitsNamed(repo, { history, commitOf }, previous, builds) {
  const named = new Set(deployedSince(history ?? [], previous).flatMap((d) => d.versions.map((v) => commitOf?.[v.version_id])));
  const commits = {};
  for (const c of named) {
    if (!COMMIT.test(c ?? "")) continue;
    const onMain = repo.isOnMain(c);
    let expected = null;
    if (onMain && builds[c]) {
      const headers = repo.files(c, "public/_headers").length ? repo.file(c, "public/_headers") : null;
      expected = { ...builds[c].modules, ...(headers ? { _headers: sha256(headers) } : {}) };
    }
    commits[c] = { onMain, expected };
  }
  return commits;
}

const arg = (argv, name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};

const checkerRoot = resolve(fileURLToPath(import.meta.url), "..", "..");

/** requiredSecrets of wrangler.jsonc at the checker's own commit, read with git, never run. */
function checkerSecrets() {
  const checker = gitRepo(checkerRoot);
  return requiredSecrets(parseJsonc(checker.file(checker.head(), "wrangler.jsonc").toString("utf8")));
}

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
  facts.secrets = checkerSecrets();
  facts.headersFile = repo.file(before, "public/_headers").toString("utf8");
  facts.hasRedirects = repo.files(before, "public/_redirects").length > 0;
  if (noApi) {
    const head = repo.head();
    if (head !== before) throw new CouldNotCheck(`the checkout is ${head}, /health reports ${before}: check out that commit first`);
    facts.built = { commit: head, ...build(repoDir, resolve(arg(argv, "--outdir", join(repoDir, ".wrangler", "bundle")))) };
  } else {
    facts.built = parseBuilt(readJson(need(arg(argv, "--built"), "--built"), "the build job's result"));
    const builtPast = arg(argv, "--built-past") ? parseBuiltPast(readJson(arg(argv, "--built-past"), "the build job's past builds")) : {};
    facts.historyError = arg(argv, "--history-error") ?? null;
    if (arg(argv, "--previous")) facts.previous = JSON.parse(readFileSync(arg(argv, "--previous"), "utf8"));
    const answers = arg(argv, "--api-answers");
    const get = answers ? replayClient(JSON.parse(readFileSync(answers, "utf8"))) : apiClient(process.env.CLOUDFLARE_READ_TOKEN);
    const account = answers ? JSON.parse(readFileSync(answers, "utf8")).account : process.env.CLOUDFLARE_ACCOUNT_ID;
    const logpushGet = process.env.CLOUDFLARE_LOGPUSH_TOKEN ? apiClient(process.env.CLOUDFLARE_LOGPUSH_TOKEN) : null;
    facts.health = { before: await readHealth(url) };
    facts.api = await readApi(get, { account, worker, hostnames, logpushGet, previous: facts.previous });
    if (facts.previous) facts.commits = commitsNamed(repo, facts.api, facts.previous, { ...builtPast, [facts.built.commit]: facts.built });
  }
  facts.assets = await readAssets(url, repo, before);
  facts.health = { before: noApi ? before : facts.health.before, after: await readHealth(url) };
  return facts;
}

/** --past-commits: prints [] when nothing is configured; exits 1 with the cause on stderr when the list cannot be read. */
async function listPastCommits(argv) {
  const previous = JSON.parse(readFileSync(need(arg(argv, "--previous"), "--previous"), "utf8"));
  const token = process.env.CLOUDFLARE_READ_TOKEN;
  let commits = [];
  if (token && process.env.CLOUDFLARE_ACCOUNT_ID) {
    try {
      commits = await pastCommits(apiClient(token), { account: process.env.CLOUDFLARE_ACCOUNT_ID, worker: arg(argv, "--worker", "chessfax"), previous });
    } catch (e) {
      console.error(e.message.replaceAll(process.env.CLOUDFLARE_ACCOUNT_ID, "{account}").replace(/\s+/g, " ").slice(0, 300));
      process.exitCode = 1;
      return;
    }
  }
  process.stdout.write(JSON.stringify(commits) + "\n");
}

async function main(argv) {
  if (argv.includes("--past-commits")) return listPastCommits(argv);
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
    checker_commit: gitRepo(checkerRoot).head(),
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
    "ratelimits": [ { "name": "LIMITER", "namespace_id": "1001", "simple": { "limit": 10, "period": 60 } } ],
    "d1_databases": [ { "binding": "DB", "database_name": "db" } ],
    "migrations": [ { "tag": "v1" } ], "url": "https://x//y" }`);
  const secrets = requiredSecrets(parseJsonc(`{ "secrets": { "required": ["NOTE_SIGNING_KEYS", "NOTE_ACCEPTED_KIDS", "NOTE_TOKEN_KEY", "NOTE_SEAL_SECRET"] } }`));
  const headersFile = "# c\n/*\n  X-Frame-Options: DENY\n";
  const bindings = [
    { type: "durable_object_namespace", name: "GAME", class_name: "Game", namespace_id: "n" },
    { type: "assets", name: "ASSETS" },
    { type: "plain_text", name: "RELAY_COMMIT", text: commit },
    { name: "LIMITER", namespace_id: "1001", simple: { period: 60, limit: 10 }, type: "ratelimit" },
    { type: "d1", name: "DB", id: "00000000-0000-4000-8000-0000000000d1" },
    ...secrets.map((name) => ({ type: "secret_text", name })),
  ];
  const deployment = { id: "d1", created_on: "2026-12-06T00:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] };
  const good = {
    url: "https://relay.example", worker: "w", hostnames: ["relay.example", "old.example"], commit, onMain: true,
    built: { commit, modules: { "index.js": "a".repeat(64) }, toolchain: { wrangler: "w", esbuild: "e", node: "n" } },
    health: { before: commit, after: commit }, config, secrets, headersFile,
    assets: [{ path: "index.html", local: "1", served: "1", headers: { "x-frame-options": "DENY" } }],
    previous: { checked_at: "2026-12-05T00:00:00Z", verified_version: "v0" },
    api: {
      deployment, deploymentAfter: "d1", newestVersion: "v1", newestVersionAfter: "v1", verifiedVersion: "v1",
      version: { bindings, compatibility_date: "2026-08-01", migration_tag: "v1", assets: { raw_headers: headersFile, raw_run_worker_first: ["/health", "/v*"] } },
      running: { "index.js": "a".repeat(64) },
      domains: [
        { hostname: "relay.example", service: "w", enabled: true },
        { hostname: "old.example", service: "w", enabled: true },
        { hostname: "other.example", service: "other", enabled: true },
      ],
      domainsTotal: 3,
      routes: { "relay.example": [], "old.example": [] },
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-08-01", compatibility_flags: [] },
      scriptSettings: { logpush: false, tail_consumers: null, observability: null },
      schedules: [{ cron: "*/5 * * * *" }],
      tails: [], history: [deployment, { ...deployment, id: "d0", created_on: "2026-12-04T00:00:00Z", versions: [{ version_id: "v0", percentage: 100 }] }],
      commitOf: { v1: commit, v0: "b".repeat(40) }, codes: {}, logpush: null,
    },
  };
  const api = (patch) => ({ ...good, api: { ...good.api, ...patch } });
  const d0 = good.api.history[1];
  const between = { id: "dx", created_on: "2026-12-05T12:00:00Z", versions: [{ version_id: "vx", percentage: 100 }] };
  const sameCode = { ...good.built.modules, _headers: sha256(Buffer.from(headersFile, "utf8")) };
  const stubRepo = (onMain, headers) => ({ isOnMain: onMain, files: () => (headers == null ? [] : ["public/_headers"]), file: () => Buffer.from(headers, "utf8") });
  const other = "d".repeat(40);
  const otherCode = { "index.js": "8".repeat(64), _headers: "7".repeat(64) };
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
    ["a version uploaded during the download", api({ newestVersionAfter: "v2" }), COULD_NOT],
    ["the deployment changed during the run", api({ deploymentAfter: "d2" }), COULD_NOT],
    ["a hostname bound to another Worker", api({ domains: [good.api.domains[0], { ...good.api.domains[1], service: "evil" }], domainsTotal: 2 }), FAIL],
    ["a hostname with no custom domain", api({ domains: [good.api.domains[0]], domainsTotal: 1 }), FAIL],
    ["an extra hostname bound to the Worker", api({ domains: [...good.api.domains, { hostname: "x.example", service: "w", enabled: true }], domainsTotal: 4 }), FAIL],
    ["an extra hostname bound to the Worker, not enabled", api({ domains: [...good.api.domains, { hostname: "x.example", service: "w", enabled: false }], domainsTotal: 4 }), PASS_PARTLY],
    ["a Relay hostname's custom domain not enabled", api({ domains: [good.api.domains[0], { ...good.api.domains[1], enabled: false }, good.api.domains[2]] }), FAIL],
    ["a custom domain's enabled absent", api({ domains: [good.api.domains[0], without(good.api.domains[1], "enabled"), good.api.domains[2]] }), COULD_NOT],
    ["more custom domains than the list holds", api({ domainsTotal: 4 }), COULD_NOT],
    ["the custom domains' total absent", api({ domainsTotal: undefined }), COULD_NOT],
    ["a route present", api({ routes: { "relay.example": [{ id: "r", pattern: "relay.example/*", script: "evil" }], "old.example": [] } }), FAIL],
    ["a workers.dev address", api({ subdomain: { enabled: true } }), FAIL],
    ["a Durable Object of another Worker", api({ version: { ...good.api.version, bindings: [...bindings.slice(1), { ...bindings[0], script_name: "evil" }] } }), FAIL],
    ["a service binding", api({ version: { ...good.api.version, bindings: [...bindings, { type: "service", name: "S", service: "evil" }] } }), FAIL],
    ["a missing binding", api({ version: { ...good.api.version, bindings: bindings.slice(1) } }), FAIL],
    ["a missing D1 database", api({ version: { ...good.api.version, bindings: bindings.filter((b) => b.type !== "d1") } }), FAIL],
    ["a declared secret not running", api({ version: { ...good.api.version, bindings: bindings.filter((b) => b.name !== "NOTE_TOKEN_KEY") } }), FAIL],
    ["a running secret not declared", api({ version: { ...good.api.version, bindings: [...bindings, { type: "secret_text", name: "OTHER" }] } }), FAIL],
    ["a declared secret running as plain text", api({ version: { ...good.api.version, bindings: [...bindings.filter((b) => b.name !== "NOTE_TOKEN_KEY"), { type: "plain_text", name: "NOTE_TOKEN_KEY", text: "x" }] } }), FAIL],
    ["the deployed wrangler.jsonc lists no secrets, main's lists the four, the four run", { ...api({ logpush: { account: [], zones: {} } }), config: without(config, "secrets") }, PASS],
    ["the deployed wrangler.jsonc lists a secret main's does not, the four run", { ...api({ logpush: { account: [], zones: {} } }), config: { ...config, secrets: { required: ["OTHER"] } } }, PASS],
    ["main's list of secrets not read", { ...good, secrets: undefined }, COULD_NOT],
    ["a changed rate limit (simple.limit)", api({ version: { ...good.api.version, bindings: [...bindings.slice(0, 3), { ...bindings[3], simple: { limit: 1000, period: 60 } }, ...bindings.slice(4)] } }), FAIL],
    ["RELAY_COMMIT not the commit", api({ version: { ...good.api.version, bindings: [...bindings.slice(0, 2), { ...bindings[2], text: "unknown" }, ...bindings.slice(3)] } }), FAIL],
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
    ["everything in observability off", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, logs: { enabled: false, invocation_logs: false, destinations: [] }, traces: { enabled: false }, agents: null, issues: { enabled: false } } } }), PASS_PARTLY],
    ["agents on", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, agents: { enabled: true } } } }), FAIL],
    ["issues on", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, issues: { enabled: true } } } }), FAIL],
    ["a logs destination", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, logs: { enabled: false, destinations: ["export"] } } } }), FAIL],
    ["observability.traces with no enabled field", api({ scriptSettings: { ...good.api.scriptSettings, observability: { enabled: false, traces: {} } } }), COULD_NOT],
    ["settings absent", api({ settings: undefined }), COULD_NOT],
    ["a live tail", api({ tails: [{ id: "t" }] }), FAIL],
    ["tails unreadable", api({ tails: "forbidden" }), PASS_PARTLY],
    ["an unverified deployment between two runs", api({ history: [deployment, between, d0], codes: { vx: { "index.js": "f".repeat(64) } } }), FAIL],
    ["a deployment between two runs whose code could not be read", api({ history: [deployment, between, d0], codes: { vx: null } }), COULD_NOT],
    ["a redeploy of the same code between two runs", api({ history: [deployment, between, d0], codes: { vx: sameCode } }), PASS_PARTLY],
    ["a deployment of the previous record's code between two runs", api({ history: [deployment, between, d0], codes: { vx: { "index.js": "f".repeat(64) }, v0: { "index.js": "f".repeat(64) } } }), PASS_PARTLY],
    ["a deploy of another main commit between two runs, its code that commit's build", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: otherCode } }), PASS_PARTLY, { commits: { [other]: { onMain: true, expected: otherCode } } }],
    ["a deploy of another main commit between two runs, its code not that commit's build", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: { ...otherCode, "index.js": "9".repeat(64) } } }), FAIL, { commits: { [other]: { onMain: true, expected: otherCode } } }],
    ["a deploy of another main commit between two runs, its _headers not that commit's", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: { ...otherCode, _headers: "9".repeat(64) } } }), FAIL, { commits: { [other]: { onMain: true, expected: otherCode } } }],
    ["a deploy between two runs of a commit not on main", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: otherCode } }), FAIL, { commits: { [other]: { onMain: false, expected: null } } }],
    ["a deploy of another main commit between two runs, that commit not built (over the cap)", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: otherCode } }), COULD_NOT, { commits: { [other]: { onMain: true, expected: null } } }],
    ["a deploy between two runs naming no commit", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: "?" }, codes: { vx: otherCode } }), FAIL, { commits: {} }],
    ["a deploy between two runs naming the current commit, with other code", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: commit }, codes: { vx: { ...sameCode, "index.js": "9".repeat(64) } } }), FAIL,
      { commits: commitsNamed(stubRepo(() => true, headersFile), { history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: commit } }, good.previous, { [commit]: good.built }) }],
    ["a deploy of another main commit with no public/_headers, its code that commit's build", api({ history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other }, codes: { vx: { "index.js": "8".repeat(64) } } }), PASS_PARTLY,
      { commits: commitsNamed(stubRepo(() => true, null), { history: [deployment, between, d0], commitOf: { ...good.api.commitOf, vx: other } }, good.previous, { [other]: { ...good.built, commit: other, modules: { "index.js": "8".repeat(64) } } }) }],
    ["the history job could not list the commits", good, COULD_NOT, { historyError: "HTTP 401" }],
    ["a split deployment between two runs", api({ history: [deployment, { ...between, versions: [{ version_id: "v1", percentage: 50 }, { version_id: "v0", percentage: 50 }] }, d0] }), FAIL],
    ["a history cut short (oldest listed after the previous record)", api({ history: [deployment] }), COULD_NOT],
    ["a commit with public/_redirects", { ...good, hasRedirects: true }, COULD_NOT],
    ["no previous record", { ...good, previous: null }, PASS_PARTLY],
    ["a zone Logpush job on", api({ logpush: { account: [], zones: { z: [{ id: 2, dataset: "http_requests", enabled: true }] } } }), FAIL],
    ["the public half only", { ...good, api: null }, PASS_PARTLY],
  ];
  let failed = 0;
  for (const [name, facts, expected, extra] of cases) {
    const got = overall(judge({ ...facts, ...extra }));
    if (got !== expected) failed++;
    console.log(`${got === expected ? "ok  " : "FAIL"} ${name}: ${got}`);
  }
  const r = report(good, judge(good));
  const shown = r.verified_version === "v1" && !JSON.stringify(r).includes("other.example");
  if (!shown) failed++;
  console.log(`${shown ? "ok  " : "FAIL"} a pass records the verified version and publishes no other Worker's hostname`);
  const unchecked = { ...good, historyError: "HTTP 401" };
  const uncheckedItems = judge(unchecked);
  const kept = report(unchecked, uncheckedItems).verified_version === null && uncheckedItems.filter((i) => i.status === PASS).length >= 15;
  if (!kept) failed++;
  console.log(`${kept ? "ok  " : "FAIL"} a step 12 that could not check records no verified version, and the other steps are still judged`);
  const workflow = readFileSync(new URL("../.github/workflows/running-check.yml", import.meta.url), "utf8");
  const stepOf = (id) => workflow.split(/\n      - name: /).find((x) => x.includes(`id: ${id}\n`)) ?? "";
  const plusE = ["judge", "past"].every((id) => /^\s+set \+e\b/m.test(stepOf(id))) && stepOf("past").includes(`-ge ${MAX_PAST_BUILDS} `);
  if (!plusE) failed++;
  console.log(`${plusE ? "ok  " : "FAIL"} the workflow's judge and past steps run with set +e (GitHub runs bash with -e), and the past step's cap is ${MAX_PAST_BUILDS}`);
  const head = markdown(report(good, judge(good))).split("\n")[0];
  const partly = head.startsWith("## Pass, with items not checked:");
  if (!partly) failed++;
  console.log(`${partly ? "ok  " : "FAIL"} the heading says "Pass, with items not checked" when an item was not checked`);
  const jsonc = config.url === "https://x//y" && config.durable_objects.bindings.length === 1;
  if (!jsonc) failed++;
  console.log(`${jsonc ? "ok  " : "FAIL"} wrangler.jsonc comments and trailing commas are read, "//" inside a string kept`);
  const own = checkerSecrets();
  const ownOk = own.length > 0 && own.every((n) => /^[A-Z][A-Z0-9_]*$/.test(n));
  if (!ownOk) failed++;
  console.log(`${ownOk ? "ok  " : "FAIL"} the checker's own wrangler.jsonc lists required secrets: ${own.join(", ")}`);
  let badList = false;
  try {
    requiredSecrets({ secrets: { required: "NOTE_TOKEN_KEY" } });
  } catch (e) {
    badList = e instanceof CouldNotCheck;
  }
  if (!badList) failed++;
  console.log(`${badList ? "ok  " : "FAIL"} a secrets.required that is not a list of names is "could not check"`);

  const nested = canon({ b: { y: [1, { d: 2, c: 3 }], x: 2 }, a: 1 }) === canon({ a: 1, b: { x: 2, y: [1, { c: 3, d: 2 }] } }) &&
    canon({ simple: { limit: 10, period: 60 } }) !== canon({ simple: { limit: 1000, period: 60 } });
  if (!nested) failed++;
  console.log(`${nested ? "ok  " : "FAIL"} the binding comparison sorts and compares nested keys`);

  const handOver = { commit, modules: { "index.js": "a".repeat(64) }, toolchain: { wrangler: "4.142.0", esbuild: "0.28.1", node: "22.21.1" } };
  const refused = (b) => {
    try {
      parseBuilt(b);
      return false;
    } catch (e) {
      return e instanceof CouldNotCheck;
    }
  };
  for (const [name, b, bad] of [
    ["a well-formed hand-over", handOver, false],
    ["a module name with a newline", { ...handOver, modules: { "index.js\n## Pass": "a".repeat(64) } }, true],
    ["a module name with a table bar", { ...handOver, modules: { "a|b.js": "a".repeat(64) } }, true],
    ["a module name with ..", { ...handOver, modules: { "x/../y.js": "a".repeat(64) } }, true],
    ["a tool version with markup", { ...handOver, toolchain: { ...handOver.toolchain, wrangler: "4.142.0 <b>" } }, true],
    ["a tool version with a newline", { ...handOver, toolchain: { ...handOver.toolchain, node: "22.0.0\n::error::x" } }, true],
    ["a tool version that is a number", { ...handOver, toolchain: { ...handOver.toolchain, esbuild: 28 } }, true],
  ]) {
    const ok = refused(b) === bad;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} the hand-over check ${bad ? "refuses" : "accepts"} ${name}`);
  }

  for (const [name, list, expected] of [
    ["two past builds", [handOver, { ...handOver, commit: "d".repeat(40) }], [commit, "d".repeat(40)]],
    ["past builds that are not an array", { [commit]: handOver }, []],
    ["one past build with a module name with a newline, beside a good one", [{ ...handOver, commit: "d".repeat(40), modules: { "index.js\n## Pass": "a".repeat(64) } }, handOver], [commit]],
    [`more than ${MAX_PAST_BUILDS} past builds`, Array.from({ length: MAX_PAST_BUILDS + 2 }, (_, i) => ({ ...handOver, commit: String(i).repeat(40) })), Array.from({ length: MAX_PAST_BUILDS }, (_, i) => String(i).repeat(40))],
  ]) {
    const got = Object.keys(parseBuiltPast(list));
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} the past builds check keeps ${expected.length} of ${name}`);
  }

  const fixture = JSON.parse(readFileSync(new URL("./running-check-fixture.json", import.meta.url), "utf8"));
  const fixtureConfig = {
    compatibility_date: "2026-08-01",
    assets: { binding: "ASSETS", run_worker_first: ["/health", "/v*"] },
    durable_objects: { bindings: [["GAME", "CorrespondenceGame"], ["HEARTBEAT", "Heartbeat"], ["PUBLIC_LOG", "PublicLog"], ["MATCHMAKER", "Matchmaker"], ["ADDRESS_KEY", "AddressKey"]].map(([name, class_name]) => ({ name, class_name })) },
    migrations: [{ tag: "v3" }, { tag: "v4" }],
    triggers: { crons: ["*/5 * * * *", "5 0 * * *"] },
    analytics_engine_datasets: [{ binding: "ANALYTICS", dataset: "relay" }],
    ratelimits: [["REDEEM_LIMITER", 1001, 10], ["CREATE_LIMITER", 1002, 10], ["REDEEM_WIDE_LIMITER", 1003, 100], ["CREATE_WIDE_LIMITER", 1004, 100], ["MATCH_LIMITER", 1005, 10], ["MATCH_WIDE_LIMITER", 1006, 100]]
      .map(([name, id, limit]) => ({ name, namespace_id: String(id), simple: { limit, period: 60 } })),
  };
  const replayed = await readApi(replayClient(fixture), { account: fixture.account, worker: fixture.worker, hostnames: fixture.hostnames, previous: fixture.previous });
  const fromFixture = {
    url: "https://relay.example", worker: fixture.worker, hostnames: fixture.hostnames, commit: fixture.commit, onMain: true,
    built: fixture.built, health: { before: fixture.commit, after: fixture.commit }, config: fixtureConfig, secrets: [], headersFile: fixture.headers_file,
    assets: [], previous: fixture.previous, api: replayed,
    commits: commitsNamed(stubRepo(() => true, fixture.headers_file), replayed, fixture.previous, { ...parseBuiltPast(fixture.past_builds), [fixture.commit]: fixture.built }),
  };
  const fixtureItems = judge(fromFixture);
  const step12 = fixtureItems.find((i) => i.name.startsWith("Every deployment since")).detail;
  const fixtureOk = overall(fixtureItems) === PASS_PARTLY && fixtureItems.filter((i) => i.status === NOT_CHECKED).map((i) => i.name).join() === "Logpush jobs on the account and the zones" &&
    /same modules and _headers \(00000000-0000-4000-8000-000000000008\)/.test(step12) && /build of the commit on main it names \(00000000-0000-4000-8000-000000000012 of d{40}\)/.test(step12);
  if (!fixtureOk) {
    failed++;
    for (const i of fixtureItems.filter((i) => i.status !== PASS)) console.log(`     ${i.status}: ${i.name}: ${i.detail}`);
  }
  console.log(`${fixtureOk ? "ok  " : "FAIL"} the recorded production answers (scripts/running-check-fixture.json) read and judge as a pass, with only Logpush jobs not checked; of the deployments between two runs, one is of the previous record's code and one is its own commit's build`);

  const unbuilt = overall(judge({ ...fromFixture, commits: commitsNamed(stubRepo(() => true, fixture.headers_file), replayed, fixture.previous, { [fixture.commit]: fixture.built }) })) === COULD_NOT;
  const offMain = overall(judge({ ...fromFixture, commits: commitsNamed(stubRepo((c) => c === fixture.commit, fixture.headers_file), replayed, fixture.previous, parseBuiltPast(fixture.past_builds)) })) === FAIL;
  const listed = JSON.stringify(await pastCommits(replayClient(fixture), { account: fixture.account, worker: fixture.worker, previous: fixture.previous })) === JSON.stringify(["d".repeat(40), "b".repeat(40)]);
  let unlisted = false;
  try {
    const { [`/accounts/${fixture.account}/workers/scripts/${fixture.worker}/versions/00000000-0000-4000-8000-000000000012`]: _, ...rest } = fixture.get;
    await pastCommits(replayClient({ ...fixture, get: rest }), { account: fixture.account, worker: fixture.worker, previous: fixture.previous });
  } catch (e) {
    unlisted = e instanceof CouldNotCheck;
  }
  for (const [ok, what] of [
    [unbuilt, "with that commit not built, the same answers say \"could not check\""],
    [offMain, "with that commit not on main, the same answers fail"],
    [listed, "--past-commits lists the commits of the versions deployed since the previous record, newest first, without the current version's or the previous record's"],
    [unlisted, "--past-commits stops, not skips, when a version's RELAY_COMMIT cannot be read"],
  ]) {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  }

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
