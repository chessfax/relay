#!/usr/bin/env node
// Deploys the Relay with the wrangler that package-lock.json names, and only that one
// (README.md "Deploying", "The same bytes everywhere"). It refuses to run when:
//   - node_modules/wrangler, or the esbuild it resolves, is not the version in package-lock.json
//     (run `npm ci` first);
//   - the working tree has changes (a deploy is of a commit, not of files on one machine);
//   - for production: HEAD is not on origin/main after a fetch;
//   - for staging: HEAD is on no branch of origin after a fetch;
//   - for workers-builds (Workers Builds' deploy command, production): HEAD is not the commit
//     WORKERS_CI_COMMIT_SHA names, or is not on origin/main;
//   - for every target: the Worker lacks one of the four note secrets (README.md "The note secrets"),
//     or `wrangler secret list`, which prints names only, fails or prints something else.
// It sets RELAY_COMMIT to HEAD, so /health names the commit that was deployed.
//
//   npm run deploy -- staging
//   npm run deploy -- production
//   npm run deploy:workers-builds                 only Workers Builds runs this
//   npm run deploy -- production --dry-run      the checks, then wrangler deploy --dry-run
//   node scripts/deploy.mjs --self-test           the toolchain comparison on made-up versions

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { minimalEnv, toolchainOf } from "./bundle.mjs";
import { parseJsonc } from "./running-check.mjs";

const ENVS = { staging: "staging", production: "", "workers-builds": "" };

/** The Worker secrets protocol v3.4's rating notes need (README.md "The note secrets"). */
export const NOTE_SECRETS = ["NOTE_SIGNING_KEYS", "NOTE_ACCEPTED_KIDS", "NOTE_TOKEN_KEY", "NOTE_SEAL_SECRET"];

/** The names in `wrangler secret list --format json`; throws on anything but an array of named entries. */
export function secretNames(stdout) {
  const list = JSON.parse(stdout);
  if (!Array.isArray(list) || !list.every((s) => typeof s?.name === "string")) throw new Error("not a list of named secrets");
  return list.map((s) => s.name);
}

/** The note secrets missing from [names], in NOTE_SECRETS order. */
export function missingNoteSecrets(names) {
  return NOTE_SECRETS.filter((n) => !names.includes(n));
}

/** The versions package-lock.json pins for wrangler and for the esbuild wrangler resolves. */
export function lockedToolchain(lock) {
  const pkgs = lock.packages ?? {};
  const wrangler = pkgs["node_modules/wrangler"]?.version;
  const esbuild = (pkgs["node_modules/wrangler/node_modules/esbuild"] ?? pkgs["node_modules/esbuild"])?.version;
  if (!wrangler || !esbuild) throw new Error("package-lock.json names no wrangler or no esbuild");
  return { wrangler, esbuild };
}

/** Why the installed toolchain may not deploy, or null when it matches the lockfile. */
export function toolchainProblem(installed, locked) {
  const wrong = ["wrangler", "esbuild"].filter((k) => installed[k] !== locked[k]);
  if (!wrong.length) return null;
  return wrong.map((k) => `${k} ${installed[k]} is installed, package-lock.json pins ${locked[k]}`).join("; ") + ". Run npm ci.";
}

function git(root, args) {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8", env: minimalEnv() });
  return { ok: run.status === 0, out: (run.stdout ?? "").trim(), err: (run.stderr ?? "").trim() };
}

function refuse(message) {
  console.error(`deploy refused: ${message}`);
  process.exit(1);
}

function selfTest() {
  const lock = { packages: { "node_modules/wrangler": { version: "4.142.0" }, "node_modules/esbuild": { version: "0.28.1" } } };
  const cases = [
    ["the locked versions", { wrangler: "4.142.0", esbuild: "0.28.1" }, false],
    ["another wrangler", { wrangler: "4.24.3", esbuild: "0.28.1" }, true],
    ["another esbuild", { wrangler: "4.142.0", esbuild: "0.25.4" }, true],
  ];
  let failed = 0;
  for (const [name, installed, refused] of cases) {
    const got = toolchainProblem(installed, lockedToolchain(lock)) !== null;
    if (got !== refused) failed++;
    console.log(`${got === refused ? "ok  " : "FAIL"} ${name}: ${got ? "refused" : "allowed"}`);
  }
  const listed = (names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));
  const secretCases = [
    ["all four note secrets", listed([...NOTE_SECRETS, "OTHER"]), []],
    ["no secrets", "[]", NOTE_SECRETS],
    ["one missing", listed(NOTE_SECRETS.filter((n) => n !== "NOTE_TOKEN_KEY")), ["NOTE_TOKEN_KEY"]],
    ["a name that only starts the same", listed(["NOTE_SIGNING_KEYS_OLD", ...NOTE_SECRETS.slice(1)]), ["NOTE_SIGNING_KEYS"]],
    ["not JSON", "Not logged in.", null],
    ["not a list", '{"name":"NOTE_TOKEN_KEY"}', null],
    ["an entry with no name", '[{"type":"secret_text"}]', null],
  ];
  for (const [name, stdout, want] of secretCases) {
    let got;
    try {
      got = missingNoteSecrets(secretNames(stdout));
    } catch {
      got = null;
    }
    const pass = JSON.stringify(got) === JSON.stringify(want);
    if (!pass) failed++;
    console.log(`${pass ? "ok  " : "FAIL"} ${name}: ${got === null ? "refused, unreadable" : got.length ? `refused, missing ${got.join(", ")}` : "allowed"}`);
  }
  const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  for (const [where, required] of [["its top level", config.secrets?.required], ["env.staging", config.env?.staging?.secrets?.required]]) {
    const same = JSON.stringify(required) === JSON.stringify(NOTE_SECRETS);
    if (!same) failed++;
    console.log(`${same ? "ok  " : "FAIL"} wrangler.jsonc's secrets.required in ${where} is NOTE_SECRETS`);
  }
  if (failed) process.exitCode = 1;
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const target = argv.find((a) => Object.hasOwn(ENVS, a));
  if (!target) refuse("say which: npm run deploy -- staging, or npm run deploy -- production");
  const dryRun = argv.includes("--dry-run");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  let installed;
  try {
    installed = toolchainOf(root);
  } catch (e) {
    refuse(`no installed wrangler (${e.message.split("\n")[0]}). Run npm ci.`);
  }
  const problem = toolchainProblem(installed, lockedToolchain(JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))));
  if (problem) refuse(problem);

  const status = git(root, ["status", "--porcelain"]);
  if (!status.ok) refuse(`git status failed: ${status.err}`);
  if (status.out) refuse(`the working tree has changes:\n${status.out}`);
  const head = git(root, ["rev-parse", "HEAD"]).out;
  if (target === "workers-builds" && process.env.WORKERS_CI_COMMIT_SHA !== head) {
    refuse(`WORKERS_CI_COMMIT_SHA is "${process.env.WORKERS_CI_COMMIT_SHA ?? ""}", the checkout is ${head}`);
  }
  const fetch = git(root, ["fetch", "--quiet", "origin"]);
  if (!fetch.ok) refuse(`git fetch origin failed: ${fetch.err}`);
  if (target !== "staging") {
    if (!git(root, ["merge-base", "--is-ancestor", head, "origin/main"]).ok) refuse(`${head} is not on origin/main`);
  } else if (!git(root, ["branch", "-r", "--contains", head]).out) {
    refuse(`${head} is on no branch of origin: push it first`);
  }

  const bin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const credentials = {};
  for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    if (process.env[name] !== undefined) credentials[name] = process.env[name];
  }

  // The owner's rule: ratings reach a Worker only once its note secrets are installed. A failed or
  // unreadable list refuses too.
  const mint = 'Install them first (README.md "The note secrets", mint-note-secrets.sh).';
  const list = spawnSync(process.execPath, [bin, "secret", "list", `--env=${ENVS[target]}`, "--format", "json"], {
    cwd: root,
    encoding: "utf8",
    env: minimalEnv(credentials),
  });
  if (list.status !== 0) refuse(`wrangler secret list failed, so the note secrets can't be checked. ${mint}\n${(list.stderr ?? "").trim()}`);
  let names;
  try {
    names = secretNames(list.stdout);
  } catch (e) {
    refuse(`wrangler secret list printed no list of names (${e.message}), so the note secrets can't be checked. ${mint}`);
  }
  const missing = missingNoteSecrets(names);
  if (missing.length) refuse(`the ${target} Worker lacks the note secret${missing.length > 1 ? "s" : ""} ${missing.join(", ")}. ${mint}`);

  const args = [bin, "deploy", `--env=${ENVS[target]}`, "--var", `RELAY_COMMIT:${head}`];
  if (dryRun) args.push("--dry-run", "--outdir", join(root, ".wrangler", "deploy-dry-run"));
  console.log(`deploying ${head} to ${target} with wrangler ${installed.wrangler}, esbuild ${installed.esbuild}${dryRun ? " (dry run)" : ""}`);
  const run = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: minimalEnv(credentials) });
  process.exit(run.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
