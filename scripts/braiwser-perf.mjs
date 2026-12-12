// Measure frames actually displayed by Braiwser against a disposable animated Cell page.
// Set SANDBOXOS_BRAIWSER_ROOT to the installed runtime.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { findChrome } from "./lib/chrome.mjs";

assert.ok(process.env.SANDBOXOS_BRAIWSER_ROOT, "set SANDBOXOS_BRAIWSER_ROOT");
const home = await fs.mkdtemp(path.join(os.tmpdir(), "sbx-desktop-"));
Object.assign(process.env, { SANDBOXOS_HOME: home, SANDBOXOS_CELL_BACKEND: "local", SANDBOXOS_BRAIWSER_AUTOINSTALL: "0", SANDBOXOS_PASSWORD: "test" });
const { createServer, braiwser } = await import("../apps/gateway/src/server.js");
const { ensureSeed, createSession } = await import("../packages/control-db/src/registry.js");
const { killAllSessionsEverywhere } = await import("../packages/kernel/src/pty-sessions.js");
const { stopAllProcsEverywhere } = await import("../packages/kernel/src/servers/proc.js");
const { closeDb } = await import("../packages/control-db/src/db.js");
const { owner, sandbox } = ensureSeed("local");
const srv = createServer();
await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + srv.address().port;
const browser = await chromium.launch({ executablePath: findChrome(), chromiumSandbox: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
await ctx.addCookies([{ name: "sbx_session", value: createSession(owner.id, "session"), url: base }]);
const page = await ctx.newPage();
page.setDefaultTimeout(45000);
page.setDefaultNavigationTimeout(60000);
const errors = [];
page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
const origin = base + "/" + sandbox.slug;
const call = async (server, tool, args = {}) => {
  const r = await (await ctx.request.post(origin + "/mcp", { data: { server, tool, args } })).json();
  assert(r.ok, r.error);
  return r.result;
};
const { createServer: httpServer } = await import("node:http");
const site = httpServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<title>Frame test</title><body style="height:6000px"><input autofocus>
    <script>let n = 0; function paint() {
      document.body.style.background = "hsl(" + (++n * 7 % 360) + ",80%,50%)";
      requestAnimationFrame(paint);
    } paint();</script>`);
});
await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
try {
  const port = site.address().port;
  await call("ports", "expose", { port, name: "test" });
  await call("desktop", "setup", { skip: true });
  const { window: win } = await call("desktop", "open", { app: "browser", props: { url: "http://localhost:" + port + "/" } });
  await page.goto(origin + "/os", { waitUntil: "domcontentloaded" });
  const app = page.locator('.os-window[data-id="' + win.id + '"]');
  await app.locator(".os-title").filter({ hasText: "Frame test" }).waitFor({ timeout: 20000 });
  const img = app.locator(".braiwser-frame");
  await img.waitFor();
  const until = async predicate => {
    for (let i = 0; i < 100; ++i) {
      if (predicate()) return;
      await page.waitForTimeout(50);
    }
    assert.fail("stream did not change state");
  };
  const rec = braiwser.get(sandbox.id + ":" + win.id);
  await until(() => !!rec.stopStream);
  const frames = await img.evaluate(async el => {
    let count = 0;
    const loaded = () => count++;
    el.addEventListener("load", loaded);
    await new Promise(resolve => setTimeout(resolve, 4000));
    el.removeEventListener("load", loaded);
    return count;
  });
  console.log({ frames, fps: frames / 4 });
  assert.ok(frames > 0);
  assert.ok(rec.stopStream, "the viewer is streaming");
  const remote = rec.page()._raw;
  await app.locator(".braiwser-view").focus();
  await page.keyboard.type("smooth");
  await remote.waitForFunction(() => document.querySelector("input").value === "smooth", null, { timeout: 5000 });
  await img.hover();
  await page.mouse.wheel(0, 360);
  await remote.waitForFunction(() => scrollY > 0, null, { timeout: 5000 });
  await app.evaluate(el => el.style.display = "none");
  await until(() => !rec.stopStream);
  await app.evaluate(el => el.style.display = "");
  await until(() => !!rec.stopStream);
  const old = await img.getAttribute("src");
  await page.waitForFunction(src => document.querySelector(".braiwser-frame").src !== src, old, { timeout: 5000 });
  const fallback = page.waitForResponse(r => r.url().endsWith("/frame") && r.status() === 200, { timeout: 5000 });
  rec.stopStream();
  await fallback;
  await until(() => !!rec.stopStream);
  assert.deepEqual(errors, []);
  console.log("Typing, scrolling, hiding, resuming and HTTP fallback passed.");
} finally {
  site.close();
  site.closeAllConnections();
  await browser.close();
  await braiwser.closeAll();
  stopAllProcsEverywhere();
  killAllSessionsEverywhere();
  srv.closeAllConnections();
  srv.close();
  closeDb();
  await fs.rm(home, { recursive: true, force: true });
}
