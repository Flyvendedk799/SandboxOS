// Measure a repeatable pointer workload against a disposable desktop.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { findChrome } from "./lib/chrome.mjs";

const home = await fs.mkdtemp(path.join(os.tmpdir(), "sbx-desktop-"));
Object.assign(process.env, { SANDBOXOS_HOME: home, SANDBOXOS_CELL_BACKEND: "local", SANDBOXOS_BRAIWSER_AUTOINSTALL: "0", SANDBOXOS_PASSWORD: "test" });
const { createServer, braiwser } = await import("../apps/gateway/src/server.js");
const { ensureSeed, createSession } = await import("../packages/control-db/src/registry.js");
const { killAllSessionsEverywhere } = await import("../packages/kernel/src/pty-sessions.js");
const { stopAllProcsEverywhere } = await import("../packages/kernel/src/servers/proc.js");
const { closeDb } = await import("../packages/control-db/src/db.js");
const { owner, sandbox } = ensureSeed("local");
const srv = createServer();
let docRequests = 0;
srv.on("request", (req) => { if (req.url.endsWith("/os/doc")) docRequests++; });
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
try {
  await call("desktop", "setup", { skip: true });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: 40, downloadThroughput: 5e6, uploadThroughput: 1e6,
  });
  const counters = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  await page.goto(origin + "/os", { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".os-window.front.draggable");
  const boot = await page.evaluate(() => {
    const scripts = performance.getEntriesByType("resource").filter(e => e.name.includes(".js"));
    return { readyMs: Math.round(performance.now()), scripts: scripts.length,
      jsBytes: scripts.reduce((sum, e) => sum + e.decodedBodySize, 0) };
  });
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource")
    .some(e => new URL(e.name).pathname.endsWith("/os/help.js"))), false, "manual loads on demand");
  await page.waitForTimeout(1000);
  const before = await counters();
  const result = await page.evaluate(async () => {
    const win = document.querySelector(".os-window.front");
    const bar = win.querySelector(".os-titlebar");
    const dock = document.querySelector(".os-dock button");
    const r = bar.getBoundingClientRect();
    const event = (name, i) => new PointerEvent(name, { bubbles: true, pointerId: 1, button: 0,
      clientX: r.x + 120 + i, clientY: r.y + 16 + i / 2 });
    const frame = () => new Promise(requestAnimationFrame);
    const start = win.getBoundingClientRect().x;
    bar.dispatchEvent(event("pointerdown", 0));
    const times = [];
    for (let i = 0; i < 30; i++) {
      times.push(await frame());
      for (let j = 1; j <= 4; j++) window.dispatchEvent(event("pointermove", i * 4 + j));
    }
    const sameDock = dock === document.querySelector(".os-dock button");
    window.dispatchEvent(event("pointerup", 120));
    await frame();
    const durations = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
    return { id: win.dataset.id, sameDock, delta: win.getBoundingClientRect().x - start,
      frameP95: Math.round(durations[Math.floor(durations.length * .95)]) };
  });
  const after = await counters();
  console.log({ docRequests, ...boot, ...result, layouts: after.LayoutCount - before.LayoutCount,
    scriptMs: Math.round(1000 * (after.ScriptDuration - before.ScriptDuration)),
    taskMs: Math.round(1000 * (after.TaskDuration - before.TaskDuration)) });
  assert.ok(Math.abs(result.delta - 120) <= 8);
  assert.equal(result.sameDock, true, "dragging should preserve the dock");
  // A write between the initial GET and SSE hello requires a catch-up read.
  assert.ok(docRequests >= 1 && docRequests <= 2, "expected initial document and at most one catch-up");
  await page.waitForFunction(() => !document.querySelector(".os-window.dragging"));
  const resized = await page.evaluate(async () => {
    const win = document.querySelector(".os-window.front");
    const grip = win.querySelector(".os-resize");
    const start = win.offsetWidth;
    const event = (type, x) => new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, clientY: 400, bubbles: true });
    grip.dispatchEvent(event("pointerdown", 600));
    window.dispatchEvent(event("pointermove", 640));
    await new Promise(requestAnimationFrame);
    const preview = win.offsetWidth;
    window.dispatchEvent(event("pointercancel", 640));
    return { start, preview, restored: win.offsetWidth };
  });
  assert.ok(resized.preview > resized.start, "resize previews before commit");
  assert.equal(resized.restored, resized.start, "cancelling restores the original size");
  // Use real pointer capture for the edge snap, then verify the saved geometry.
  const bar = await page.locator(".os-window.front .os-titlebar").boundingBox();
  const desktop = await page.locator(".os-desktop").boundingBox();
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(desktop.x + 2, desktop.y + desktop.height / 2, { steps: 4 });
  await page.waitForSelector(".os-snap-ghost:visible", { timeout: 5000 });
  const saved = page.waitForResponse(r => r.url().endsWith("/mcp") && r.request().postDataJSON()?.tool === "snap", { timeout: 5000 });
  await page.mouse.up();
  assert.ok((await (await saved).json()).ok);
  const { doc } = await call("desktop", "state");
  const snapped = doc.windows.find(w => w.id === result.id);
  assert.equal(snapped.x, doc.wm.gap);
  assert.equal(snapped.w, Math.floor((desktop.width - 3 * doc.wm.gap) / 2));
  // Verify startup ordering independently of machine speed. Even when the
  // shell is blocked, the snapshot must be able to finish downloading.
  const gate = Promise.withResolvers();
  await page.route(/\/js\/os\/shell\.js(?:\?|$)/, async route => {
    await gate.promise;
    await route.continue();
  });
  const snapshot = page.waitForResponse(origin + "/os/doc");
  try {
    await page.reload({ waitUntil: "commit" });
    assert.ok((await snapshot).ok());
    assert.equal(await page.locator(".os-window").count(), 0);
  } finally {
    gate.resolve();
  }
  await page.waitForSelector(".os-window");
  await call("desktop", "open", { app: "help" });
  await page.waitForSelector(".help-list .row-line");
  await call("desktop", "open", { app: "audit" });
  await page.waitForSelector(".ops-list.wide .row-line");
  await page.setViewportSize({ width: 390, height: 800 });
  await call("desktop", "workspaceAdd", { name: "Mobile check", switchTo: false });
  const dot = await page.waitForSelector('.os-ws-dots button[title="Mobile check"]');
  await dot.click();
  await page.waitForSelector('.os-ws-dots button.on[title="Mobile check"]');
  assert.ok(await dot.evaluate(el => el.isConnected && el.classList.contains("on")),
    "switching workspaces should retain the tapped button");
  assert.equal(await page.locator(".os-window:visible").count(), 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await braiwser.closeAll();
  stopAllProcsEverywhere();
  killAllSessionsEverywhere();
  srv.closeAllConnections();
  srv.close();
  closeDb();
  await fs.rm(home, { recursive: true, force: true });
}
