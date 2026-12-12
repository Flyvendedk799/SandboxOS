// os.js — boot the OS experience full screen.
//
// This is the machine as a place: you land in it, and it looks the way you left
// it because the desktop is a document on the server, not state in a tab.

import { $, h, fill, api, slug, toast, toastError } from "../core.js";
import { mountSprite } from "./sprite.js";
import { os, loadOs, connect, onOs, call, select } from "./client.js";
import { startBroker } from "./frames.js";
import { firstRun, needsFirstRun } from "./first-run.js";

mountSprite();

const root = $("#os-root");

// Windows whose renderer needs more than the built-ins have: the Assistant is a
// streaming conversation, and the Studio pane is the builder itself.
function mountSpecial(appId, host) {
  if (appId !== "assistant" && appId !== "studio") return null;
  let closed = false, stop;
  fill(host, h("div.dim", { style: { padding: "14px" } }, "Opening…"));
  const module = appId === "assistant" ? import("./agent.js") : import("./builder.js");
  module.then((app) => {
    if (closed) return;
    if (appId === "assistant") {
      stop = app.mountAssistantWindow(host);
      return;
    }
    const builder = app.createBuilder({});
    builder.el.style.cssText = "width:100%;height:100%;border-right:0;background:transparent;";
    fill(host, builder.el);
    builder.render();
    const off = onOs(() => builder.render());
    stop = () => { off(); builder.destroy?.(); };
  }).catch((error) => {
    if (!closed) fill(host, h("div.dim", { style: { padding: "14px" } }, error.message));
  });
  return () => { closed = true; stop?.(); };
}

startBroker({
  notify: ({ title, body, kind, app }) => call("notify", { title, body, kind, app }).catch(() => {}),
});

(async () => {
  try {
    // Fetch the snapshot while the browser resolves the shell's app modules.
    // Wait for both before subscribing or mounting any windows.
    const [, { createScreen }] = await Promise.all([loadOs(), import("./shell.js")]);
    const screen = createScreen({
      ctx: {
        mountSpecial,
        openStudio: (opts) => {
          // The Studio reads this hash on boot and opens Code on that app, so
          // "open its source" lands on the file rather than on the front page.
          location.href = opts?.code ? `/${slug}/studio#code=app:${encodeURIComponent(opts.code)}` : `/${slug}/studio`;
        },
        onSelect: (id, kind) => select(id, kind),
      },
    });
    root.append(screen.el);
    connect();

    // A machine nobody has set up yet gets one screen first: the single idea,
    // a seed to start from, and a setup that leaves something running (T5.1).
    // It is skippable, and a document that predates the field is left alone.
    if (needsFirstRun(os.doc)) {
      const host = h("div", { id: "os-first-run" });
      root.append(host);
      try {
        const { seeds } = await api.mcp("desktop", "setupSeeds", {});
        await firstRun(host, {
          seeds,
          onDone: () => loadOs(),
        });
      } catch (e) {
        // Never stand between someone and their machine: if the welcome screen
        // itself cannot run, say so once and show the desktop.
        toastError("The welcome screen could not load", e);
      }
      host.remove();
    }

    // Only now does the desktop start painting. Rendering it *behind* the
    // welcome screen would mount every app in the seed, and an app that writes
    // its window state on mount (the Terminal records its session) would be
    // writing against a document first run is about to replace — a refused
    // write, and a "someone else changed it first" notice on a machine nobody
    // else has ever touched.
    onOs(() => screen.render());
    screen.render();
    document.title = `${os.doc.name} · SandboxOS`;
  } catch (e) {
    toastError("Could not load this machine's OS", e);
    root.append(h("div", { style: { padding: "40px", textAlign: "center", color: "var(--stx-text-2)" } },
      h("p", "The OS document could not be read."),
      h("a", { href: `/${slug}` }, "Open Command Central instead")));
  }
})();

// A machine you cannot leave is a trap: one shortcut back to Command Central,
// one to the Studio.
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
  if (e.key.toLowerCase() === "c") { e.preventDefault(); location.href = `/${slug}`; }
  if (e.key.toLowerCase() === "b") { e.preventDefault(); location.href = `/${slug}/studio`; }
});

window.addEventListener("online", () => toast("Back online", { kind: "ok", timeout: 2000 }));
