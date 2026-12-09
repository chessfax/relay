#!/usr/bin/env node
// Lists the Beta feedback the Relay keeps (docs/feedback.md, decision log PV78), newest day first,
// read with wrangler from the FEEDBACK D1 database under the Cloudflare login wrangler already has.
// The Worker serves no way to read it.
//
//   node scripts/read-feedback.mjs              production (chessfax-feedback)
//   node scripts/read-feedback.mjs --staging    staging (chessfax-feedback-staging)
//   node scripts/read-feedback.mjs --local      a local `npm run dev`
//   node scripts/read-feedback.mjs --json       the rows as JSON, for another tool
//   node scripts/read-feedback.mjs --self-test  the formatting, on made-up rows

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const relay = join(dirname(fileURLToPath(import.meta.url)), "..");
const QUERY = "SELECT day, version, features, message FROM feedback ORDER BY day DESC, id";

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

function wranglerArgs(target) {
  const base = ["d1", "execute", "FEEDBACK", "--json", "--command", QUERY];
  if (target === "local") return [...base, "--local", "--config", ".wrangler/wrangler.dev.json", "--persist-to", ".wrangler/state"];
  return [...base, "--remote", ...(target === "staging" ? ["--env", "staging"] : [])];
}

function read(target) {
  const run = spawnSync(join(relay, "node_modules", ".bin", "wrangler"), wranglerArgs(target), { cwd: relay, encoding: "utf8" });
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
  const args = wranglerArgs("staging");
  const argsOk = args.includes("--remote") && args.join(" ").includes("--env staging") && !wranglerArgs("production").includes("--env");
  if (!argsOk) failed++;
  console.log(`${argsOk ? "ok  " : "FAIL"} production reads chessfax-feedback, --staging reads staging's database`);
  process.exit(failed ? 1 : 0);
}

const argv = process.argv.slice(2);
if (argv.includes("--self-test")) selfTest();
else {
  const target = argv.includes("--local") ? "local" : argv.includes("--staging") ? "staging" : "production";
  const rows = read(target);
  if (argv.includes("--json")) console.log(visible(JSON.stringify(rows, null, 2)));
  else if (!rows.length) console.log("No feedback.");
  else console.log(rows.map(formatRow).join("\n\n"));
}
