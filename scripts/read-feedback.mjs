#!/usr/bin/env node
// Lists the Beta feedback the Relay keeps (docs/feedback.md, decision log PV78), newest day first,
// read with wrangler from the FEEDBACK D1 database under the Cloudflare login wrangler already has.
// The Worker serves no way to read it.
//
//   node scripts/read-feedback.mjs                     production (chessfax-feedback)
//   node scripts/read-feedback.mjs --env staging       staging (chessfax-feedback-staging)
//   node scripts/read-feedback.mjs --env local         a local `npm run dev`
//   node scripts/read-feedback.mjs --since 2026-12-01  only feedback from that UTC day on
//   node scripts/read-feedback.mjs --json              the rows as JSON, for another tool
//   node scripts/read-feedback.mjs --self-test         the formatting and options, on made-up input

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const relay = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENVS = ["production", "staging", "local"];

/** The command line as { env, since, json, selfTest }, or a thrown Error naming what is wrong. */
export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { env: { type: "string", default: "production" }, since: { type: "string" }, json: { type: "boolean", default: false }, "self-test": { type: "boolean", default: false } },
  });
  if (!ENVS.includes(values.env)) throw new Error(`--env is one of ${ENVS.join(", ")}, not ${values.env}`);
  const since = values.since ?? null;
  if (since !== null && !isDay(since)) throw new Error(`--since is a UTC day such as 2026-12-01, not ${since}`);
  return { env: values.env, since, json: values.json, selfTest: values["self-test"] };
}

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.startsWith(s) === true;

/** The query, newest day first. [since] is a checked day, so it is safe inside the SQL; wrangler's --command takes no parameters. */
export const query = (since) => `SELECT day, version, features, message FROM feedback${since ? ` WHERE day >= '${since}'` : ""} ORDER BY day DESC, id`;

/**
 * [text] with every control character but a newline, and every bidi or zero-width mark, shown as an
 * escape, so a message can't drive the terminal or reorder what the owner reads. Anyone can write one.
 */
export const visible = (text) => text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** One row as the owner reads it: a heading line, then the message indented. */
export function formatRow({ day, version, features, message }) {
  const names = JSON.parse(features);
  const heading = `${day}  ${visible(version)}  ${names.length ? names.map(visible).join(", ") : "(no beta features)"}`;
  return [heading, ...visible(message).split("\n").map((line) => `    ${line}`)].join("\n");
}

function wranglerArgs(target, since) {
  const base = ["d1", "execute", "FEEDBACK", "--json", "--command", query(since)];
  if (target === "local") return [...base, "--local", "--config", ".wrangler/wrangler.dev.json", "--persist-to", ".wrangler/state"];
  return [...base, "--remote", ...(target === "staging" ? ["--env", "staging"] : [])];
}

function read(target, since) {
  const run = spawnSync(join(relay, "node_modules", ".bin", "wrangler"), wranglerArgs(target, since), { cwd: relay, encoding: "utf8" });
  if (run.status !== 0) {
    process.stderr.write(run.stderr || run.stdout);
    process.exit(run.status ?? 1);
  }
  const [answer] = JSON.parse(run.stdout);
  return answer.results;
}

function selfTest() {
  const cases = [
    [
      "a row with features and two lines",
      { day: "2026-12-08", version: "0.7.7", features: '["fax-numbers","qr"]', message: "one\ntwo" },
      "2026-12-08  0.7.7  fax-numbers, qr\n    one\n    two",
    ],
    ["a row with no features", { day: "2026-12-07", version: "0.7.6", features: "[]", message: "hi" }, "2026-12-07  0.7.6  (no beta features)\n    hi"],
    [
      "a message with terminal escapes",
      { day: "2026-12-07", version: "0.7.6", features: "[]", message: "\u001b[2Jgone\r" },
      "2026-12-07  0.7.6  (no beta features)\n    \\u001b[2Jgone\\u000d",
    ],
    [
      "a message that reorders text",
      { day: "2026-12-07", version: "0.7.6", features: "[]", message: "a\u202eb\u2066c" },
      "2026-12-07  0.7.6  (no beta features)\n    a\\u202eb\\u2066c",
    ],
  ];
  let failed = 0;
  for (const [name, row, want] of cases) {
    const got = formatRow(row);
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
  }
  const check = (name, ok) => {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  };
  const rejects = (argv) => {
    try {
      parseOptions(argv);
      return false;
    } catch {
      return true;
    }
  };
  const staging = wranglerArgs(parseOptions(["--env", "staging"]).env).join(" ");
  const production = wranglerArgs(parseOptions([]).env).join(" ");
  check("production is the default and reads chessfax-feedback remotely", production.includes("--remote") && !production.includes("--env"));
  check("--env staging reads staging's database remotely", staging.includes("--remote") && staging.includes("--env staging"));
  check("--since keeps that day and the days after it", query("2026-12-01").includes("WHERE day >= '2026-12-01' ORDER BY day DESC"));
  check("no --since reads every day", !query(null).includes("WHERE"));
  check("--since takes only a real UTC day", ["2026-02-30", "2026-13-01", "2026-12-1", "2026-12-01' OR 1=1 --", "yesterday"].every((d) => rejects(["--since", d])));
  check("--env takes only production, staging or local", rejects(["--env", "prod"]) && rejects(["--staging"]));
  process.exit(failed ? 1 : 0);
}

let options;
try {
  options = parseOptions(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (options.selfTest) selfTest();
else {
  const rows = read(options.env, options.since);
  if (options.json) console.log(visible(JSON.stringify(rows, null, 2)));
  else if (!rows.length) console.log("No feedback.");
  else console.log(rows.map(formatRow).join("\n\n"));
}
