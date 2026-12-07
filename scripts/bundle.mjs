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
//   node scripts/bundle.mjs --self-test           check modulesOf and toolchainOf on made-up folders

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The files wrangler writes beside the modules that it does not upload.
const NOT_UPLOADED = (name) => basename(name) === "README.md" || name.endsWith(".map");

/** {name: sha256} of each module in a wrangler --outdir, sorted by name, with "/" between folders. */
export function modulesOf(outdir) {
  const modules = {};
  for (const entry of readdirSync(outdir, { recursive: true }).map(String).sort()) {
    const path = join(outdir, entry);
    if (!statSync(path).isFile()) continue;
    const name = entry.split(sep).join("/");
    if (NOT_UPLOADED(name)) continue;
    modules[name] = sha256(readFileSync(path));
  }
  return modules;
}

/** The nearest package.json at or above `dir`'s folder, read; throws at the file system's root. */
function packageAbove(dir) {
  for (;;) {
    const candidate = join(dir, "package.json");
    try {
      return JSON.parse(readFileSync(candidate, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json at or above ${dir}`);
    dir = parent;
  }
}

/** The wrangler and esbuild versions installed in `root`'s node_modules, as wrangler resolves them. */
export function toolchainOf(root) {
  const wranglerPkg = join(root, "node_modules", "wrangler", "package.json");
  const wrangler = JSON.parse(readFileSync(wranglerPkg, "utf8")).version;
  const esbuild = packageAbove(dirname(createRequire(wranglerPkg).resolve("esbuild"))).version;
  return { wrangler, esbuild, node: process.versions.node };
}

/**
 * The child environment for wrangler: only what it needs to find node and its own config, never
 * this process's whole environment (which may hold tokens).
 */
export function minimalEnv(extra = {}) {
  const env = { WRANGLER_SEND_METRICS: "false", ...extra };
  for (const name of ["PATH", "HOME", "TMPDIR", "SYSTEMROOT"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

/** Runs `wrangler deploy --dry-run --env=` in `root` with `root`'s own wrangler. */
export function build(root, outdir) {
  rmSync(outdir, { recursive: true, force: true });
  const bin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const run = spawnSync(process.execPath, [bin, "deploy", "--dry-run", "--env=", "--outdir", outdir], {
    cwd: root,
    encoding: "utf8",
    env: minimalEnv(),
  });
  if (run.status !== 0) {
    process.stderr.write(run.stdout + run.stderr);
    throw new Error(`wrangler deploy --dry-run failed in ${root} (exit ${run.status})`);
  }
  return { modules: modulesOf(outdir), toolchain: toolchainOf(root) };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "bundle-self-test-"));
  let failed = 0;
  const check = (ok, what) => {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  };
  try {
    mkdirSync(join(dir, "out", "chunks"), { recursive: true });
    writeFileSync(join(dir, "out", "index.js"), "a");
    writeFileSync(join(dir, "out", "index.js.map"), "m");
    writeFileSync(join(dir, "out", "README.md"), "r");
    writeFileSync(join(dir, "out", "chunks", "b.js"), "b");
    writeFileSync(join(dir, "out", "chunks", "README.md"), "r");
    const modules = modulesOf(join(dir, "out"));
    check(
      JSON.stringify(Object.keys(modules)) === JSON.stringify(["chunks/b.js", "index.js"]),
      `a subfolder's module is hashed under its "/" name, maps and READMEs are left out: ${Object.keys(modules)}`,
    );
    check(modules["index.js"] === sha256("a"), "a module's hash is the SHA-256 of its bytes");

    const pkg = join(dir, "node_modules", "wrangler");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "9.9.9" }));
    let error = "";
    try {
      toolchainOf(dir);
    } catch (e) {
      error = e.message;
    }
    check(error !== "", `a wrangler with no esbuild beside it is an error, not a loop: ${error.split("\n")[0]}`);
    const atRoot = errorOf(() => packageAbove("/"));
    check(/no package\.json at or above/.test(atRoot), `looking for a package.json stops at the file system's root: ${atRoot}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`${failed} self-test case(s) failed`);
    process.exitCode = 1;
  }
}

function errorOf(f) {
  try {
    f();
    return "";
  } catch (e) {
    return e.message;
  }
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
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
