import test from "node:test";
import assert from "node:assert/strict";

test("a hidden panel sleeps through missed polls and resumes once when visible", async t => {
  const panel = { hidden: true };
  let changed, calls = 0;
  globalThis.location = { pathname: "/test/os" };
  globalThis.document = new EventTarget();
  globalThis.MutationObserver = class {
    constructor(fn) { changed = fn; }
    observe(target) { assert.equal(target, panel); }
    disconnect() { changed = null; }
  };
  t.after(() => {
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.MutationObserver;
  });
  const { poll } = await import("../apps/gateway/public/js/os/ops.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = poll({ closest: () => panel }, () => { calls++; }, 100);
  t.mock.timers.tick(500);
  assert.equal(calls, 0);
  document.hidden = true;
  panel.hidden = false;
  changed();
  assert.equal(calls, 0);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  changed();
  assert.equal(calls, 1);
  await Promise.resolve();
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  stop();
  await Promise.resolve();
  t.mock.timers.tick(500);
  assert.equal(changed, null);
  assert.equal(calls, 2);
});
