#!/usr/bin/env node
// Builds the production Worker bundle with the repository's own wrangler (the version in
// package-lock.json, never one found on PATH) and prints the SHA-256 of each module it would upload,
// with the wrangler, esbuild and Node versions that built it. The same commit gives the same bytes on
// any machine that runs `npm ci` first (README.md "Deploying", "The same bytes everywhere").
//
//   node scripts/bundle.mjs                       build this checkout into .wrangler/bundle
//   node scripts/bundle.mjs --root <dir>          build another checkout (its own node_modules)
//   node scripts/bundle.mjs --outdir <dir>        write the bundle there
//   node scripts/bundle.mjs --json                print the result as JSON

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The files wrangler writes beside the modules that it does not upload.
const NOT_UPLOADED = (name) => name === "README.md" || name.endsWith(".map");

/** {name: sha256} of each module in a wrangler --outdir, sorted by name. */
export function modulesOf(outdir) {
  const modules = {};
  for (const name of readdirSync(outdir, { recursive: true }).map(String).sort()) {
    if (NOT_UPLOADED(name)) continue;
    const bytes = readFileSync(join(outdir, name));
    modules[name] = sha256(bytes);
  }
  return modules;
}

/** The wrangler and esbuild versions installed in `root`'s node_modules, as wrangler resolves them. */
export function toolchainOf(root) {
  const wranglerPkg = join(root, "node_modules", "wrangler", "package.json");
  const wrangler = JSON.parse(readFileSync(wranglerPkg, "utf8")).version;
  const esbuildMain = createRequire(wranglerPkg).resolve("esbuild");
  let dir = dirname(esbuildMain);
  while (!readdirSync(dir).includes("package.json")) dir = dirname(dir);
  const esbuild = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  return { wrangler, esbuild, node: process.versions.node };
}

/** Runs `wrangler deploy --dry-run --env=` in `root` with `root`'s own wrangler. */
export function build(root, outdir) {
  rmSync(outdir, { recursive: true, force: true });
  const bin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const run = spawnSync(process.execPath, [bin, "deploy", "--dry-run", "--env=", "--outdir", outdir], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  if (run.status !== 0) {
    process.stderr.write(run.stdout + run.stderr);
    throw new Error(`wrangler deploy --dry-run failed in ${root} (exit ${run.status})`);
  }
  return { modules: modulesOf(outdir), toolchain: toolchainOf(root) };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const root = resolve(arg("--root") ?? here);
  const outdir = resolve(arg("--outdir") ?? join(root, ".wrangler", "bundle"));
  const result = build(root, outdir);
  if (argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const [name, hash] of Object.entries(result.modules)) console.log(`${hash}  ${name}`);
  const t = result.toolchain;
  console.log(`built with wrangler ${t.wrangler}, esbuild ${t.esbuild}, Node ${t.node}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
