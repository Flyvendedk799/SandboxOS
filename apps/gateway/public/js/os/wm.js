// wm.js — the window manager.
//
// It reconciles the desktop against the OS document by id rather than redrawing
// it: a window that is still there keeps its element, which means its terminal
// keeps its scrollback and its custom-app iframe is never reloaded. Only geometry,
// chrome and z-order are re-applied. That is the difference between a live desktop
// and a screenshot that refreshes.
//
// Gestures are optimistic and commit once. Dragging paints locally at pointer
// speed and writes a single `desktop.move` on release — sixty writes per drag
// would be sixty audit rows describing one intention.

import { h, fill, icon, api, dialog, toast, toastError } from "../core.js";
import { os, call, localPatch, select, appMeta, widgetMeta, onOs } from "./client.js";
import { mountApp } from "./builtins.js";
import { mountWidget } from "./widgets.js";
import { createFrame, destroyFrame, appSession, reloadFramesFor, onFrameHealth, frameHealth } from "./frames.js";
import { iconName } from "./sprite.js";
import { pruneTree, treeBoxes, treeSashes } from "./lib/layout.js";

/** How close to an edge a drag has to get before it offers to snap. */
const SNAP_EDGE = 26;

/** Below this, floating windows stop being a good idea and the OS goes phone-shaped. */
const COMPACT_WIDTH = 720;

export function createDesktop({ root, ctx = {} }) {
  const wins = new Map();    // window id → {el, body, stop, frame, app}
  const widgets = new Map(); // widget id → {el, stop, frame, kind}
  let gesture = null;

  const design = () => !!os.design;
  const doc = () => os.doc;

  // The desktop may be painted smaller than it is: the Studio renders a 1440×900
  // machine inside a 500px pane by scaling the whole screen. So there are two
  // sizes here and they must not be confused — the *layout* size, which is the
  // viewport the document is arranged for, and the *painted* size, which is what
  // a pointer moves through. `offsetWidth` is the first; the bounding rect is the
  // second; their ratio is the scale a gesture has to divide by. Deciding the
  // phone fold on the painted size is what made the Studio show a phone.
  const viewport = () => ({ w: Math.round(root.offsetWidth), h: Math.round(root.offsetHeight) });
  const scaleOf = () => {
    const r = root.getBoundingClientRect();
    const w = root.offsetWidth;
    return w > 0 && r.width > 0 ? r.width / w : 1;
  };
  const snapGhost = h("div.os-snap-ghost", { hidden: true });
  root.append(snapGhost);
  const guideV = h("div.os-guide.v", { hidden: true });
  const guideH = h("div.os-guide.h", { hidden: true });
  root.append(guideV, guideH);

  /** In design mode a dragged edge that comes within a few pixels of another
   *  element's edge sticks to it, and a guide line says so. Local paint only. */
  const GUIDE = 6;
  function magnetize(item, kind) {
    if (!design()) return item;
    guideV.hidden = guideH.hidden = true;
    const d = doc();
    const others = [
      ...d.windows.filter((w) => w.id !== item.id && w.ws === d.activeWorkspace && !w.min),
      ...d.widgets.filter((g) => g.id !== item.id && g.ws === d.activeWorkspace),
    ];
    const xs = [], ys = [];
    for (const o of others) { xs.push(o.x, o.x + o.w, o.x + o.w / 2); ys.push(o.y, o.y + o.h, o.y + o.h / 2); }
    const mine = { x: [item.x, item.x + item.w, item.x + item.w / 2], y: [item.y, item.y + item.h, item.y + item.h / 2] };
    let best = null;
    for (const [i, mx] of mine.x.entries()) for (const ox of xs) if (Math.abs(mx - ox) <= GUIDE && (!best || Math.abs(mx - ox) < best.d)) best = { d: Math.abs(mx - ox), dx: ox - mx, at: ox };
    if (best) { item.x = Math.round(item.x + best.dx); guideV.hidden = false; guideV.style.left = `${best.at}px`; }
    best = null;
    for (const [i, my] of mine.y.entries()) for (const oy of ys) if (Math.abs(my - oy) <= GUIDE && (!best || Math.abs(my - oy) < best.d)) best = { d: Math.abs(my - oy), dy: oy - my, at: oy };
    if (best) { item.y = Math.round(item.y + best.dy); guideH.hidden = false; guideH.style.top = `${best.at}px`; }
    void kind;
    return item;
  }

  // ── geometry ──────────────────────────────────────────────────────────────

  /** The workspace's tiling tree, pruned to the windows actually on screen, as
   *  pixel boxes. Same tree, same arithmetic as the server — a second viewport
   *  gets different pixels from the same document, which is the whole point. */
  function tileBoxes(list, rect, layout) {
    const d = doc();
    const gap = d.wm.gap ?? 12;
    const ws = d.workspaces.find((w) => w.n === d.activeWorkspace);
    const tree = pruneTree(layout ?? ws?.layout, list.map((w) => w.id));
    const boxes = treeBoxes(tree, { x: 0, y: 0, w: rect.w, h: rect.h }, gap);
    const out = new Map();
    for (const [id, b] of boxes) {
      out.set(id, { left: b.x, top: b.y, width: Math.max(160, b.w), height: Math.max(100, b.h) });
    }
    return { boxes: out, sashes: treeSashes(tree, { x: 0, y: 0, w: rect.w, h: rect.h }, gap) };
  }

  // ── sashes: the grab bars between tiled siblings ───────────────────────────
  const sashLayer = h("div.os-sashes");
  root.append(sashLayer);
  let sashGesture = null;

  // Keep the focused separator and its listeners when only the geometry changes.
  // Replace the split data so a drag still has its original starting ratio.
  let handles = [];
  function paintSashes(sashes) {
    const rebuild = handles.length !== sashes.length || sashes.some((s, i) => {
      const prev = handles[i].split;
      return prev.a !== s.a || prev.b !== s.b || prev.dir !== s.dir;
    });
    if (rebuild) {
      handles = sashes.map(buildSash);
      sashLayer.replaceChildren(...handles.map(h => h.el));
    }
    sashes.forEach((s, i) => {
      const handle = handles[i];
      const { el, split } = handle;
      if (rebuild || split.ratio !== s.ratio) el.setAttribute("aria-valuenow", String(Math.round((s.ratio ?? 0.5) * 100)));
      if (rebuild || split.x !== s.x || split.y !== s.y || split.w !== s.w || split.h !== s.h) {
        Object.assign(el.style, { left: `${s.x}px`, top: `${s.y}px`, width: `${s.w}px`, height: `${s.h}px` });
      }
      handle.split = s;
    });
  }

  function buildSash(s) {
    const el = h("div.os-sash", {
      class: s.dir,
      tabindex: "0",
      role: "separator",
      "aria-orientation": s.dir === "row" ? "vertical" : "horizontal",
      "aria-label": "Resize the split",
    });
    const handle = { el, split: s };
    el.addEventListener("pointerdown", (e) => startSash(e, handle.split));
    // The same commit as a drag, from the keyboard: one `tile` per keypress,
    // which is one intention and one audit row.
    el.addEventListener("keydown", (e) => {
      const s = handle.split;
      const forward = s.dir === "row" ? "ArrowRight" : "ArrowDown";
      const back = s.dir === "row" ? "ArrowLeft" : "ArrowUp";
      if (e.key !== forward && e.key !== back) return;
      e.preventDefault();
      const by = (e.shiftKey ? 0.1 : 0.02) * (e.key === forward ? 1 : -1);
      const ratio = Math.min(0.9, Math.max(0.1, Math.round(((s.ratio ?? 0.5) + by) * 1000) / 1000));
      call("tile", { id: s.a, with: s.b, ratio }).catch((err) => { if (err?.code !== "stale_rev") toastError("Could not resize the split", err); });
    });
    return handle;
  }

  function startSash(e, s) {
    if (e.button !== 0 || stopPointer) return;
    const k = scaleOf();
    e.preventDefault();
    e.stopPropagation();
    sashGesture = { s, sx: e.clientX, sy: e.clientY, ratio: s.ratio, rev: doc().rev };
    const rect = viewport();
    root.classList.add("sashing");
    const onMove = (ev) => {
      if (!sashGesture || sashGesture.rev !== doc().rev) return;
      const delta = (s.dir === "row" ? ev.clientX - sashGesture.sx : ev.clientY - sashGesture.sy) / k;
      const ratio = Math.min(0.9, Math.max(0.1, s.ratio + delta / Math.max(1, s.span)));
      sashGesture.ratio = ratio;
      // Paint locally against the document's tree: the split that separates the
      // first leaf on each side is the one the server will resize too.
      const d = doc();
      const ws = d.workspaces.find((w) => w.n === d.activeWorkspace);
      if (!ws?.layout) return;
      const tree = setRatioBetween(ws.layout, s.a, s.b, ratio);
      const tiles = tileBoxes(d.windows.filter((w) => w.ws === d.activeWorkspace && !w.min && !w.max), rect, tree);
      // Nested separators move with the previewed windows too.
      paintSashes(tiles.sashes);
      for (const [id, box] of tiles.boxes) {
        const entry = wins.get(id);
        if (entry) Object.assign(entry.el.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
      }
    };
    const onUp = (cancelled) => {
      root.classList.remove("sashing");
      const g = sashGesture;
      sashGesture = null;
      if (cancelled || !g || Math.abs(g.ratio - s.ratio) < 0.002) { render(); return; }
      call("tile", { id: s.a, with: s.b, ratio: Math.round(g.ratio * 1000) / 1000, expectRev: g.rev })
        .catch((err) => { render(); if (err?.code !== "stale_rev") toastError("Could not resize the split", err); });
    };
    trackPointer(e, onMove, onUp);
  }

  /** setRatio on the lowest common split of two leaves — the client-side twin of
   *  what `desktop.tile { id, with, ratio }` does. */
  function setRatioBetween(tree, a, b, ratio) {
    const has = (n, id) => (n.type === "leaf" ? n.id === id : has(n.a, id) || has(n.b, id));
    const walk = (n) => {
      if (n.type === "leaf") return n;
      const aInA = has(n.a, a), bInA = has(n.a, b);
      if (aInA && bInA) return { ...n, a: walk(n.a) };
      if (!aInA && !bInA) return { ...n, b: walk(n.b) };
      return { ...n, ratio };
    };
    return walk(tree);
  }

  // The fold is a property of the viewport the document is arranged for — not of
  // the box the pixels landed in. A 1440px desktop scaled into a Studio pane is
  // still a desktop (goal.md T2.1).
  const isCompact = () => viewport().w < COMPACT_WIDTH;

  // ── phone chrome ───────────────────────────────────────────────────────────
  // Same document. On a narrow screen the renderer changes, the model does not:
  // one front window, a strip of workspace dots, and a shelf the widgets slide
  // into rather than vanish from. Nothing here writes a revision on rotate.
  const dots = h("div.os-ws-dots", { hidden: true });
  const shelf = h("div.os-shelf", { hidden: true });
  const shelfHandle = h("button.os-shelf-handle", { title: "Widgets", onclick: () => toggleShelf() }, h("span.grip"), h("span.lbl", "Widgets"));
  const shelfBody = h("div.os-shelf-body");
  shelf.append(shelfHandle, shelfBody);
  root.append(dots, shelf);
  let shelfOpen = false;
  function toggleShelf(open = !shelfOpen) {
    shelfOpen = open;
    shelf.classList.toggle("open", shelfOpen);
    shelfHandle.querySelector(".lbl").textContent = shelfOpen ? "Hide widgets" : "Widgets";
    for (const [, entry] of widgets) entry.frame?.contentWindow?.postMessage({ __sbx: 1, id: "event", type: "event", event: "visibility", detail: { visible: shelfOpen } }, "*");
  }

  let dotsKey;
  function paintDots(d) {
    if (d.workspaces.length < 2) { dots.hidden = true; return; }
    dots.hidden = false;
    const key = JSON.stringify(d.workspaces.map(({ n, name }) => [n, name]));
    if (dotsKey === key) {
      d.workspaces.forEach((w, i) => dots.children[i].classList.toggle("on", w.n === d.activeWorkspace));
      return;
    }
    dotsKey = key;
    dots.replaceChildren(...d.workspaces.map((w) => h("button", {
      class: w.n === d.activeWorkspace ? "on" : "",
      title: w.name, "aria-label": `Workspace ${w.n}: ${w.name}`,
      onclick: () => call("workspaceSwitch", { n: w.n }),
    })));
  }

  // Swipe left/right on the front window's title bar (or the empty desktop) to
  // cycle windows; swipe across the dots to change workspace. One tool call each.
  let swipe = null;
  root.addEventListener("touchstart", (e) => {
    if (!isCompact() || e.touches.length !== 1) return;
    const t = e.touches[0];
    const onBar = e.target.closest(".os-titlebar, .os-ws-dots");
    if (!onBar && e.target !== root) return;
    swipe = { x: t.clientX, y: t.clientY, ws: !!e.target.closest(".os-ws-dots"), at: Date.now() };
  }, { passive: true });
  root.addEventListener("touchend", (e) => {
    if (!swipe) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
    const g = swipe; swipe = null;
    if (Math.abs(dx) < 60 || Math.abs(dy) > 50 || Date.now() - g.at > 600) return;
    const d = doc();
    if (g.ws) {
      const n = d.activeWorkspace + (dx < 0 ? 1 : -1);
      if (d.workspaces.some((w) => w.n === n)) call("workspaceSwitch", { n });
    } else {
      call("cycleFocus", { direction: dx < 0 ? "next" : "prev" }).catch(() => {});
    }
  }, { passive: true });

  // A long press on a title bar is the phone's right-click: the window menu.
  let press = null;
  root.addEventListener("touchstart", (e) => {
    if (!isCompact()) return;
    const bar = e.target.closest(".os-titlebar");
    if (!bar) return;
    const id = bar.closest(".os-window")?.dataset.id;
    press = setTimeout(() => {
      const t = e.touches[0];
      ctx.windowMenu?.({ x: t.clientX, y: t.clientY }, id);
    }, 550);
  }, { passive: true });
  root.addEventListener("touchend", () => clearTimeout(press), { passive: true });
  root.addEventListener("touchmove", () => clearTimeout(press), { passive: true });

  function placeWindow(el, w, tiles, front, rect) {
    // On a phone, "floating windows" is the wrong answer to a real question. The
    // document does not change — the same desktop, the same revision — but only
    // the front window is shown, full-bleed, and the dock becomes the switcher.
    const compact = rect.w < COMPACT_WIDTH;
    const hidden = w.min || w.ws !== doc().activeWorkspace || (compact && w.id !== front);
    if (el.hidden !== hidden) el.hidden = hidden;
    if (compact) {
      Object.assign(el.style, { left: "0px", top: "0px", width: `${rect.w}px`, height: `${rect.h}px` });
      // Only the front window is shown, so its document z is moot here — and
      // the phone chrome (dots, shelf) must sit above it.
      el.style.zIndex = "2";
      return;
    }
    if (w.max) {
      Object.assign(el.style, { left: "8px", top: "8px", width: `${rect.w - 16}px`, height: `${rect.h - 16}px` });
    } else if (tiles?.has(w.id)) {
      const b = tiles.get(w.id);
      Object.assign(el.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    } else {
      Object.assign(el.style, { left: `${w.x}px`, top: `${w.y}px`, width: `${w.w}px`, height: `${w.h}px` });
    }
    el.style.zIndex = String(w.z);
  }

  /** Which snap region a pointer at (x,y) inside the desktop is asking for. */
  function regionAt(p, v) {
    const nearL = p.x < SNAP_EDGE;
    const nearR = v.w - p.x < SNAP_EDGE;
    const nearT = p.y < SNAP_EDGE;
    const nearB = v.h - p.y < SNAP_EDGE;
    if (nearT && nearL) return "topleft";
    if (nearT && nearR) return "topright";
    if (nearB && nearL) return "bottomleft";
    if (nearB && nearR) return "bottomright";
    if (nearT) return "full";
    if (nearL) return "left";
    if (nearR) return "right";
    if (nearB) return "bottom";
    return null;
  }

  /** The same arithmetic the `desktop.snap` tool does, for the preview. */
  function regionBox(region) {
    const { w: vw, h: vh } = viewport();
    const g = doc().wm.gap;
    const halfW = Math.floor((vw - g * 3) / 2);
    const halfH = Math.floor((vh - g * 3) / 2);
    return {
      left: { x: g, y: g, w: halfW, h: vh - g * 2 },
      right: { x: g * 2 + halfW, y: g, w: halfW, h: vh - g * 2 },
      bottom: { x: g, y: g * 2 + halfH, w: vw - g * 2, h: halfH },
      topleft: { x: g, y: g, w: halfW, h: halfH },
      topright: { x: g * 2 + halfW, y: g, w: halfW, h: halfH },
      bottomleft: { x: g, y: g * 2 + halfH, w: halfW, h: halfH },
      bottomright: { x: g * 2 + halfW, y: g * 2 + halfH, w: halfW, h: halfH },
      full: { x: g, y: g, w: vw - g * 2, h: vh - g * 2 },
    }[region] ?? null;
  }

  function showGhost(region) {
    const box = region ? regionBox(region) : null;
    if (!box) { snapGhost.hidden = true; return; }
    snapGhost.hidden = false;
    Object.assign(snapGhost.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
  }

  // ── window construction ───────────────────────────────────────────────────

  function appContent(win, meta) {
    const body = h("div.os-window-body");
    const stopFns = [];
    const appCtx = {
      ...ctx,
      setTitle: (title) => call("windowSet", { id: win.id, title }).catch(() => {}),
      notify: (title, bodyText) => call("notify", { title, body: bodyText ?? "", app: win.app, kind: "ok" }).catch(() => {}),
      onDoc: (fn) => onOs((kind) => { if (kind === "doc") fn(); }),
    };

    if (meta?.kind === "builtin") {
      const stop = mountApp(win.app, body, win, appCtx);
      if (stop) { stopFns.push(stop); return { body, stop: () => stopFns.forEach((f) => f()) }; }
      // A built-in we ship a descriptor for but no renderer (assistant, studio) is
      // supplied by the host page, which knows about chat streams and builder panes.
      const supplied = ctx.mountSpecial?.(win.app, body, win, appCtx);
      if (supplied) stopFns.push(supplied);
      else fill(body, h("div.dim", { style: { padding: "14px", fontSize: "11.5px" } }, `${win.app} has no renderer here.`));
      return { body, stop: () => stopFns.forEach((f) => f()) };
    }

    if (meta?.kind === "url") {
      fill(body, h("iframe", {
        src: meta.source.url,
        sandbox: "allow-scripts allow-same-origin allow-forms allow-popups",
        referrerpolicy: "no-referrer",
      }));
      return { body, stop: () => {} };
    }

    // A bundle: untrusted code, opaque origin, brokered calls.
    const frame = createFrame({
      id: win.app,
      kind: "app",
      onTitle: (title) => call("windowSet", { id: win.id, title }).catch(() => {}),
      onResize: (w, hh) => call("resize", { id: win.id, ...(w ? { w } : {}), ...(hh ? { h: hh } : {}) }).catch(() => {}),
      onClose: () => call("close", { id: win.id }).catch(() => {}),
      // Escape inside the app: focus comes back out to the window's title bar,
      // so the keyboard is the shell's again (goal.md T4.5).
      onFocusOut: () => wins.get(win.id)?.bar?.focus?.(),
    });
    fill(body, frame);
    appSession(win.app).then((s) => {
      if (s.withheld?.length) body.prepend(h("div.perm-warn", `Not granted: ${s.withheld.join(", ")}`));
    });
    return { body, frame, stop: () => destroyFrame(frame) };
  }

  /**
   * The capability ledger for one app: what it declared, what it was granted,
   * what was withheld, and what it has actually called — read from the audit log
   * rather than from anything the app told us.
   */
  async function showLedger(meta) {
    let led;
    try { led = await api.mcp("desktop", "appLedger", { id: meta.id, limit: 40 }); }
    catch (e) { toastError("Could not read the ledger", e); return; }
    const row = (k, v) => h("div.kv", null, h("span.k", k), h("span.v", v));
    const patterns = (list, cls = "") => (list.length
      ? h("span.v.mono", { class: cls }, list.join(", "))
      : h("span.v.dim", "none"));
    const got = await dialog({
      title: `${meta.name} — what it may do`,
      wide: true,
      confirmLabel: led.suspended ? "Restore it" : "Suspend it",
      danger: !led.suspended,
      render: () => h("div.ledger", null,
        row("Declared", patterns(led.declared)),
        row("Granted", patterns(led.granted, "ok")),
        row("Withheld", patterns(led.withheld, "warn")),
        row("Sessions", h("span.v", led.principals.length
          ? `${led.principals.length} minted, ${led.principals.filter((p) => p.live).length} live`
          : "none yet")),
        row("Calls", h("span.v", Object.entries(led.counts).map(([k, n]) => `${n} ${k}`).join(" · ") || "none yet")),
        led.suspended ? h("div.ops-error", null, icon("shield", 13), h("span", led.note)) : null,
        h("div.ops-head", "Recent calls"),
        h("div.ledger-calls", null, ...(led.calls.length
          ? led.calls.map((c) => h("div.ops-line", { class: c.kind === "ok" ? "" : "err" },
              h("span.t", new Date(c.at).toLocaleTimeString()),
              h("span.m.mono", c.tool),
              h("span.t", c.kind)))
          : [h("div.dim.ops-none", "this app has not called anything")])),
        led.principals.length
          ? h("div", { style: { padding: "8px 0 0" } },
              h("button.app-btn", {
                onclick: () => {
                  // One caller, all of its rows: the Audit app filtered to the
                  // principal this app was minted. Scoping is a query, not a
                  // second feature.
                  ctx.launch?.("audit", {
                    principalId: led.principals[0].principalId,
                    scopeLabel: meta.name,
                  });
                },
              }, icon("list", 12), "Everything it has called…"))
          : null,
        h("div.dim", { style: { padding: "8px 0 0", fontSize: "11px", lineHeight: "1.6" } },
          "Suspending revokes its live tokens and mints no new session: the app keeps its window and its source, and its next call is refused."),
      ),
    });
    if (!got) return;
    try {
      await call("appSuspend", { id: meta.id, suspended: !led.suspended });
      toast(led.suspended ? `${meta.name} restored` : `${meta.name} suspended`, {
        body: led.suspended ? "It can hold capabilities again." : "Its tokens are revoked; reload the window to try again.",
        timeout: 3200,
      });
      reloadFramesFor(meta.id);
    } catch (e) { toastError("That did not work", e); }
  }

  function buildWindow(win) {
    const meta = appMeta(win.app);
    const { body, frame, stop } = appContent(win, meta);

    const title = h("span.os-title", win.title);
    // A window is a group with a name, and its title bar is focusable: that is
    // what makes a keyboard-only path to "this window" exist at all, and where
    // focus lands when an app hands it back.
    const bar = h("div.os-titlebar", {
      tabindex: "0",
      role: "toolbar",
      "aria-label": `${win.title} — window controls`,
      onkeydown: (e) => {
        // The window's own keyboard, on its chrome: move it, size it, close it,
        // without a pointer.
        //
        // These commit *unconditionally*, unlike a drag or an inspector field.
        // An arrow key means "eight pixels right of wherever it is now": it is
        // relative, it is repeated, and it is not competing with anybody about a
        // position. Sent with `expectRev`, a nudge pressed in the moment between
        // an agent's write and this tab hearing about it was refused and
        // *silently dropped* — the window simply did not move, and pressing the
        // key again worked, which is the kind of intermittence people stop
        // reporting and start working around.
        const commit = { conditional: false };
        const step = e.shiftKey ? 40 : 8;
        const w = doc().windows.find((x) => x.id === win.id);
        if (!w) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
          if (e.altKey) {
            e.preventDefault();
            const dw = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
            const dh = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
            call("resize", { id: win.id, w: Math.max(200, w.w + dw), h: Math.max(120, w.h + dh) }, commit)
              .catch((err) => { if (!err?.silent) toastError("Could not resize it", err); });
            return;
          }
          e.preventDefault();
          const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
          const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
          call("move", { id: win.id, x: Math.max(0, w.x + dx), y: Math.max(0, w.y + dy) }, commit)
            .catch((err) => { if (!err?.silent) toastError("Could not move it", err); });
          return;
        }
        if (e.key === "Enter") { e.preventDefault(); raise(win.id); (wins.get(win.id)?.body?.querySelector("input, textarea, button, [tabindex]") ?? bar).focus?.(); }
      },
    },
      h("div.os-lights", null,
        h("button.close", { title: "Close", onclick: (e) => { e.stopPropagation(); closeWindow(win.id); } }),
        h("button.min", { title: "Minimise", onclick: (e) => { e.stopPropagation(); call("windowSet", { id: win.id, min: true }); } }),
        h("button.max", { title: "Zoom", onclick: (e) => { e.stopPropagation(); call("windowSet", { id: win.id, max: !win.max }); } }),
      ),
      h("span", { style: { color: meta?.hue ?? "var(--os-accent)", display: "flex", marginLeft: "4px" } }, icon(iconName(meta?.icon ?? "apps"), 14)),
      title,
      // A custom app is a principal with grants of its own. The badge is where
      // that stops being architecture and becomes something you can look at and
      // switch off (goal.md T3.1).
      ...(meta && !meta.builtin && (meta.permissions ?? []).length
        ? [h("button.os-cap", {
            class: meta.suspended ? "off" : "",
            title: meta.suspended
              ? `${meta.name} is suspended — click for its ledger`
              : `${meta.name} may call ${(meta.permissions ?? []).join(", ")} — click for its ledger`,
            onclick: (e) => { e.stopPropagation(); showLedger(meta); },
          }, icon(meta.suspended ? "shield" : "key", 11), String((meta.permissions ?? []).length))]
        : []),
    );

    const grip = h("div.os-resize");
    const el = h("div.os-window", {
      role: "group",
      "aria-label": win.title,
    }, bar, body, grip);
    el.dataset.id = win.id;
    el.dataset.app = win.app;

    bar.addEventListener("pointerdown", (e) => startDrag(e, win.id, "win"));
    bar.addEventListener("dblclick", () => call("windowSet", { id: win.id, max: !doc().windows.find((w) => w.id === win.id)?.max }));
    grip.addEventListener("pointerdown", (e) => startResize(e, win.id, "win"));
    el.addEventListener("pointerdown", (e) => raise(win.id, e.shiftKey), true);

    root.append(el);
    return { el, body, title, bar, grip, frame, stop, app: win.app };
  }

  function closeWindow(id) {
    const entry = wins.get(id);
    if (entry) {
      entry.el.classList.add("closing");
      setTimeout(() => call("close", { id }).catch((e) => toastError("Could not close the window", e)), 90);
    }
  }

  let raiseTimer = null;
  function raise(id, add = false) {
    const w = doc().windows.find((x) => x.id === id);
    if (!w) return;
    if (design()) select(id, "win", { add });
    if (add) return;
    if (w.z >= doc().zTop) return;
    // Coalesce: clicking around inside a window should not write a revision per click.
    clearTimeout(raiseTimer);
    raiseTimer = setTimeout(() => call("focus", { id }).catch(() => {}), 60);
  }

  // ── widget construction ───────────────────────────────────────────────────

  function buildWidget(g) {
    const meta = widgetMeta(g.kind);
    const el = h("div.os-widget");
    el.dataset.id = g.id;
    let stop = () => {};
    let frame = null;

    if (meta && !meta.builtin) {
      // A frame swallows pointer events, so a widget made of one needs somewhere
      // to be picked up by. The strip doubles as its label, which a chrome-less
      // widget otherwise has nowhere to put.
      const handle = h("div.os-widget-handle", h("span", meta.name));
      handle.addEventListener("pointerdown", (e) => {
        if (design()) select(g.id, "widget", { add: e.shiftKey });
        if (!e.shiftKey) startDrag(e, g.id, "widget");
      });
      frame = createFrame({ id: g.kind, kind: "widget" });
      el.append(handle, frame);
      el.classList.add("framed");
      // `refreshMs` is the widget's own request to be ticked. The host keeps the
      // clock, not the frame: a hidden workspace, a folded phone or a background
      // tab pauses it, so a definition cannot burn the machine from off-screen.
      let timer = null;
      const tick = () => {
        if (el.hidden || document.hidden) return;
        try { frame.contentWindow?.postMessage({ __sbx: 1, id: "event", type: "event", event: "tick", detail: { at: Date.now() } }, "*"); }
        catch { /* frame gone */ }
      };
      const arm = () => {
        clearInterval(timer);
        const ms = Number(meta.refreshMs) || 0;
        if (ms >= 1000) timer = setInterval(tick, ms);
      };
      arm();
      const onVis = () => tick();
      document.addEventListener("visibilitychange", onVis);
      stop = () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVis); destroyFrame(frame); };
    } else {
      const inner = mountWidget(g.kind, el, g, ctx);
      if (inner) stop = inner;
      else fill(el, h("div.w-label", g.kind), h("div.dim", { style: { fontSize: "11px", marginTop: "8px" } }, "unknown widget"));
    }

    const grip = h("div.os-resize");
    grip.addEventListener("pointerdown", (e) => startResize(e, g.id, "widget"));
    el.append(grip);

    el.addEventListener("pointerdown", (e) => {
      if (design()) select(g.id, "widget", { add: e.shiftKey });
      if (!e.shiftKey) startDrag(e, g.id, "widget");
    });
    root.append(el);
    return { el, stop, frame, kind: g.kind, propsKey: JSON.stringify(g.props) };
  }

  function placeWidget(el, g, entry, rect) {
    if (rect.w < COMPACT_WIDTH) {
      // The shelf: same element, same widget instance, stacked instead of placed.
      if (el.parentElement !== shelfBody) shelfBody.append(el);
      Object.assign(el.style, { left: "", right: "", top: "", width: "100%", height: `${Math.min(g.h, 220)}px` });
      el.hidden = g.ws !== doc().activeWorkspace;
      return;
    }
    if (el.parentElement !== root) root.append(el);
    el.style.width = `${g.w}px`;
    el.style.height = `${g.h}px`;
    el.style.top = `${g.y}px`;
    if (g.pin === "right") { el.style.right = "20px"; el.style.left = "auto"; }
    else { el.style.left = `${g.x}px`; el.style.right = "auto"; }
    const hidden = g.ws !== doc().activeWorkspace;
    if (el.hidden !== hidden) {
      el.hidden = hidden;
      // A framed widget is told when it comes and goes, so it can stop polling.
      try { entry?.frame?.contentWindow?.postMessage({ __sbx: 1, id: "event", type: "event", event: "visibility", detail: { visible: !hidden } }, "*"); }
      catch { /* frame gone */ }
    }
    if (g.x > rect.w) el.style.left = `${Math.max(0, rect.w - g.w - 20)}px`;
  }

  // ── gestures ──────────────────────────────────────────────────────────────

  // Coalesce high-rate pointer input. Flush the last sample before committing,
  // even when pointerup arrives before the browser's next animation frame.
  let stopPointer = null;
  function trackPointer(start, paint, finish) {
    const target = start.currentTarget;
    const id = start.pointerId;
    let frame = 0, pending = null;
    const flush = () => {
      frame = 0;
      if (pending) paint(pending);
      pending = null;
    };
    const move = (e) => {
      if (e.pointerId !== id) return;
      pending = e;
      if (!frame) frame = requestAnimationFrame(flush);
    };
    const end = (e) => {
      if (e?.pointerId != null && e.pointerId !== id) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
      stopPointer = null;
      cancelAnimationFrame(frame);
      const cancelled = e?.type !== "pointerup";
      if (!cancelled) flush();
      finish(cancelled);
    };
    stopPointer = end;
    // The title bar retains the pointer across embedded applications.
    if (start.isTrusted) target.setPointerCapture(id);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  }

  function begin(e, item, kind, type) {
    const entry = (kind === "win" ? wins : widgets).get(item.id);
    const el = entry.el;
    const rect = root.getBoundingClientRect();
    const size = viewport();
    const scale = size.w && rect.width ? rect.width / size.w : 1;
    const x = kind === "widget" && item.pin === "right" ? el.offsetLeft : item.x;
    const raiseOnDrop = kind === "win" && item.z < doc().zTop && !e.shiftKey;
    // Focus and geometry must be one write. A separate focus request would
    // change the revision while the user is still moving this window.
    if (kind === "win") clearTimeout(raiseTimer);
    gesture = { type, kind, id: item.id, el, rect, size, scale, raiseOnDrop,
      sx: e.clientX, sy: e.clientY, ox: x, oy: item.y, ow: item.w, oh: item.h,
      rev: doc().rev, region: null, at: null };
    if (raiseOnDrop) el.style.zIndex = String(doc().zTop + 1);
    el.classList.add("dragging");
    if (type === "move") el.style.willChange = "translate";
    e.preventDefault();
    trackPointer(e, paintGesture, finishGesture);
  }

  function startDrag(e, id, kind) {
    if (e.button !== 0 || stopPointer || isCompact()) return;
    if (kind === "win" && doc().wm.mode === "tiling") return;
    if (e.target.closest("input, textarea, select, button, a, iframe, .os-resize")) return;
    const item = (kind === "win" ? doc().windows : doc().widgets).find((x) => x.id === id);
    if (!item || (kind === "win" && item.max)) return;
    begin(e, item, kind, "move");
  }

  function startResize(e, id, kind) {
    if (e.button !== 0 || stopPointer || isCompact()) return;
    const item = (kind === "win" ? doc().windows : doc().widgets).find((x) => x.id === id);
    if (!item) return;
    e.stopPropagation();
    begin(e, item, kind, "resize");
  }

  function snap(v) {
    const grid = doc().wm.snap ? (doc().wm.gridSize ?? 8) : 1;
    return Math.round(v / grid) * grid;
  }

  function paintGesture(e) {
    const g = gesture;
    const dx = (e.clientX - g.sx) / g.scale;
    const dy = (e.clientY - g.sy) / g.scale;
    if (g.type === "move") {
      if (g.kind === "win") {
        const region = regionAt({
          x: (e.clientX - g.rect.left) / g.scale,
          y: (e.clientY - g.rect.top) / g.scale,
        }, g.size);
        if (region !== g.region) showGhost(region);
        g.region = region;
      }
      const box = magnetize({ id: g.id, w: g.ow, h: g.oh,
        x: Math.max(0, snap(g.ox + dx)), y: Math.max(0, snap(g.oy + dy)) }, g.kind);
      g.at = { x: box.x, y: box.y };
      g.el.style.translate = `${box.x - g.ox}px ${box.y - g.oy}px`;
    } else {
      const w = Math.max(g.kind === "win" ? 200 : 120, snap(g.ow + dx));
      const h = Math.max(g.kind === "win" ? 120 : 80, snap(g.oh + dy));
      g.at = { w, h };
      g.el.style.width = `${w}px`;
      g.el.style.height = `${h}px`;
    }
  }

  function finishGesture(cancelled) {
    const g = gesture;
    gesture = null;
    g.el.classList.remove("dragging");
    g.el.style.translate = g.el.style.willChange = "";
    snapGhost.hidden = guideV.hidden = guideH.hidden = true;
    const item = (g.kind === "win" ? doc().windows : doc().widgets).find((x) => x.id === g.id);
    if (!item) return;
    if (cancelled) { render(); return; }
    if (g.region) {
      const box = regionBox(g.region);
      Object.assign(g.el.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
      call("snap", { id: g.id, region: g.region, viewport: viewport(), expectRev: g.rev })
        .catch((e) => { render(); if (!e.silent) toastError("Could not snap the window", e); });
      return;
    }
    const moved = g.at && (g.type === "move"
      ? g.at.x !== g.ox || g.at.y !== g.oy
      : g.at.w !== g.ow || g.at.h !== g.oh);
    if (!moved) {
      if (g.raiseOnDrop) raise(g.id);
      return;
    }
    const tool = g.kind === "widget" ? "widgetSet" : g.type === "move" ? "move" : "resize";
    if (g.kind === "widget" && g.type === "move") g.at.pin = "none";
    // Only the moving element changes during the drag. Notify Studio and the
    // rest of the shell once, on release, unless a newer revision arrived.
    if (doc().rev === g.rev) {
      localPatch(() => Object.assign(item, g.at));
      if (g.raiseOnDrop) g.el.style.zIndex = String(doc().zTop + 1);
    }
    call(tool, { id: g.id, ...g.at, ...(g.raiseOnDrop ? { raise: true } : {}), expectRev: g.rev })
      .catch((e) => { if (!e.silent) toastError("Could not save the layout", e); });
  }

  // ── render ────────────────────────────────────────────────────────────────

  function render() {
    const d = doc();
    if (!d) return;
    const rect = viewport();
    root.classList.toggle("design", design());
    root.classList.toggle("tiling", d.wm.mode === "tiling");

    // Windows.
    const live = new Set(d.windows.map((w) => w.id));
    for (const [id, entry] of wins) {
      if (!live.has(id)) { entry.stop?.(); entry.el.remove(); wins.delete(id); }
    }
    const openHere = d.windows.filter((w) => w.ws === d.activeWorkspace && !w.min);
    const compact = rect.w < COMPACT_WIDTH;
    root.classList.toggle("compact", compact);
    if (compact) paintDots(d);
    else dots.hidden = true;
    shelf.hidden = !compact || !d.widgets.some((g) => g.ws === d.activeWorkspace);
    if (!compact && shelfOpen) toggleShelf(false);
    const tiled = !compact && d.wm.mode === "tiling" ? tileBoxes(openHere.filter((w) => !w.max), rect) : null;
    const tiles = tiled?.boxes ?? null;
    if (!sashGesture) paintSashes(tiled?.sashes ?? []);
    sashLayer.hidden = !tiled;
    const front = [...openHere].sort((a, b) => b.z - a.z)[0]?.id ?? null;

    for (const w of d.windows) {
      let entry = wins.get(w.id);
      if (!entry) { entry = buildWindow(w); wins.set(w.id, entry); }
      else if (entry.app !== w.app) {
        // The same id cannot change app, but a fork can reuse ids: rebuild.
        entry.stop?.(); entry.el.remove();
        entry = buildWindow(w); wins.set(w.id, entry);
      }
      if (entry.title.textContent !== w.title) entry.title.textContent = w.title;
      entry.el.classList.toggle("selected", design() && (os.sel.id === w.id || os.sel.ids?.includes(w.id)));
      entry.el.classList.toggle("front", w.id === front);
      entry.el.classList.toggle("draggable", !compact && d.wm.mode === "floating" && !w.max);
      entry.grip.hidden = compact || d.wm.mode === "tiling" || w.max;
      if (gesture?.el !== entry.el) placeWindow(entry.el, w, tiles, front, rect);
    }

    // Widgets.
    const liveW = new Set(d.widgets.map((g) => g.id));
    for (const [id, entry] of widgets) {
      if (!liveW.has(id)) { entry.stop?.(); entry.el.remove(); widgets.delete(id); }
    }
    for (const g of d.widgets) {
      let entry = widgets.get(g.id);
      if (!entry || entry.kind !== g.kind || (["clock", "calendar", "weather", "jobs", "audit"].includes(g.kind) && entry.propsKey !== JSON.stringify(g.props))) {
        entry?.stop?.(); entry?.el.remove();
        entry = buildWidget(g);
        widgets.set(g.id, entry);
      }
      entry.el.classList.toggle("selected", design() && (os.sel.id === g.id || os.sel.ids?.includes(g.id)));
      entry.el.classList.add("draggable");
      if (gesture?.el !== entry.el) placeWidget(entry.el, g, entry, rect);
    }
  }

  /** The window in front on this workspace — what a keyboard shortcut acts on. */
  function focused() {
    const d = doc();
    if (!d) return null;
    return d.windows
      .filter((w) => w.ws === d.activeWorkspace && !w.min)
      .sort((a, b) => b.z - a.z)[0] ?? null;
  }

  // Clicking inside a custom app's frame never reaches us — the frame is a
  // separate document — so a window made of one would never come to the front.
  // Focus moving to an iframe is the signal we do get, and it means exactly that.
  const onBlur = () => setTimeout(() => {
    const active = document.activeElement;
    if (active?.tagName !== "IFRAME") return;
    const id = active.closest(".os-window")?.dataset.id;
    if (id) raise(id);
  }, 0);
  window.addEventListener("blur", onBlur);

  // Arrow keys nudge the selection by the grid in design mode — one `move` per
  // keystroke, but a held key coalesces into one write when it lets go.
  let nudge = null;
  function onNudgeKey(e) {
    if (!design() || !os.sel.ids?.length) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    if (e.metaKey || e.ctrlKey || e.target.closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    const step = (doc().wm.gridSize ?? 8) * (e.shiftKey ? 5 : 1);
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    localPatch((d) => {
      for (const id of os.sel.ids) {
        const it = d.windows.find((w) => w.id === id) ?? d.widgets.find((g) => g.id === id);
        if (!it) continue;
        it.x = Math.max(0, it.x + dx); it.y = Math.max(0, it.y + dy);
        if (it.kind) it.pin = "none";
      }
    });
    clearTimeout(nudge);
    nudge = setTimeout(() => {
      const items = os.sel.ids.map((id) => doc().windows.find((w) => w.id === id) ?? doc().widgets.find((g) => g.id === id))
        .filter(Boolean).map((it) => ({ id: it.id, x: it.x, y: it.y, ...(it.kind ? { pin: "none" } : {}) }));
      if (items.length) call("move", { items }).catch((err) => toastError("Could not move the selection", err));
    }, 250);
  }
  document.addEventListener("keydown", onNudgeKey);

  // Tiling geometry and the compact/floating decision both depend on our size.
  const ro = new ResizeObserver(() => render());
  ro.observe(root);

  // An app that has stopped answering the watchdog is *said*, not left as a dead
  // rectangle: a card over the frame with the three things you might want, and a
  // window that still drags, closes and zooms because the shell is not the app
  // (goal.md T4.3).
  function paintStuck(entry, stuck) {
    if (!entry) return;
    const existing = entry.el.querySelector(".os-stuck");
    if (!stuck) { existing?.remove(); return; }
    if (existing) return;
    const card = h("div.os-stuck", null,
      h("div.card", null,
        icon("bell", 20),
        h("h3", `${appMeta(entry.app)?.name ?? entry.app} stopped responding`),
        h("p", "It has not answered the shell for a few seconds. Its window still works; the app inside it is busy or stuck."),
        h("div.row", null,
          h("button.app-btn", { onclick: () => { reloadFramesFor(entry.app); paintStuck(entry, false); } }, "Reload it"),
          h("button.app-btn", { onclick: () => ctx.openStudio?.({ code: entry.app }) }, "Open its source"),
          h("button.app-btn.danger", { onclick: () => closeWindow(entry.id ?? entry.el.dataset.id) }, "Close the window"))));
    entry.el.append(card);
  }

  const offHealth = onFrameHealth((appId, stuck) => {
    for (const [id, entry] of wins) {
      if (entry.app !== appId) continue;
      paintStuck({ ...entry, id }, stuck);
    }
  });

  // An app whose source just changed should show the change. This is what closes
  // the loop when the agent (or you, in the Studio's Code tab) writes a file.
  const offBundle = onOs((kind) => {
    if (typeof kind === "string" && kind.startsWith("bundle:")) {
      const id = kind.slice(7);
      reloadFramesFor(id, { path: os.lastBundleChange?.id === id ? os.lastBundleChange.path : null });
    }
  });

  return {
    render,
    focused,
    viewport,
    destroy() {
      stopPointer?.();
      clearTimeout(raiseTimer);
      clearTimeout(nudge);
      ro.disconnect();
      offBundle();
      offHealth();
      document.removeEventListener("keydown", onNudgeKey);
      window.removeEventListener("blur", onBlur);
      for (const e of wins.values()) { e.stop?.(); e.el.remove(); }
      for (const e of widgets.values()) { e.stop?.(); e.el.remove(); }
      wins.clear();
      widgets.clear();
    },
  };
}
