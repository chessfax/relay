#!/usr/bin/env node
// Requests per client version per day, from the Analytics Engine dataset (README.md "Installs per
// version").
//
//   node scripts/installs.mjs [--env production|staging] [--days N]
//   node scripts/installs.mjs --answer <file>    print a saved SQL API answer instead of calling the API
//   node scripts/installs.mjs --self-test
//
// Environment: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ANALYTICS_TOKEN (a token with Account Analytics Read
// and nothing else). Exit 0 on a printed table, 1 on a failed call, 2 on bad arguments.
//
// It counts request points (src/analytics.ts), never refusal or event points, so each request a client
// made is counted once. It cannot count phones: no point carries anything that tells one phone from
// another, so ten phones on a version and one busy phone look the same.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
export const DATASETS = { production: "chessfax", staging: "chessfax_staging" };
/** Analytics Engine keeps points for 3 months. */
export const MAX_DAYS = 90;
export const TOKEN_VAR = "CLOUDFLARE_ANALYTICS_TOKEN";

export const NOT_PHONES =
  "Requests, not phones: no point names a phone, so one phone that syncs often and many phones that sync\n" +
  "rarely give the same count. Counts are Analytics Engine's estimates (each point weighted by its\n" +
  "_sample_interval). chess-unversioned is the Tool before 0.7.7; other is any other client, browsers included.";

export class UsageError extends Error {}

export function parseArgs(argv) {
  const out = { env: "production", days: 7, answer: undefined };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--env") {
      if (!(value in DATASETS)) throw new UsageError(`--env takes ${Object.keys(DATASETS).join(" or ")}`);
      out.env = value;
    } else if (flag === "--days") {
      if (!/^\d+$/.test(value ?? "") || Number(value) < 1 || Number(value) > MAX_DAYS)
        throw new UsageError(`--days takes a whole number from 1 to ${MAX_DAYS}`);
      out.days = Number(value);
    } else if (flag === "--answer") {
      if (!value) throw new UsageError("--answer takes a file");
      out.answer = value;
    } else {
      throw new UsageError(`unknown argument ${flag}`);
    }
    i++;
  }
  return out;
}

/**
 * A request point has its route in index1 and its client word in blob5; a refusal point has "refusal" in
 * index1, and event, matchmaker_daily and seat_major points leave blob5 empty, as do request points from
 * before PV64.
 */
export function query(env, days) {
  return [
    "SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, blob5 AS client,",
    "  SUM(_sample_interval * double1) AS requests",
    `FROM ${DATASETS[env]}`,
    `WHERE timestamp > NOW() - INTERVAL '${days}' DAY AND index1 != 'refusal' AND blob5 != ''`,
    "GROUP BY day, client",
    "ORDER BY day, client",
    "LIMIT 10000",
    "FORMAT JSON",
  ].join("\n");
}

/** The SQL API's FORMAT JSON answer as {day, client, requests} rows; 64-bit sums may arrive as strings. */
export function rowsOf(answer) {
  if (!Array.isArray(answer?.data)) throw new Error("the answer has no data array");
  return answer.data.map((r) => {
    const requests = Number(r.requests);
    if (typeof r.day !== "string" || typeof r.client !== "string" || !Number.isFinite(requests))
      throw new Error(`unexpected row ${JSON.stringify(r)}`);
    return { day: r.day.slice(0, 10), client: r.client, requests: Math.round(requests) };
  });
}

const VERSION = /^chess-(\d+)\.(\d+)\.(\d+)$/;
/** Newest version first, then chess-unversioned, then anything else by name. */
export function clientOrder(a, b) {
  const va = VERSION.exec(a);
  const vb = VERSION.exec(b);
  if (va && vb) {
    for (const i of [1, 2, 3]) if (Number(va[i]) !== Number(vb[i])) return Number(vb[i]) - Number(va[i]);
    return 0;
  }
  if (va || vb) return va ? -1 : 1;
  const rank = (c) => (c === "chess-unversioned" ? 0 : 1);
  return rank(a) - rank(b) || a.localeCompare(b);
}

/** One line per day, one column per client word, then a total column and a total line. */
export function table(rows) {
  if (rows.length === 0) return "No request points in this window.";
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const clients = [...new Set(rows.map((r) => r.client))].sort(clientOrder);
  const count = new Map(rows.map((r) => [`${r.day} ${r.client}`, r.requests]));
  const header = ["day", ...clients, "total"];
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  const body = days.map((d) => {
    const cells = clients.map((c) => count.get(`${d} ${c}`) ?? 0);
    return [d, ...cells, sum(cells)].map(String);
  });
  const totals = clients.map((c) => sum(rows.filter((r) => r.client === c).map((r) => r.requests)));
  body.push(["total", ...totals, sum(totals)].map(String));
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((line) => line[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  return [line(header), ...body.map(line)].join("\n");
}

async function ask(sql, { account, token }) {
  const res = await fetch(`${API}/accounts/${account}/analytics_engine/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`the SQL API answered ${res.status}: ${text.replaceAll(account, "{account}").slice(0, 300)}`);
  return JSON.parse(text);
}

async function main(argv) {
  const args = parseArgs(argv);
  let answer;
  if (args.answer) {
    answer = JSON.parse(readFileSync(args.answer, "utf8"));
  } else {
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env[TOKEN_VAR];
    if (!account || !token) throw new UsageError(`set CLOUDFLARE_ACCOUNT_ID and ${TOKEN_VAR} (README.md "Installs per version")`);
    answer = await ask(query(args.env, args.days), { account, token });
  }
  console.log(`${DATASETS[args.env]}, the last ${args.days} days (UTC), requests per client version:\n`);
  console.log(table(rowsOf(answer)));
  console.log(`\n${NOT_PHONES}`);
}

/** A FORMAT JSON answer in the SQL API's shape, with the sum as a string the way ClickHouse sends UInt64. */
const RECORDED = {
  meta: [
    { name: "day", type: "DateTime" },
    { name: "client", type: "String" },
    { name: "requests", type: "Float64" },
  ],
  data: [
    { day: "2026-12-08 00:00:00", client: "chess-unversioned", requests: 412 },
    { day: "2026-12-08 00:00:00", client: "other", requests: "37" },
    { day: "2026-12-09 00:00:00", client: "chess-0.7.7", requests: 96 },
    { day: "2026-12-09 00:00:00", client: "chess-0.7.10", requests: 4.0000001 },
    { day: "2026-12-09 00:00:00", client: "chess-unversioned", requests: 301 },
  ],
  rows: 5,
  rows_before_limit_at_least: 5,
};

function selfTest() {
  let failed = 0;
  const check = (ok, name) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
    if (!ok) failed++;
  };
  const throws = (fn, kind) => {
    try {
      fn();
      return false;
    } catch (e) {
      return e instanceof kind;
    }
  };

  check(JSON.stringify(parseArgs([])) === JSON.stringify({ env: "production", days: 7 }), "defaults to production, 7 days");
  check(parseArgs(["--env", "staging", "--days", "30"]).days === 30, "--env staging --days 30 parse");
  for (const bad of [["--env", "prod"], ["--days", "0"], ["--days", "91"], ["--days", "7;"], ["--days"], ["--x"]])
    check(throws(() => parseArgs(bad), UsageError), `rejects ${bad.join(" ")}`);

  const sql = query("staging", 14);
  check(sql.includes("FROM chessfax_staging\n"), "staging reads chessfax_staging");
  check(query("production", 7).includes("FROM chessfax\n"), "production reads chessfax");
  check(sql.includes("INTERVAL '14' DAY"), "the window is the --days value");
  check(sql.includes("index1 != 'refusal'") && sql.includes("blob5 != ''"), "counts request points only");
  check(sql.includes("_sample_interval * double1"), "weights each point by its sample interval");
  check(/ORDER BY[^]*LIMIT \d+/.test(sql) && sql.endsWith("FORMAT JSON"), "ORDER BY has a LIMIT; FORMAT JSON last");

  const rows = rowsOf(RECORDED);
  check(rows[1].requests === 37 && rows[3].requests === 4, "string and float sums read as whole numbers");
  check(rows[0].day === "2026-12-08", "a day is its date");
  check(throws(() => rowsOf({ errors: [] }), Error), "an answer without data is an error");
  check(throws(() => rowsOf({ data: [{ day: "x", client: "y", requests: "n/a" }] }), Error), "a row without a count is an error");

  const order = ["other", "chess-0.7.7", "chess-unversioned", "chess-0.7.10", "chess-1.0.0"].sort(clientOrder);
  check(order.join(",") === "chess-1.0.0,chess-0.7.10,chess-0.7.7,chess-unversioned,other", "newest version first, numerically");

  const expected = [
    "day         chess-0.7.10  chess-0.7.7  chess-unversioned  other  total",
    "2026-12-08             0            0                412     37    449",
    "2026-12-09             4           96                301      0    401",
    "total                  4           96                713     37    850",
  ].join("\n");
  const got = table(rows);
  check(got === expected, "the table");
  if (got !== expected) console.log(got);
  check(table([]) === "No request points in this window.", "an empty window says so");

  if (failed) {
    console.error(`${failed} self-test case(s) failed`);
    process.exit(1);
  }
  console.log("installs self-test passed");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) selfTest();
  else
    main(argv).catch((e) => {
      console.error(e.message);
      process.exit(e instanceof UsageError ? 2 : 1);
    });
}
