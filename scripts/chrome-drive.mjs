// Headless Chrome over the DevTools protocol, for the page's tests (relay-page-test.mjs) and the web
// client's (relay-play-test.mjs).

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The path of a Chrome or Chromium binary ($CHROME first), or undefined. */
export const chromeBin = () =>
  [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));

/**
 * Opens [url] in headless Chrome and drives it over the DevTools protocol, with real wheel, touch,
 * mouse and key input: what --dump-dom cannot do. Returns null without Chrome.
 */
export async function drive(url, { width = 1440, height = 1000 } = {}) {
  const bin = chromeBin();
  if (!bin) return null;
  const profile = mkdtempSync(join(tmpdir(), "relay-drive-"));
  const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", `--window-size=${width},${height}`, "about:blank"];
  if (process.platform === "linux") args.unshift("--no-sandbox");
  const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise((resolve, reject) => {
    let seen = "";
    proc.stderr.on("data", (d) => {
      seen += d;
      const m = seen.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) resolve(m[1]);
    });
    proc.on("exit", () => reject(new Error("Chrome exited before it listened")));
  });
  const target = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const sock = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (sock.onopen = resolve));
  let id = 0;
  const waiting = new Map();
  sock.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      sock.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const center = (selector) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  return {
    evaluate,
    async until(expression, ms = 20000) {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) if (await evaluate(expression)) return;
      throw new Error(`timed out waiting for ${expression}`);
    },
    async wheel(selector, deltaY, deltaX = 0) {
      const { x, y } = await center(selector);
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
    },
    async swipe(selector, dx, dy, steps = 10) {
      const { x, y } = await center(selector);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= steps; i++) await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }] });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    async click(selector) {
      const { x, y } = await center(selector);
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    },
    async key(key) {
      const code = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35 }[key];
      for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
    },
    /** Emulates CSS media [features], as [{name: "prefers-reduced-motion", value: "reduce"}]. */
    async media(features) {
      await send("Emulation.setEmulatedMedia", { features });
    },
    /** Lays the page out at [width] by [height] CSS pixels, as a phone does below 600. */
    async viewport(width, height) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    },
    async close() {
      const gone = new Promise((resolve) => proc.once("exit", resolve));
      // Browser.close lets Chrome stop its helper processes, which otherwise keep writing to the
      // profile after the main process exits (ENOTEMPTY on Linux runners).
      await Promise.race([send("Browser.close").catch(() => {}), gone]);
      const late = setTimeout(() => proc.kill(), 5000);
      await gone;
      clearTimeout(late);
      sock.close();
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}
