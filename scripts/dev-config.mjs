#!/usr/bin/env node
// Writes .wrangler/wrangler.dev.json, the config `npm run dev` runs: wrangler.jsonc's top level with
// its migrations (v3, the transfer from the old script, README.md "Renaming the Worker", and the
// classes created since) replaced by one that creates every bound class as SQLite-backed. A local
// wrangler dev has no old script to transfer from, and doesn't read transferred classes as
// SQLite-backed, so without this every Durable Object would fail on its first SQL statement. Paths
// are made relative to .wrangler/, where the file is written.
// It also writes .wrangler/.dev.vars, which wrangler reads next to that config: the note secrets of
// protocol v3.4 (README.md "The note secrets"), fixed values derived from public labels, so anyone can
// rebuild them and they protect nothing. Nothing here is ever deployed.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const relay = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(join(relay, "wrangler.jsonc"), "utf8");
const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
if (error) throw new Error(`wrangler.jsonc: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);

const classes = config.migrations.flatMap((m) => [...(m.transferred_classes ?? []).map((t) => t.to), ...(m.new_sqlite_classes ?? [])]);
const bound = config.durable_objects.bindings.map((b) => b.class_name);
if (classes.sort().join() !== [...bound].sort().join()) {
  throw new Error(`the migrations' classes (${classes}) are not the bound ones (${bound}): update scripts/dev-config.mjs`);
}

delete config.$schema;
delete config.env;
config.main = join("..", config.main);
config.assets = { ...config.assets, directory: join("..", config.assets.directory) };
config.migrations = [{ tag: "v3", new_sqlite_classes: bound }];
config.d1_databases = config.d1_databases.map((d) => ({ ...d, migrations_dir: join("..", d.migrations_dir) }));

mkdirSync(join(relay, ".wrangler"), { recursive: true });
writeFileSync(join(relay, ".wrangler", "wrangler.dev.json"), JSON.stringify(config, null, 2) + "\n");

const dev = (label) => createHash("sha256").update(`chessfax dev ${label}`).digest("base64url");
const vars = {
  NOTE_SIGNING_KEYS: JSON.stringify({ 1: dev("note key 1") }),
  NOTE_ACCEPTED_KIDS: JSON.stringify({ 1: null }),
  NOTE_TOKEN_KEY: dev("note token key"),
  NOTE_SEAL_SECRET: dev("note seal secret"),
};
writeFileSync(join(relay, ".wrangler", ".dev.vars"), Object.entries(vars).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n");
