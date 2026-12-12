// builtins.js — the applications the OS ships with.
//
// Each is a small, real client of the Kernel: Files calls `fs.*`, Console runs a
// Command Central line, Observability calls `metrics.*`, Browser drives a
// Braiwser session. None of them has a private channel — everything they do, an agent
// could do, and every call lands in the same audit log.
//
// A built-in and a custom app are the same thing to the window manager. These are
// only "built in" in the sense that we shipped the code; delete one from the dock
// and write your own, and the OS will not notice the difference.

import {
  h, fill, icon, api, slug, fmtBytes, toastError, toast, dialog, confirmDialog, menu,
  dirname, basename, extname,
} from "../core.js";
import { watchMetrics, cpuText, memoryText } from "../live-metrics.js";
import { call, os } from "./client.js";
import { KEY_ACTIONS, prettyChord } from "./lib/keys.js";

/** Who can still interrupt you while do-not-disturb is on. */
const NOTIFY_SOURCES = [["agents", "agents"], ["procs", "processes"], ["apps", "apps"], ["system", "the system"]];
import { projectControls } from "./project-run.js";
import { droppedPaths } from "./folder-upload.js";
import { mountTerminal } from "./terminal.js";

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico"]);
const fileUrl = (p, download) => `/${slug}/file?path=${encodeURIComponent(p)}${download ? "&download=1" : ""}`;
const join = (dir, name) => (dir === "." ? name : `${dir}/${name}`);

/** Which app opens this file — the document's associations, else Files itself. */
export function appFor(path) {
  return os.doc?.shell?.associations?.[extname(path)] ?? null;
}

// ── Files ───────────────────────────────────────────────────────────────────

const files = {
  mount(host, win, ctx) {
    const initialFile = win.props?.file;
    let cwd = win.props?.path ?? ".";
    let openPath = null;
    let entries = [];

    let navigation = 0;
    let lastLocation = { path: win.props?.path ?? ".", file: win.props?.file ?? null };
    function recordLocation(file) {
      if (lastLocation.path === cwd && lastLocation.file === file) return;
      lastLocation = { path: cwd, file };
      call("windowSet", { id: win.id, props: lastLocation }).catch(() => {});
    }
    let saving = false;
    let guideHeadline = !!win.props?.welcomeEdit;
    const hint = h("div.project-hint", { hidden: true }, "Change the text inside <h1>, then press Save.");
    const drafts = new Map();
    const draftKey = (path) => JSON.stringify(["sbx.draft", slug, os.snap?.viewerId, path]);
    const draft = (path) => {
      if (drafts.has(path)) return drafts.get(path);
      try { return localStorage.getItem(draftKey(path)); } catch { return null; }
    };
    let warned = false;
    function setDraft(path, value) {
      if (value == null) drafts.delete(path); else drafts.set(path, value);
      try {
        if (value == null) localStorage.removeItem(draftKey(path));
        else localStorage.setItem(draftKey(path), value);
      } catch {
        if (!warned) toast("Draft held in this window", { body: "Browser storage is full or unavailable. Save before closing." });
        warned = true;
      }
    }
    const crumbs = h("div.path");
    const listEl = h("div.file-list");
    const paneEl = h("div.file-pane");
    const saveBtn = h("button.app-btn", { onclick: () => save(), disabled: true }, "Save");
    const uploads = h("div.uploads", { role: "status" });
    const drop = h("div.app-body", { style: { display: "flex" } }, listEl, paneEl);
    const previewBtn = h("button.app-btn", { title: "Open beside editor", onclick: choosePreview }, "Preview");
    let previewRoot = win.props?.previewRoot ?? cwd;
    let previewPort = Number(win.props?.previewPort) || 0;
    const preview = h("iframe.project-preview", { title: "Live project preview", sandbox: "allow-same-origin", hidden: true });
    const interactive = h("div.interactive-preview", { hidden: true });
    let stopBrowser = null, reloadBrowser = null;
    const modeButton = h("button.app-btn", { onclick: () => setInteractive(!stopBrowser) }, "Run JavaScript");
    const previewPane = h("div.project-preview-pane", { hidden: true },
      h("div.preview-mode", null, h("span", "Page preview"),
        h("button.app-btn", { title: "Refresh preview", onclick: refreshPreview }, icon("refresh", 12)), modeButton), preview, interactive);
    drop.append(previewPane);
    function setInteractive(on) {
      stopBrowser?.();
      stopBrowser = null; reloadBrowser = null;
      interactive.hidden = !on;
      preview.hidden = on;
      modeButton.textContent = on ? "Static preview" : "Run JavaScript";
      if (on) {
        stopBrowser = browser.mount(interactive, { id: win.id + "-preview-" + Math.random().toString(36).slice(2), props: { port: previewPort } }, {
          embedded: true, bindReload: fn => { reloadBrowser = fn; },
        });
      } else {
        fill(interactive);
        if (previewPort) preview.src = `/${slug}/p/${previewPort}/`;
      }
    }
    function showPreview(port, root) {
      previewPort = port;
      previewRoot = root.split("/").filter(part => part && part !== ".").join("/") || ".";
      previewPane.hidden = false;
      setInteractive(false);
      previewBtn.title = "Close preview";
      previewBtn.setAttribute("aria-pressed", "true");
      drop.classList.add("has-preview");
    }
    const project = projectControls({
      openPreview: async (port, root) => {
        showPreview(port, root);
        await call("windowSet", { id: win.id, props: { previewPort, previewRoot } });
      },
      logs: job => ctx.launch("jobs", { job }),
    });
    if (previewPort) showPreview(previewPort, previewRoot);
    async function choosePreview() {
      if (!previewPane.hidden) {
        stopBrowser?.(); stopBrowser = null; reloadBrowser = null;
        fill(interactive);
        previewPane.hidden = true;
        previewBtn.title = "Open beside editor";
        previewBtn.setAttribute("aria-pressed", "false");
        preview.removeAttribute("src");
        drop.classList.remove("has-preview");
        call("windowSet", { id: win.id, props: { previewPort: null } }).catch(() => {});
        return;
      }
      try {
        const { ports } = await api.mcp("ports", "list", {});
        if (!ports.length) { toast("No exposed ports", { body: "Run a project and expose its port to preview it here." }); return; }
        const picked = await dialog({ title: "Open beside editor", fields: [
          { name: "port", label: "Served project", type: "select", options: ports.map((p) => ({ value: String(p.port), label: (p.name || "Project") + " · " + p.port })) },
          { name: "root", label: "Project folder", value: cwd },
        ], confirmLabel: "Open preview" });
        if (!picked) return;
        showPreview(Number(picked.port), picked.root.trim() || ".");
        await call("windowSet", { id: win.id, props: { previewRoot, previewPort } });
      } catch (err) { toastError("Could not open preview", err); }
    }
    function refreshPreview() {
      if (reloadBrowser) reloadBrowser(); else if (previewPort) preview.src = preview.src;
    }
    function reloadPreview(e) {
      if (previewPane.hidden || !(previewRoot === "." || e.detail.path.startsWith(previewRoot + "/"))) return;
      refreshPreview();
    }
    window.addEventListener("sbx-file-saved", reloadPreview);
    // Dual pane: a second listing, for moving things between two places.
    let dual = !!win.props?.dual;
    const listEl2 = h("div.file-list.second", { hidden: !dual });
    drop.insertBefore(listEl2, paneEl);
    let cwd2 = win.props?.path2 ?? ".";
    // Tide: which files changed since the last mark, as a badge, when the
    // machine has a workspace. No workspace, no badges — not fake ones.
    let changed = new Map();
    let tideWorkspace = null;
    async function tideStatus() {
      const ws = await api.tryMcp("tide", "listWorkspaces", {});
      const first = ws?.workspaces?.[0];
      const name = typeof first === "string" ? first : first?.name;
      tideWorkspace = name ?? null;
      if (!name) { changed = new Map(); return; }
      const st = await api.tryMcp("tide", "status", { workspace: name });
      changed = new Map((st?.changes ?? []).map((c) => [String(c.path ?? c.file ?? c).replace(/^\.\//, ""), c.kind ?? c.status ?? "changed"]));
    }

    fill(host, h("div.app", null,
      h("div.app-bar.files-toolbar", null,
        h("button.app-btn", { title: "Up a level", onclick: () => go(dirname(cwd)) }, icon("back", 12)),
        crumbs,
        saveBtn,
        previewBtn,
        h("button.app-btn", { title: "Files menu", onclick: (e) => newMenu(e.currentTarget) }, "File ▾"),
        h("button.app-btn", { title: dual ? "One pane" : "Two panes", onclick: () => { dual = !dual; listEl2.hidden = !dual; call("windowSet", { id: win.id, props: { dual } }).catch(() => {}); if (dual) go2(cwd2); } }, icon("split", 12)),
        h("button.app-btn", { title: "Refresh", onclick: () => go(cwd) }, icon("refresh", 12)),
      ),
      hint,
      project.el, uploads, drop,
    ));

    async function go2(path) {
      cwd2 = path || ".";
      call("windowSet", { id: win.id, props: { path2: cwd2 } }).catch(() => {});
      try {
        const r = await api.mcp("fs", "list", { path: cwd2 });
        const list = [...r.entries].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
        fill(listEl2,
          h("button.row-line.head", { onclick: () => go2(dirname(cwd2)) }, h("span", cwd2 === "." ? "/" : `/${cwd2}`), h("span.sz", "↑")),
          ...list.map((e) => {
            const p = join(cwd2, e.name);
            return h("button.row-line", {
              onclick: () => (e.type === "dir" ? go2(p) : open(p)),
              oncontextmenu: (ev) => { ev.preventDefault(); menu({ x: ev.clientX, y: ev.clientY }, [
                { label: `Move to ${cwd === "." ? "/" : "/" + cwd}`, run: async () => { try { await api.mcp("fs", "move", { from: p, to: join(cwd, e.name) }); go(cwd); go2(cwd2); } catch (err) { toastError("Could not move", err); } } },
                { label: `Copy to ${cwd === "." ? "/" : "/" + cwd}`, run: async () => { try { await api.mcp("fs", "copy", { from: p, to: join(cwd, e.name) }); go(cwd); } catch (err) { toastError("Could not copy", err); } } },
              ]); },
            }, h("span", e.type === "dir" ? `${e.name}/` : e.name), h("span.sz", e.type === "dir" ? "" : fmtBytes(e.size)));
          }));
      } catch (e) { fill(listEl2, h("div.dim", { style: { padding: "10px", fontSize: "11px" } }, e.message)); }
    }

    // ── listing ─────────────────────────────────────────────────────────────

    async function go(path, file = null, line = null) {
      const ticket = ++navigation;
      project.clear();
      cwd = path || ".";
      openPath = null;
      paneEl._ta = null; fill(paneEl); saveBtn.disabled = true; hint.hidden = true;
      entries = []; fill(listEl);
      recordLocation(file);
      crumbs.textContent = cwd === "." ? "/" : `/${cwd}`;
      try {
        const [r] = await Promise.all([api.mcp("fs", "list", { path: cwd }), tideStatus()]);
        if (ticket !== navigation) return;
        entries = [...r.entries].sort((a, b) =>
          (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
        paint();
        project.load(cwd, entries.some(e => e.name === project.profile));
        if (file) await open(file, line);
      } catch (e) {
        if (ticket !== navigation) return;
        fill(listEl, h("div.dim", { style: { padding: "10px", fontSize: "11px" } }, e.message));
      }
    }

    function paint() {
      if (!entries.length) {
        fill(listEl, h("div.dim", { style: { padding: "10px", fontSize: "11px" } }, "empty"));
        return;
      }
      fill(listEl, ...entries.map((e) => {
        const p = join(cwd, e.name);
        return h("button.row-line", {
          class: p === openPath ? "on" : "",
          onclick: () => (e.type === "dir" ? go(p) : open(p)),
          ondblclick: () => { if (e.type !== "dir") launchWith(p); },
          oncontextmenu: (ev) => { ev.preventDefault(); rowMenu(ev, e, p); },
        }, h("span", e.type === "dir" ? `${e.name}/` : e.name + (draft(p) != null ? " •" : "")),
          // The badge is a button, and it goes where the change lives: Sync, on
          // the workspace it belongs to (T1.4). A badge that only tells you
          // something changed leaves you to go and find it.
          changed.has(p)
            ? h("button.tide-badge", {
                title: `Tide: ${changed.get(p)} since the last mark — open Sync`,
                onclick: (ev) => { ev.stopPropagation(); ctx.launch?.("sync", { workspace: tideWorkspace }); },
              }, changed.get(p)[0].toUpperCase())
            : null,
          h("span.sz", e.type === "dir" ? "" : fmtBytes(e.size)));
      }));
    }

    function rowMenu(ev, entry, p) {
      const owner = entry.type === "file" ? appFor(p) : null;
      menu({ x: ev.clientX, y: ev.clientY }, [
        entry.type === "dir" ? { label: "Project run settings…", run: async () => { await go(p); await project.configure(p); } } : null,
        entry.type === "file" && owner
          ? { label: `Open in ${appName(owner)}`, icon: "window", run: () => launchWith(p) }
          : null,
        entry.type === "file" ? { label: "Open with…", icon: "apps", run: () => openWith(p) } : null,
        { label: "Download", icon: "save", disabled: entry.type === "dir", run: () => window.open(fileUrl(p, true), "_blank") },
        "-",
        { label: "Rename…", run: () => rename(p, entry.name) },
        { label: "Move to Trash", icon: "trash", run: () => remove(p, entry) },
      ].filter(Boolean));
    }

    const appName = (id) => (os.snap?.apps ?? []).find((a) => a.id === id)?.name ?? id;

    /** Open a file in whatever app claims its extension. */
    async function launchWith(p) {
      const appId = appFor(p);
      if (!appId) { open(p); return; }
      try { await call("open", { app: appId, props: { path: p } }); }
      catch (e) { toastError(`Could not open ${basename(p)}`, e); }
    }

    async function openWith(p) {
      const apps = (os.snap?.apps ?? []).filter((a) => a.id !== "settings");
      const got = await dialog({
        title: `Open ${basename(p)} with…`,
        fields: [
          { name: "app", label: "Application", type: "select", value: appFor(p) ?? "notes",
            options: apps.map((a) => ({ value: a.id, label: a.name })) },
          { name: "always", label: "Also make it the default for " + (extname(p) || "this kind"), type: "select",
            value: "no", options: [{ value: "no", label: "No" }, { value: "yes", label: "Yes" }] },
        ],
        confirmLabel: "Open",
      });
      if (!got?.app) return;
      if (got.always === "yes" && extname(p)) {
        call("associate", { ext: extname(p), app: got.app }).catch(() => {});
      }
      call("open", { app: got.app, props: { path: p } }).catch((e) => toastError("Could not open", e));
    }

    // ── viewing and editing ─────────────────────────────────────────────────

    async function open(path, line = null) {
      const ticket = ++navigation;
      hint.hidden = true;
      paneEl._ta = null;
      fill(paneEl);
      recordLocation(path);
      openPath = path;
      saveBtn.disabled = true;
      paint();
      if (IMAGE.has(extname(path))) {
        fill(paneEl, h("img", { src: fileUrl(path), style: { maxWidth: "100%", display: "block", margin: "10px auto" } }));
        return;
      }
      try {
        const r = await api.mcp("fs", "read", { path });
        const ta = h("textarea.note-editor", { spellcheck: "false", style: { fontFamily: "var(--mono)", fontSize: "11px" } });
        if (ticket !== navigation) return;
        const recovered = draft(path);
        ta.value = recovered ?? r.content;
        ta.dataset.path = path;
        saveBtn.disabled = saving || recovered == null;
        ta.addEventListener("input", () => {
          const wasDirty = draft(path) != null;
          setDraft(path, ta.value);
          saveBtn.disabled = saving;
          if (!wasDirty) paint();
        });
        ta.addEventListener("keydown", (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save(ta); }
        });
        paneEl._ta = ta;
        fill(paneEl, ta);
        hint.hidden = !win.props?.welcomeEdit || path !== "welcome/index.html";
        if (guideHeadline && !hint.hidden && recovered == null) {
          const match = /<h1>([^<]*)<\/h1>/i.exec(ta.value);
          if (match) { ta.focus(); ta.setSelectionRange(match.index + 4, match.index + 4 + match[1].length); }
        }
        guideHeadline = false;
        if (line) {
          const lines = ta.value.split("\n");
          const start = lines.slice(0, line - 1).reduce((offset, text) => offset + text.length + 1, 0);
          ta.focus();
          ta.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
          ta.scrollTop = Math.max(0, (line - 3) * (parseFloat(getComputedStyle(ta).lineHeight) || 16));
        }
      } catch (e) {
        if (ticket !== navigation) return;
        fill(paneEl, h("div.dim", { style: { padding: "12px", fontSize: "11px" } },
          `${e.message}. Binary files can still be downloaded from the right-click menu.`));
      }
    }

    async function save(ta = paneEl._ta) {
      if (!ta || saving || ta.dataset.path !== openPath) return;
      const path = openPath, content = ta.value;
      saving = true;
      saveBtn.disabled = true;
      try {
        await api.mcp("fs", "write", { path, content });
        if (draft(path) === content) setDraft(path, null);
        paint();
        window.dispatchEvent(new CustomEvent("sbx-file-saved", { detail: { path } }));
        ctx.notify?.(`Saved ${basename(path)}`);
      } catch (e) { toastError("Could not save", e); }
      finally { saving = false; saveBtn.disabled = !paneEl._ta || draft(openPath) == null; }
    }

    // ── mutating ────────────────────────────────────────────────────────────

    function newMenu(anchor) {
      menu(anchor, [
        { label: "Open Trash…", run: showTrash },
        { label: "Configure this project…", run: () => project.configure(cwd) },
        { label: "New file…", icon: "plus", run: () => create("file") },
        { label: "New folder…", icon: "files", run: () => create("dir") },
        "-",
        { label: "Upload…", icon: "up", run: () => pickUpload(false) },
        { label: "Upload folder…", icon: "up", run: () => pickUpload(true) },
      ]);
    }

    async function create(kind) {
      const got = await dialog({
        title: kind === "dir" ? "New folder" : "New file",
        fields: [{ name: "name", label: "Name", placeholder: kind === "dir" ? "notes" : "notes.md" }],
        confirmLabel: "Create",
      });
      if (!got?.name) return;
      const p = join(cwd, got.name.trim());
      try {
        if (kind === "dir") await api.mcp("fs", "mkdir", { path: p });
        else await api.mcp("fs", "write", { path: p, content: "" });
        await go(cwd);
        if (kind === "file") open(p);
      } catch (e) { toastError("Could not create it", e); }
    }

    async function rename(p, name) {
      const got = await dialog({ title: "Rename", fields: [{ name: "name", label: "New name", value: name }], confirmLabel: "Rename" });
      if (!got?.name || got.name === name) return;
      try {
        await api.mcp("fs", "move", { from: p, to: join(cwd, got.name.trim()) });
        go(cwd);
      } catch (e) { toastError("Could not rename", e); }
    }

    async function remove(p, entry) {
      try {
        const result = await api.mcp("fs", "trash", { path: p });
        const notice = toast(`Moved ${entry.name} to Trash`, { timeout: 10000 });
        notice?.append(h("button.app-btn", { onclick: async () => {
          if (await restoreItem(result.id)) notice.remove();
        } }, "Undo"));
        go(cwd, openPath === p ? null : openPath);
      } catch (e) { toastError("Could not move to Trash", e); }
    }

    async function restoreItem(id) {
      try {
        const item = await api.mcp("fs", "restore", { id });
        toast("Restored " + item.path);
        if (host.isConnected) go(cwd, openPath);
        return true;
      } catch (err) { toastError("Could not restore item", err); return false; }
    }

    async function showTrash() {
      try {
        const { items } = await api.mcp("fs", "trashList", {});
        if (!items.length) { toast("Trash is empty"); return; }
        const picked = await dialog({ title: "Trash", fields: [{ name: "id", label: "Restore to original location", type: "select",
          options: items.map(i => ({ value: i.id, label: i.path + " · " + new Date(i.deletedAt).toLocaleString() })) }], confirmLabel: "Restore" });
        if (picked) await restoreItem(picked.id);
      } catch (err) { toastError("Could not open Trash", err); }
    }

    // ── upload ──────────────────────────────────────────────────────────────

    function pickUpload(folder) {
      const input = h("input", { type: "file", multiple: true, style: { display: "none" } });
      if (folder) input.setAttribute("webkitdirectory", "");
      const target = cwd;
      input.addEventListener("change", () => upload(Array.from(input.files, file => ({ path: file.webkitRelativePath || file.name, file })), target));
      host.append(input);
      input.click();
      setTimeout(() => input.remove(), 60_000);
    }

    async function upload(items, target) {
      if (!items.length) return;
      const row = h("div.project-status");
      uploads.append(row);
      async function run(pending) {
        const failures = [];
        let done = items.length - pending.length;
        for (const item of pending) {
          row.textContent = `Uploading to /${target === "." ? "" : target} · ${done}/${items.length} · ${item.path}`;
          try {
            const dest = join(target, item.path);
            if (item.file) await api.uploadFile(dest, item.file);
            else await api.mcp("fs", "mkdir", { path: dest });
            done++;
          } catch (e) { failures.push({ item, error: e.message }); }
        }
        fill(row, `${done}/${items.length} uploaded`,
          failures.length ? h("button.app-btn", { title: failures.map(f => f.item.path + ": " + f.error).join("\n"),
            onclick: () => run(failures.map(f => f.item)) }, `Retry ${failures.length} failed`) : null,
          h("button.app-btn", { onclick: () => row.remove() }, "Dismiss"));
        if (target === cwd) go(cwd, openPath);
      }
      await run(items);
    }

    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("dropping"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("dropping"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("dropping");
      const target = cwd;
      droppedPaths(e.dataTransfer).then(items => upload(items, target)).catch(err => toastError("Could not read dropped folder", err));
    });

    async function restoreLocation() {
      if (initialFile) return go(dirname(initialFile), initialFile, win.props?.line);
      const location = cwd;
      if (location !== ".") {
        const info = await api.tryMcp("fs", "stat", { path: location });
        if (navigation) return;
        if (info?.type === "file") return go(dirname(location), location);
      }
      return go(location);
    }
    restoreLocation();
    if (dual) go2(cwd2);
    return () => { navigation++; stopBrowser?.(); project.clear(); window.removeEventListener("sbx-file-saved", reloadPreview); };
  },
};

// ── Terminal (a real PTY, in terminal.js) ───────────────────────────────────

const terminal = { mount: mountTerminal };

// ── Console — one Command Central line at a time ────────────────────────────

const consoleApp = {
  mount(host, win) {
    const out = h("div.term");
    const input = h("textarea", { spellcheck: "false", rows: 1, placeholder: "ls · run \"npm start\" web · :call fs.list {} · ? plain English" });
    const history = JSON.parse(sessionStorage.getItem(`sbx.console.${slug}`) ?? "[]");
    let hi = history.length;
    let busy = false;

    const scroll = () => { host.querySelector(".app-body").scrollTop = 1e6; };
    const entry = (cmd) => {
      const block = h("div.console-entry", null,
        h("div.in", null, h("span.prompt", "▸"), h("b", cmd), h("span.t", new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }))),
        h("div.body"));
      out.append(block);
      scroll();
      return block.querySelector(".body");
    };

    async function run(cmd) {
      const body = entry(cmd);
      history.push(cmd);
      hi = history.length;
      try { sessionStorage.setItem(`sbx.console.${slug}`, JSON.stringify(history.slice(-100))); } catch { /* fine */ }
      busy = true;
      body.append(h("span.spinner"));
      try {
        const r = await api.post(`/${slug}/exec`, { line: cmd });
        body.replaceChildren(...(r.lines ?? []).map((l) => h("div.out", l)));
        if (r.proposed) body.append(h("div.out", `proposed: ${r.proposed}`));
        if (!(r.lines ?? []).length && !r.proposed) body.append(h("div.out.dim", "(no output)"));
      } catch (e) { body.replaceChildren(h("div.err", e.message)); }
      busy = false;
      scroll();
    }

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const cmd = input.value.trim();
        input.value = ""; input.style.height = "";
        if (cmd && !busy) run(cmd);
      } else if (e.key === "ArrowUp" && !input.value.includes("\n")) {
        e.preventDefault();
        if (hi > 0) { hi -= 1; input.value = history[hi] ?? ""; }
      } else if (e.key === "ArrowDown" && !input.value.includes("\n")) {
        e.preventDefault();
        hi = Math.min(history.length, hi + 1);
        input.value = history[hi] ?? "";
      } else if (e.key === "l" && e.ctrlKey) { e.preventDefault(); out.replaceChildren(); }
    });
    input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = `${Math.min(96, input.scrollHeight)}px`; });

    fill(host, h("div.app", null,
      h("div.app-body", out),
      h("div.term-input.multi", null, h("span", "▸"), input),
    ));
    host.addEventListener("pointerdown", () => setTimeout(() => input.focus(), 0));
    const hello = entry("help");
    hello.append(h("div.out", "Command Central, one line at a time. Shell verbs (ls, cat, run, jobs, logs, port), `:call server.tool {}` for any MCP tool, `? plain English` to have it translated first. ⇧↵ for a second line, ^L to clear."));
    if (win.props?.run) run(String(win.props.run));
    return () => {};
  },
};

// ── Notes ───────────────────────────────────────────────────────────────────

/** A small, closed Markdown renderer: headings, emphasis, code, lists, links.
 *  Everything is escaped first, so a note cannot script the window it is in. */
function renderMarkdown(src) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<i>$2</i>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const out = [];
  let list = null, code = null;
  for (const raw of String(src ?? "").split("\n")) {
    if (code !== null) { if (/^```/.test(raw)) { out.push(`<pre>${esc(code.join("\n"))}</pre>`); code = null; } else code.push(raw); continue; }
    if (/^```/.test(raw)) { code = []; continue; }
    const li = /^\s*[-*+]\s+(.*)$/.exec(raw);
    if (li) { if (!list) { list = []; } list.push(`<li>${inline(li[1])}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join("")}</ul>`); list = null; }
    const hd = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (hd) { out.push(`<h${hd[1].length}>${inline(hd[2])}</h${hd[1].length}>`); continue; }
    if (/^\s*$/.test(raw)) continue;
    if (/^>\s?/.test(raw)) { out.push(`<blockquote>${inline(raw.replace(/^>\s?/, ""))}</blockquote>`); continue; }
    out.push(`<p>${inline(raw)}</p>`);
  }
  if (list) out.push(`<ul>${list.join("")}</ul>`);
  if (code !== null) out.push(`<pre>${esc(code.join("\n"))}</pre>`);
  return out.join("");
}

const notes = {
  mount(host, win, ctx) {
    // A folder of notes (notes/ by default), a sidebar listing them, and a
    // preview toggle. Still nothing but fs.* — the folder is ordinary files.
    let path = win.props?.path ?? "notes/scratch.md";
    let folder = win.props?.folder ?? (dirname(path) === "." ? "notes" : dirname(path));
    let preview = !!win.props?.preview;
    const ta = h("textarea.note-editor", { spellcheck: "false", placeholder: "Write something… Markdown is welcome." });
    const view = h("div.note-preview", { hidden: true });
    const side = h("div.note-list");
    const nameEl = h("input", { value: basename(path), style: { flex: "1", fontFamily: "var(--mono)" }, title: "Rename this note" });
    const state = h("span.dim", { style: { fontSize: "10.5px" } }, "");
    const previewBtn = h("button.app-btn", { title: "Preview (⌘⇧V)", onclick: () => togglePreview() }, icon("eye", 12));
    let timer = null;

    async function listNotes() {
      try {
        const r = await api.mcp("fs", "list", { path: folder });
        const files = r.entries.filter((e) => e.type === "file" && /\.(md|markdown|txt)$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
        fill(side,
          h("div.hd", null, h("span", `/${folder}`), h("button", { title: "New note", onclick: newNote }, icon("plus", 11))),
          ...(files.length ? files.map((f) => h("button.row-line", { class: join(folder, f.name) === path ? "on" : "", onclick: () => switchTo(join(folder, f.name)) }, h("span", f.name))) : [h("div.dim", { style: { padding: "8px 10px", fontSize: "11px" } }, "No notes yet.")]));
      } catch { fill(side, h("div.hd", null, h("span", `/${folder}`), h("button", { title: "New note", onclick: newNote }, icon("plus", 11))), h("div.dim", { style: { padding: "8px 10px", fontSize: "11px" } }, "Folder does not exist yet — the first save creates it.")); }
    }
    async function load() {
      try { const r = await api.mcp("fs", "read", { path }); ta.value = r.content; state.textContent = "loaded"; }
      catch { ta.value = ""; state.textContent = "new file"; }
      nameEl.value = basename(path);
      ctx.setTitle?.(basename(path));
      if (preview) view.innerHTML = renderMarkdown(ta.value);
    }
    async function save() {
      try {
        await api.mcp("fs", "write", { path, content: ta.value });
        state.textContent = `saved ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
        listNotes();
      } catch (e) { toastError("Could not save the note", e); }
    }
    function switchTo(p) {
      clearTimeout(timer);
      path = p;
      call("windowSet", { id: win.id, props: { path, folder } }).catch(() => {});
      load(); listNotes();
    }
    async function newNote() {
      const got = await dialog({ title: "New note", fields: [{ name: "name", label: "Name", placeholder: "ideas.md" }], confirmLabel: "Create" });
      if (!got?.name) return;
      const name = /\.\w+$/.test(got.name) ? got.name : `${got.name}.md`;
      try { await api.mcp("fs", "write", { path: join(folder, name), content: `# ${name.replace(/\.\w+$/, "")}\n\n` }); switchTo(join(folder, name)); }
      catch (e) { toastError("Could not create the note", e); }
    }
    function togglePreview(next = !preview) {
      preview = next;
      view.hidden = !preview; ta.hidden = preview;
      if (preview) view.innerHTML = renderMarkdown(ta.value);
      previewBtn.classList.toggle("primary", preview);
      call("windowSet", { id: win.id, props: { preview } }).catch(() => {});
    }

    ta.addEventListener("input", () => { state.textContent = "…"; clearTimeout(timer); timer = setTimeout(save, 900); });
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); clearTimeout(timer); save(); }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "v") { e.preventDefault(); togglePreview(); }
    });
    nameEl.addEventListener("change", async () => {
      const next = join(folder, nameEl.value.trim() || basename(path));
      if (next === path) return;
      try { await api.mcp("fs", "move", { from: path, to: next }); switchTo(next); }
      catch { switchTo(next); }
    });

    fill(host, h("div.app", null,
      h("div.app-bar", null, nameEl, state, previewBtn, h("button.app-btn", { onclick: save }, "Save")),
      h("div.app-body", { style: { display: "flex" } }, side, h("div.note-main", null, ta, view)),
    ));
    load(); listNotes();
    if (preview) togglePreview(true);
    return () => clearTimeout(timer);
  },
};

// ── Observability ───────────────────────────────────────────────────────────

const metrics = {
  mount(host, win, ctx) {
    const grid = h("div.stat-grid");
    const sparkCpu = h("div.spark", { title: "CPU usage, last 24 samples" });
    const sparkMem = h("div.spark.mem", { title: "memory, last 24 samples" });
    const foot = h("div.metrics-foot");
    const note = h("div.ops-error", { hidden: true });
    // What the machine is actually being asked to do: which tools, how often,
    // how many refusals, and the slowest calls of the window (goal.md T1.9).
    const busiest = h("div.obs-table");
    const slowest = h("div.obs-table");
    const recent = h("div.w-feed", { style: { padding: "0 12px 12px", marginTop: "0" } });
    const openAudit = (filter) => ctx?.launch?.("audit", filter ?? {});
    fill(host, h("div.app", null, h("div.app-body", null, note, grid,
      h("div.spark-label", "CPU"), sparkCpu, h("div.spark-label", "Memory"), sparkMem, foot,
      h("div.spark-label", { style: { display: "flex", justifyContent: "space-between" } }, h("span", "Busiest tools, last hour"),
        h("button.app-btn", { onclick: () => openAudit() }, "Audit")),
      busiest,
      h("div.spark-label", "Slowest calls"), slowest,
      h("div.spark-label", { style: { display: "flex", justifyContent: "space-between" } }, h("span", "Recent calls"),
        h("button.app-btn", { onclick: () => openAudit() }, "Every call →")),
      recent)));

    const stat = (k, v, sub) => h("div.stat", null, h("div.k", k), h("div.v", v), sub ? h("div.s", sub) : null);
    const bars = (el, values, max) => fill(el, ...values.map((v) => h("i", { style: { height: `${Math.max(4, (v / max) * 100)}%` }, title: String(v) })));
    let alive = true;

    const stopMetrics = watchMetrics((m) => {
      if (!m) { fill(grid, h("div.dim", "Metrics unavailable")); return; }
      // A reading nothing could take is said, not shown as a zero.
      note.hidden = !m.unavailable;
      if (m.unavailable) fill(note, icon("bell", 13), h("span", m.unavailable));
      const mem = m.memory;
      fill(grid,
        stat("CPU", cpuText(m.cpu), m.cpu?.cores ? `${m.cpu.cores} vCPU` : null),
        stat("Memory", mem?.used != null ? memoryText(mem.used) : "—", mem?.total ? `of ${fmtBytes(mem.total)}` : null),
        stat("Processes", m.processes ?? "—", m.jobs != null ? `${m.jobs} supervised` : null),
        stat("Tools", m.tools ?? "—", m.servers?.length ? `${m.servers.length} servers` : null));
      foot.textContent = `${m.servers?.length ?? 0} servers · ports ${m.ports?.join(", ") || "none"} · ${m.disk?.files ?? "—"} files${m.disk?.bytes ? ` · ${fmtBytes(m.disk.bytes)}` : ""}`;
    });

    async function tick() {
      if (!alive || document.hidden) return;
      try {
        const [hist, audit, act] = await Promise.all([
          api.tryMcp("metrics", "history", { limit: 24 }),
          api.tryMcp("metrics", "recent", { limit: 60 }),
          api.tryMcp("metrics", "activity", { windowMs: 3_600_000 }),
        ]);
        const samples = hist?.samples ?? [];
        bars(sparkCpu, samples.map((s) => s.cpuPercent).filter(Number.isFinite), 100);
        const memory = samples.map((s) => s.memUsed).filter(Number.isFinite);
        bars(sparkMem, memory, samples.at(-1)?.memTotal ?? Math.max(1, ...memory));
        // Busiest and slowest, from the same audit rollup the explorer reads.
        const byTool = act?.byTool ?? [];
        fill(busiest, ...(byTool.length
          ? byTool.slice(0, 6).map((t) => {
            const name = t.tool?.includes(".") ? t.tool : `${t.server ?? ""}.${t.tool ?? ""}`;
            const denied = t.denied ?? 0;
            const errors = t.errors ?? 0;
            const avg = Number.isFinite(t.avgMs) ? Math.round(t.avgMs) : null;
            return h("button.obs-row", { onclick: () => openAudit({ server: t.server, tool: t.tool }) },
              h("span.mono", name),
              h("span.n", String(t.n ?? 0)),
              avg != null ? h("span.dim", `${avg} ms avg`) : null,
              denied ? h("span.ops-pill.warn", `${denied} denied`) : null,
              errors ? h("span.ops-pill.err", `${errors} failed`) : null);
          })
          : [h("span.dim", { style: { fontSize: "10px", padding: "0 12px" } }, "nothing in the last hour")]));

        const events = audit?.events ?? audit?.recent ?? [];
        // The slowest individual calls of the window — a different list from the
        // busiest tools, and usually the more interesting one.
        const slow = act?.slowest ?? [];
        fill(slowest, ...(slow.length
          ? slow.slice(0, 5).map((e) => h("button.obs-row", { onclick: () => openAudit({ server: e.server, tool: e.tool }) },
              h("span.mono", `${e.server}.${e.tool}`),
              h("span.n", `${Math.round(e.ms)} ms`),
              e.kind && e.kind !== "ok" ? h("span.ops-pill.err", e.kind) : null))
          : [h("span.dim", { style: { fontSize: "10px", padding: "0 12px" } }, "nothing timed in this window yet")]));

        fill(recent, ...(events.length ? events.slice(0, 6).map((e) => h("div.line", null,
          h("span", { class: e.result_kind ?? e.resultKind ?? "" }, e.result_kind ?? e.resultKind ?? "?"),
          h("span.what", `${e.server}.${e.tool}`),
          h("span.dim", { style: { marginLeft: "auto" } }, e.ts ? new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "")))
          : [h("span.dim", { style: { fontSize: "10px" } }, "nothing yet")]));
      } catch (e) {
        fill(recent, h("div.dim", { style: { padding: "10px", fontSize: "11px" } }, e.message));
      }
    }
    tick();
    const id = setInterval(tick, 5000);
    void win; void ctx;
    return () => { alive = false; stopMetrics(); clearInterval(id); };
  },
};

// ── Media ───────────────────────────────────────────────────────────────────

const AUDIO = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac"]);
const VIDEO = new Set([".mp4", ".webm", ".mov", ".m4v"]);

const media = {
  mount(host, win) {
    // A grid of what is in a folder, a lightbox to look at one thing, and a
    // poll that notices when the folder changes. Audio and video play through
    // the same raw file endpoint as images: nothing here is transcoded or
    // uploaded anywhere, and a format the browser cannot play says so.
    let dir = win.props?.path ?? ".";
    if (extname(dir)) dir = dirname(dir);
    const grid = h("div.tile-grid");
    const pathEl = h("input", { value: dir, style: { flex: "1", fontFamily: "var(--mono)" } });
    const count = h("span.dim", { style: { fontSize: "10.5px" } }, "");
    const lightbox = h("div.lightbox", { hidden: true });
    let items = [];
    let shown = -1;
    let stamp = "";

    const kindOf = (name) => (IMAGE.has(extname(name)) ? "image" : AUDIO.has(extname(name)) ? "audio" : VIDEO.has(extname(name)) ? "video" : null);

    async function load({ quiet = false } = {}) {
      try {
        const r = await api.mcp("fs", "list", { path: dir });
        const next = r.entries.filter((e) => e.type === "file" && kindOf(e.name)).map((e) => ({ path: join(dir, e.name), name: e.name, kind: kindOf(e.name), size: e.size }));
        const sig = next.map((i) => `${i.path}:${i.size}`).join("|");
        if (quiet && sig === stamp) return;
        stamp = sig;
        items = next;
        count.textContent = items.length ? `${items.length} items` : "";
        if (!items.length) {
          fill(grid, h("div.dim", { style: { gridColumn: "1 / -1", padding: "12px", fontSize: "11px" } },
            `Nothing to show in /${dir === "." ? "" : dir}. Images, audio and video appear here; point this window anywhere in the machine.`));
          return;
        }
        fill(grid, ...items.map((it, i) => h("button.tile", { title: `${it.name} · ${fmtBytes(it.size)}`, onclick: () => show(i) },
          it.kind === "image" ? h("img", { src: fileUrl(it.path), alt: it.name, loading: "lazy" })
            : h("div.glyph", null, icon(it.kind === "audio" ? "play" : "media", 22), h("span", it.name)))));
      } catch (e) {
        fill(grid, h("div.dim", { style: { gridColumn: "1 / -1", padding: "12px", fontSize: "11px" } }, e.message));
      }
    }

    function show(i) {
      shown = i;
      const it = items[i];
      if (!it) { lightbox.hidden = true; return; }
      const body = it.kind === "image" ? h("img", { src: fileUrl(it.path), alt: it.name })
        : it.kind === "audio" ? h("audio", { src: fileUrl(it.path), controls: true, autoplay: true })
          : h("video", { src: fileUrl(it.path), controls: true, autoplay: true, playsinline: true });
      body.addEventListener("error", () => fill(body.parentElement, h("div.dim", `${it.name}: this browser cannot play ${extname(it.name)}. Download it instead.`)));
      fill(lightbox,
        h("div.lb-bar", null,
          h("span.name", it.name), h("span.dim", fmtBytes(it.size)), h("span.spacer"),
          h("button.app-btn", { onclick: () => show(i - 1), disabled: i === 0 }, "‹"),
          h("span.dim", `${i + 1} / ${items.length}`),
          h("button.app-btn", { onclick: () => show(i + 1), disabled: i >= items.length - 1 }, "›"),
          h("button.app-btn", { onclick: () => window.open(fileUrl(it.path, true), "_blank") }, icon("save", 12)),
          h("button.app-btn", { onclick: () => { lightbox.hidden = true; shown = -1; } }, icon("x", 12))),
        h("div.lb-body", body));
      lightbox.hidden = false;
    }
    lightbox.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { lightbox.hidden = true; shown = -1; }
      if (e.key === "ArrowLeft" && shown > 0) show(shown - 1);
      if (e.key === "ArrowRight" && shown < items.length - 1) show(shown + 1);
    });
    lightbox.tabIndex = 0;

    pathEl.addEventListener("change", () => {
      dir = pathEl.value.trim() || ".";
      call("windowSet", { id: win.id, props: { path: dir } }).catch(() => {});
      load();
    });

    fill(host, h("div.app", null,
      h("div.app-bar", null, pathEl, count, h("button.app-btn", { onclick: () => load(), title: "Refresh" }, icon("refresh", 12))),
      h("div.app-body", { style: { position: "relative" } }, grid, lightbox)));
    load();
    // Directory watch: a poll, because fs has no inotify across Cell backends.
    // Cheap (one fs.list), quiet (only repaints on change), and stops with the window.
    const watch = setInterval(() => { if (!document.hidden) load({ quiet: true }); }, 5000);
    return () => clearInterval(watch);
  },
};

// ── Browser (Braiwser) ──────────────────────────────────────────────────────

// The Browser is Braiwser: a real Chromium running next to the Gateway, driven
// through Braiwser's own driver. This window is a view onto it — it shows frames
// of the page and sends back what you do — so it works on a brand-new machine with
// nothing configured: type an address, or a search, and go. `localhost:<port>` is
// this machine's port (the same rule as the Ports panel), which is all there is to
// "previewing a dev server". The page never runs in this tab, so it cannot see
// your SandboxOS session.

const BRAIWSER_HOME = "about:blank";
const SETUP_STEPS = { starting: "Starting", clone: "Fetching Braiwser", dependencies: "Installing Braiwser", chromium: "Downloading Chromium", ready: "Ready" };

/** A keydown as Braiwser human input: printable text, or a named key/chord. */
function keyInput(e) {
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
  const named = { " ": "Space", Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace", Delete: "Delete",
    ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
    Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown" }[e.key];
  if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) return { kind: "text", text: e.key };
  if (named) return { kind: "key", key: [...mods.filter((m) => !(m === "Shift" && named === "Space")), named].join("+") };
  if (/^[A-Za-z0-9]$/.test(e.key) && (e.ctrlKey || e.metaKey || e.altKey)) return { kind: "key", key: [...mods, e.key.toLowerCase()].join("+") };
  return null;
}

const browser = {
  mount(host, win, ctx) {
    // An older window (or the first-run flow) may remember a port rather than an
    // address; both mean the same page now.
    let address = win.props?.url ?? (win.props?.port ? `http://localhost:${win.props.port}${win.props.path ?? "/"}` : BRAIWSER_HOME);
    let recent = Array.isArray(win.props?.recent) ? win.props.recent.slice(-12) : [];
    const persist = () => !ctx?.embedded && call("windowSet", { id: win.id, props: { url: address, recent } }).catch(() => {});
    const base = `/${slug}/braiwser`;
    const wid = encodeURIComponent(win.id);

    // ── chrome ──
    const back = h("button.app-btn", { title: "Back", onclick: () => send({ kind: "back" }) }, "◀");
    const fwd = h("button.app-btn", { title: "Forward", onclick: () => send({ kind: "forward" }) }, "▶");
    const reload = h("button.app-btn", { title: "Reload", onclick: () => send({ kind: "reload" }) }, icon("refresh", 12));
    const homeBtn = h("button.app-btn", { title: "Start page", onclick: () => go(BRAIWSER_HOME) }, "⌂");
    const addr = h("input.braiwser-address", { value: address === BRAIWSER_HOME ? "" : address, placeholder: "Search, or type an address — localhost:3000 is this machine", spellcheck: "false", autocomplete: "off" });
    addr.addEventListener("keydown", (e) => { if (e.key === "Enter") { go(addr.value); addr.blur(); } });
    addr.addEventListener("focus", () => addr.select());
    const newTab = h("button.app-btn", { title: "New tab", onclick: () => tabOp("new") }, "+");
    const bar = h("div.app-bar.braiwser-bar", null, back, fwd, reload, homeBtn, addr, newTab);
    const tabsEl = h("div.braiwser-tabs");
    const img = h("img.braiwser-frame", { alt: "", draggable: "false" });
    const view = h("div.braiwser-view", { tabindex: "0", title: "" }, img);
    const overlay = h("div.braiwser-overlay");
    const notice = h("div.braiwser-notice", { hidden: true });
    const body = h("div.app-body.braiwser-body", { style: { padding: 0 } }, view, overlay, notice);
    fill(host, h("div.app.braiwser", null, bar, tabsEl, body));

    let stopped = false, opened = false, etag = null, lastUrl = null, objectUrl = null;
    let opening = null, pendingNavigation = null, lastTitle = win.title;
    const frameRequests = new AbortController();
    let capturing = false;
    let size = { w: 0, h: 0 }, busyUntil = 0, timer = null, statusTimer = null;
    const kick = (ms = 2500) => { busyUntil = Date.now() + ms; schedule(0); };

    async function req(path, opts = {}) {
      const res = await fetch(`${base}/${wid}/${path}`, { method: opts.body ? "POST" : (opts.method ?? "GET"),
        headers: opts.body ? { "Content-Type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
      const data = await res.json().catch(() => ({}));
      if (res.status === 404 && data.code === "NO_SESSION") { opened = false; await start(); throw new Error("reopened"); }
      if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { code: data.code });
      return data;
    }
    const send = (input) => {
      if (!opened || stopped) return;
      if (stream?.readyState === WebSocket.OPEN && !["reload", "back", "forward"].includes(input.kind)) {
        stream.send(JSON.stringify(input));
        return;
      }
      kick();
      req("input", { body: input }).catch(() => {});
    };
    ctx?.bindReload?.(() => send({ kind: "reload" }));
    async function tabOp(op, id) { if (!opened) return; kick(); await req("tab", { body: { op, id } }).catch((e) => toastError("Tab", e)); }

    function remember(u) {
      if (!u || u === BRAIWSER_HOME || u.startsWith("about:")) return;
      recent = [...recent.filter((r) => r !== u), u].slice(-12);
    }
    async function go(input) {
      const text = String(input ?? "").trim();
      if (!text || text === BRAIWSER_HOME) { address = BRAIWSER_HOME; addr.value = ""; persist(); showStart(); }
      if (!opened) {
        pendingNavigation = text || BRAIWSER_HOME;
        address = pendingNavigation;
        persist();
        return start();
      }
      kick(6000);
      try {
        const r = await req("navigate", { body: { url: text || BRAIWSER_HOME } });
        address = r.url; remember(r.url); persist();
        if (r.outcome && !["ready", "cancelled"].includes(r.outcome) && r.url !== BRAIWSER_HOME) flash(`That page did not finish loading (${r.outcome}).`);
      } catch (e) { if (e.message !== "reopened") toastError("Could not open that address", e); }
    }

    function flash(text) {
      fill(notice, text); notice.hidden = false;
      clearTimeout(flash.t); flash.t = setTimeout(() => { notice.hidden = true; }, 6000);
    }

    // ── start page: what you can open without knowing anything ──
    // A dev server started after the window opened appears without a click: the
    // start page rescans quietly while it is showing, and repaints only on change.
    let startKey = null, rescan = null;
    async function showStart({ quiet = false } = {}) {
      clearTimeout(rescan);
      if (!quiet) { overlay.hidden = false; startKey = null; }
      const [exposed, scan] = await Promise.all([api.tryMcp("ports", "list", {}), api.tryMcp("ports", "scan", {})]);
      if (address !== BRAIWSER_HOME || stopped || overlay.hidden) return;
      rescan = setTimeout(() => showStart({ quiet: true }), 6000);
      const ports = exposed?.ports ?? [];
      const listening = (scan?.listening ?? []).filter((l) => !ports.some((p) => Number(p.port) === Number(l.port)));
      const key = JSON.stringify([ports.map((p) => [p.port, p.name]), listening.map((l) => l.port), recent]);
      if (quiet && key === startKey) return;
      startKey = key;
      const search = h("input.braiwser-search", { placeholder: "Search the web or type an address", spellcheck: "false", autocomplete: "off" });
      search.addEventListener("keydown", (e) => { if (e.key === "Enter") go(search.value); });
      const prev = overlay.querySelector(".braiwser-search");
      const hadFocus = prev && document.activeElement === prev;
      if (prev) search.value = prev.value;
      const portBtn = (p, label, needsExpose) => h("button.app-btn" + (needsExpose ? ".primary" : ""), {
        onclick: async () => {
          if (needsExpose) {
            try { await api.mcp("ports", "expose", { port: Number(p), name: `port-${p}` }); }
            catch (e) { return toastError(`Could not open port ${p}`, e); }
          }
          go(`http://localhost:${p}/`);
        },
      }, label);
      fill(overlay, h("div.braiwser-start", null,
        h("div.braiwser-brand", null, icon("browser", 22), h("b", "Braiwser")),
        search,
        listening.length || ports.length ? h("div.braiwser-section", null,
          h("span.dim", "On this machine"),
          h("div.port-list", null,
            ...listening.map((l) => portBtn(l.port, `:${l.port} — running now`, true)),
            ...ports.map((p) => portBtn(p.port, `:${p.port}${p.name ? ` · ${p.name}` : ""}`, false)))) : h("p.dim.braiwser-hint", null,
          "Start a dev server, a notebook or a preview in the Terminal and it appears here — or type ", h("code", "localhost:<port>"), " above."),
        recent.length ? h("div.braiwser-section", null, h("span.dim", "Recent"),
          h("div.braiwser-recent", null, ...[...recent].reverse().slice(0, 8).map((u) => h("button.app-btn", { title: u, onclick: () => go(u) }, u.replace(/^https?:\/\//, "").slice(0, 60))))) : null,
        h("p.dim.braiwser-hint", null, "Pages run in Braiwser on this machine's host, not in your tab. Private network addresses are not opened; this machine's ports are, at ", h("code", "http://localhost:<port>"), ".")));
      if (hadFocus) search.focus();
      else if (!quiet) setTimeout(() => { if (!stopped && document.activeElement === document.body) search.focus(); }, 0);
    }

    // ── setup: a new host installs the pinned Braiwser once ──
    function showSetup(st) {
      overlay.hidden = false;
      const inst = st.install ?? {};
      const failed = inst.failed && !inst.installing;
      fill(overlay, h("div.braiwser-start", null,
        h("div.braiwser-brand", null, icon("browser", 22), h("b", "Braiwser")),
        failed ? h("p", null, "Braiwser could not be set up on this host: ", h("code", inst.error ?? "unknown error"))
          : !st.autoInstall && !inst.installing ? h("p", null, "Braiwser is not installed on this host yet. An operator can install it with ", h("code", "npm run braiwser:install"), ".")
            : h("p", null, `Setting up Braiwser on this machine — ${SETUP_STEPS[inst.step] ?? "starting"}… This happens once per host and takes a minute or two.`),
        failed || !st.autoInstall ? h("button.app-btn.primary", { onclick: () => api.post(`${base}/install`).then(poll).catch((e) => toastError("Install", e)) }, "Try again") : h("div.braiwser-spinner"),
        h("p.dim.braiwser-hint", null, "Until then, this machine's open ports can still be viewed directly:"),
        h("div.port-list", null, h("button.app-btn", { onclick: openPortsDirect }, "Show ports"))));
    }
    async function openPortsDirect(ev) {
      const r = await api.tryMcp("ports", "list", {});
      const ports = r?.ports ?? [];
      if (!ports.length) return toast("No ports are open yet", { body: "Expose one from the Ports app." });
      menu({ x: ev.clientX, y: ev.clientY }, ports.map((p) => ({ label: `:${p.port}${p.name ? ` · ${p.name}` : ""}`, run: () => window.open(`/${slug}/p/${p.port}/`, "_blank", "noopener") })));
    }

    async function poll() {
      clearTimeout(statusTimer);
      let st;
      try { st = await api.get(`${base}/status`); } catch (e) {
        fill(overlay, h("div.braiwser-start", null, h("p", null, e.status === 403 ? "This machine's grants do not include net.browse, so it cannot open Braiwser." : `Braiwser is unavailable: ${e.message}`)));
        overlay.hidden = false; return;
      }
      if (stopped) return;
      if (!st.ready) { showSetup(st); statusTimer = setTimeout(poll, st.install?.installing ? 2000 : 8000); return; }
      start();
    }

    function start() {
      if (stopped || opened) return;
      opening ??= openSession().finally(() => { opening = null; });
      return opening;
    }

    async function openSession() {
      const rect = body.getBoundingClientRect();
      size = { w: Math.round(rect.width), h: Math.round(rect.height) };
      try {
        const r = await fetch(`${base}/${wid}/open`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ width: size.w || 1024, height: size.h || 640, url: pendingNavigation ? BRAIWSER_HOME : address }) });
        const data = await r.json().catch(() => ({}));
        if (stopped) {
          if (r.ok && (ctx?.embedded || !os.doc?.windows?.some(w => w.id === win.id))) {
            await fetch(`${base}/${wid}`, { method: "DELETE" });
          }
          return;
        }
        if (r.status === 503 && data.code === "BRAIWSER_UNAVAILABLE") { statusTimer = setTimeout(poll, 250); return; }
        if (!r.ok) { overlay.hidden = false; fill(overlay, h("div.braiwser-start", null, h("p", null, data.error ?? "Braiwser could not start."), h("button.app-btn", { onclick: start }, "Try again"))); return; }
        opened = true;
        // Opening an existing session reattaches to its tab. A destination
        // chosen while Chromium was launching still needs a navigation.
        if (pendingNavigation !== null) {
          const destination = pendingNavigation;
          pendingNavigation = null;
          void go(destination);
        }
        if (address === BRAIWSER_HOME && (!data.url || data.url === BRAIWSER_HOME)) showStart(); else overlay.hidden = true;
        kick(4000);
      } catch (e) { toastError("Braiwser", e); }
    }

    // ── frames ──
    // Keep at most one decode in progress and one waiting. State packets
    // are JSON, image packets are raw JPEGs on the same ordered connection.
    let stream = null, retryAt = 0, backoff = 1500, deadline, heartbeat, visible = true;
    function disconnect() {
      const current = stream;
      stream = null;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      current?.close();
    }
    function visibility() {
      if (document.hidden || !visible) { disconnect(); clearTimeout(timer); }
      else if (opened) kick();
    }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; visibility(); });
    observer.observe(body);
    document.addEventListener("visibilitychange", visibility);
    function connectStream() {
      const url = new URL(`${base}/${wid}/stream`, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = stream = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      let decoding = false, waiting, lastMessage = Date.now();
      function fallback() {
        if (stream !== socket) return;
        disconnect();
        etag = null;
        retryAt = Date.now() + backoff;
        backoff = Math.min(30000, backoff * 2);
        kick();
      }
      socket.onclose = socket.onerror = fallback;
      deadline = setTimeout(fallback, 4000);
      heartbeat = setInterval(() => {
        if (Date.now() - lastMessage > 20000) return fallback();
        if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      }, 10000);
      function display(data) {
        if (decoding) { waiting = data; return; }
        decoding = true;
        const previous = objectUrl;
        objectUrl = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
        img.onload = () => {
          if (stream !== socket) return;
          clearTimeout(deadline);
          backoff = 1500;
          decoding = false;
          if (socket.readyState === WebSocket.OPEN) socket.send("ack");
          if (waiting) { const next = waiting; waiting = null; display(next); }
        };
        img.onerror = fallback;
        img.src = objectUrl;
        if (previous) URL.revokeObjectURL(previous);
      }
      socket.onmessage = ({ data }) => {
        if (stream !== socket) return;
        lastMessage = Date.now();
        const bytes = new Uint8Array(data);
        if (bytes[0] === 0xff) return display(bytes);
        const state = JSON.parse(new TextDecoder().decode(bytes));
        if (!state.tabs) return;
        img.dataset.w = state.width;
        img.dataset.h = state.height;
        applyState(state);
      };
    }
    function schedule(ms) {
      clearTimeout(timer);
      if (stopped) return;
      timer = setTimeout(tick, ms);
    }
    async function tick() {
      if (stopped || !opened || capturing || stream || !visible) return;
      // Nobody is looking: a hidden tab or a minimised window costs nothing.
      if (document.hidden || !body.isConnected || body.offsetParent === null) return schedule(1000);
      if (Date.now() >= retryAt) {
        try { connectStream(); return; }
        catch { disconnect(); retryAt = Date.now() + 30000; }
      }
      capturing = true;
      try {
        const res = await fetch(`${base}/${wid}/frame`, {
          headers: etag ? { "If-None-Match": etag } : {}, signal: frameRequests.signal,
        });
        if (stopped) return;
        if (res.status === 404) { opened = false; etag = null; return start(); }
        if (res.ok || res.status === 304) {
          const state = JSON.parse(decodeURIComponent(res.headers.get("X-Braiwser-State") || "%7B%7D"));
          if (res.status === 200) {
            etag = res.headers.get("ETag");
            const blob = await res.blob();
            if (stopped) return;
            img.onerror = null;
            const next = URL.createObjectURL(blob);
            img.onload = () => { if (objectUrl && objectUrl !== next) URL.revokeObjectURL(objectUrl); objectUrl = next; };
            img.src = next;
            img.dataset.w = state.width; img.dataset.h = state.height;
          }
          applyState(state);
        }
      } catch { /* the next tick tries again */ }
      finally { capturing = false; }
      schedule(Date.now() < busyUntil ? 30 : 700);
    }

    function applyState(st) {
      if (st.url && st.url !== lastUrl) {
        lastUrl = st.url;
        if (st.url !== BRAIWSER_HOME) { address = st.url; remember(st.url); persist(); overlay.hidden = true; }
        else if (address === BRAIWSER_HOME && overlay.hidden) showStart();
      }
      if (document.activeElement !== addr) addr.value = st.url && st.url !== BRAIWSER_HOME ? st.url : "";
      if (st.blocked) flash(st.blocked.reason);
      const active = (st.tabs ?? []).find((t) => t.id === st.activeTab);
      const title = active?.title ? `${active.title} — Braiwser` : "Braiwser";
      if (title !== lastTitle) { lastTitle = title; ctx?.setTitle?.(title); }
      const tabs = st.tabs ?? [];
      tabsEl.hidden = tabs.length < 2;
      if (tabs.length >= 2) {
        fill(tabsEl, ...tabs.map((t) => h("div.braiwser-tab" + (t.id === st.activeTab ? ".active" : ""), { title: t.url, onclick: () => tabOp("switch", t.id) },
          h("span", (t.title || t.url.replace(/^https?:\/\//, "") || "New tab").slice(0, 40)),
          h("button.braiwser-tab-x", { title: "Close tab", onclick: (e) => { e.stopPropagation(); tabOp("close", t.id); } }, "×"))));
      }
    }

    // ── input: the frame is the page; map back to page pixels ──
    const at = (e) => {
      const r = img.getBoundingClientRect();
      const w = Number(img.dataset.w) || img.naturalWidth, hh = Number(img.dataset.h) || img.naturalHeight;
      if (!r.width || !r.height || !w || !hh) return null;
      const x = Math.floor(((e.clientX - r.left) / r.width) * w), y = Math.floor(((e.clientY - r.top) / r.height) * hh);
      return x >= 0 && y >= 0 && x < w && y < hh ? { x, y } : null;
    };
    img.addEventListener("click", (e) => { view.focus(); const p = at(e); if (p) send({ kind: "click", ...p }); });
    img.addEventListener("dblclick", (e) => { const p = at(e); if (p) send({ kind: "dblclick", ...p }); });
    img.addEventListener("contextmenu", (e) => { e.preventDefault(); const p = at(e); if (p) send({ kind: "contextmenu", ...p }); });
    let lastMove = 0;
    img.addEventListener("mousemove", (e) => {
      if (Date.now() - lastMove < (stream ? 32 : 150)) return;
      lastMove = Date.now(); const p = at(e);
      if (p && opened) send({ kind: "move", ...p });
    });
    let wheel = { x: 0, y: 0 }, wheelTimer = null;
    view.addEventListener("wheel", (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? view.clientHeight : 1;
      wheel.x += e.deltaX * unit; wheel.y += e.deltaY * unit;
      if (wheelTimer) return;
      const flush = () => {
        const clamp = n => Math.max(-4096, Math.min(4096, Math.round(n)));
        const deltaX = clamp(wheel.x), deltaY = clamp(wheel.y);
        wheel.x -= Math.round(wheel.x); wheel.y -= Math.round(wheel.y);
        wheelTimer = null;
        if (deltaX || deltaY) send({ kind: "scroll", deltaX, deltaY });
      };
      // The stream combines motion at dispatch time, so the first scroll
      // can leave immediately. Only batch the HTTP fallback here.
      if (stream?.readyState === WebSocket.OPEN) flush();
      else wheelTimer = setTimeout(flush, 40);
    }, { passive: false });
    view.addEventListener("keydown", (e) => {
      // Paste arrives as its own event with the text; let the browser raise it.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
      const input = keyInput(e);
      if (!input) return;
      e.preventDefault(); e.stopPropagation();
      send(input);
    });
    view.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain");
      if (text) { e.preventDefault(); send({ kind: "text", text: text.slice(0, 4096) }); }
    });

    // The page is laid out at the window's size, not scaled into it.
    const ro = new ResizeObserver(() => {
      clearTimeout(ro.t);
      ro.t = setTimeout(() => {
        const r = body.getBoundingClientRect();
        const next = { w: Math.round(r.width), h: Math.round(r.height) };
        if (!opened || next.w < 50 || next.h < 50 || (Math.abs(next.w - size.w) < 4 && Math.abs(next.h - size.h) < 4)) return;
        size = next; kick();
        req("resize", { body: { width: next.w, height: next.h } }).catch(() => {});
      }, 250);
    });
    ro.observe(body);

    overlay.hidden = true;
    poll();
    if (address === BRAIWSER_HOME) showStart();

    return () => {
      stopped = true; frameRequests.abort();
      disconnect(); observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      clearTimeout(wheelTimer); clearTimeout(ro.t); clearTimeout(flash.t);
      clearTimeout(timer); clearTimeout(statusTimer); clearTimeout(rescan); ro.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      // Closing the window closes its browser. The desktop going away (a reload,
      // another shell) does not: the window comes back and finds its page.
      if (!os.doc?.windows?.some((w) => w.id === win.id)) fetch(`${base}/${wid}`, { method: "DELETE" }).catch(() => {});
    };
  },
};

// ── Settings ────────────────────────────────────────────────────────────────

const settings = {
  mount(host, win, ctx) {
    // Every control here is a desktop.* call — the same ones an agent makes.
    // The Desktop section reshapes the machine without opening the Studio.
    const body = h("div.app-body", { style: { padding: "8px" } });
    fill(host, h("div.app", body));
    let section = win.props?.section ?? "desktop";

    // The Gateway says which commit it runs; the page knows nothing until it asks.
    const buildEl = h("span.v", "…");
    api.get("/health").then((hh) => {
      const b = hh?.build;
      buildEl.textContent = b ? `${b.commit ?? "unknown commit"} · up since ${new Date(b.startedAt).toLocaleString()}` : "unavailable";
    }).catch(() => { buildEl.textContent = "unavailable"; });

    // What the panel reads but the document does not hold: the tenant's quota
    // and usage, and the snapshot schedules. Deliberately *outside* `render` —
    // they were declared inside it, which reset the ten-second cache on every
    // repaint and put `loadSnapshotJobs` out of reach of the mount that wanted to
    // call it, so the Settings window failed to build at all.
    let limits = null;
    let limitsAt = 0;
    async function loadLimits() {
      if (Date.now() - limitsAt < 10_000) return;
      limitsAt = Date.now();
      try { limits = await api.mcp("kernel", "limits", {}); }
      catch (e) { limits = { using: { unavailable: e.message }, quota: {}, model: { total: 0, byModel: [], windowDays: 30, note: e.message } }; }
      if (section === "machine") render();
    }

    // AI: provider and model, from ai-auth's catalogue — what the Assistant, agents
    // and natural-language commands run against. Read outside `render` for the same
    // reason as the allowance; the fields a person types into live here too, so a
    // repaint from another window's change does not eat a half-typed model id.
    let ai = null;
    let aiAt = 0;
    const aiTyped = h("input", { placeholder: "or type any model id", spellcheck: "false", autocomplete: "off", style: { width: "190px", fontFamily: "var(--mono)" } });
    async function loadAi(force = false) {
      if (!force && Date.now() - aiAt < 10_000) return;
      aiAt = Date.now();
      const [p, claude, google] = await Promise.all([
        api.get("/api/profile").catch((e) => ({ error: e.message })),
        api.get("/api/claude-code").catch(() => null),
        api.get("/api/antigravity").catch(() => null),
      ]);
      ai = { p, claude, google };
      if (section === "ai") render();
    }
    async function saveAi(body, title = "Saved") {
      try {
        const r = await api.post("/api/profile", { ...body, completeOnboarding: true });
        ai = { ...ai, p: r };
        toast(title, { body: `Using ${r.profile.effectiveModel}`, kind: "ok" });
        render();
        return true;
      } catch (e) { toastError("Could not save", e); return false; }
    }
    async function setKey(p) {
      const got = await dialog({
        title: `${p.label} API key`,
        message: "Stored encrypted for your account and never shown again. Saving it also switches to this provider.",
        fields: [{ name: "key", label: "API key", type: "password", placeholder: "paste the key" }],
        confirmLabel: "Save key",
      });
      if (got?.key?.trim()) { await saveAi({ llmProvider: p.id, apiKey: got.key.trim() }, `${p.label} key saved`); loadAi(true); }
    }
    // A subscription is the same paste-the-code login the CLI performs: open the
    // approval page, approve, paste the code back. Nobody handles a token.
    async function connectSubscription(kind) {
      const google = kind === "google";
      const route = google ? "/api/antigravity" : "/api/claude-code";
      let started;
      try { started = await api.post(`${route}/login`, {}); } catch (e) { return toastError("Could not start the login", e); }
      const got = await dialog({
        title: google ? "Connect a Google account (Gemini)" : "Connect a Claude subscription",
        message: "Open the link, approve, and paste the code it shows you back here.",
        fields: [
          { name: "code", label: "Authorization code", placeholder: google ? "4/0A…" : "code#state", hint: "The whole URL works too." },
          ...(google ? [{ name: "projectId", label: "Google Cloud project (optional)", placeholder: "my-project-id", hint: "Only if your license needs one." }] : []),
        ],
        confirmLabel: "Connect",
        render: () => h("p", null, h("a", { href: started.url, target: "_blank", rel: "noreferrer noopener" }, "Open the approval page")),
      });
      if (!got?.code?.trim()) return;
      try {
        await api.post(`${route}/login/complete`, { code: got.code.trim(), ...(got.projectId?.trim() ? { projectId: got.projectId.trim() } : {}) });
        toast(google ? "Google account connected" : "Claude subscription connected", { kind: "ok" });
        await saveAi({ llmProvider: google ? "gemini-cli" : "claude-code" }, "Switched to the subscription");
        loadAi(true);
      } catch (e) { toastError("Could not complete the login", e); }
    }
    async function disconnectSubscription(kind) {
      const google = kind === "google";
      if (!await confirmDialog(google ? "Disconnect the Google account?" : "Disconnect the Claude subscription?", "You can connect again at any time.")) return;
      try { await api.del(google ? "/api/antigravity" : "/api/claude-code"); toast("Disconnected", { kind: "ok" }); loadAi(true); }
      catch (e) { toastError("Could not disconnect", e); }
    }

    // Scheduled snapshots are cron jobs, so they are read from the scheduler
    // rather than from the document: the desktop holds the checkpoints, the
    // scheduler holds the intention to make more of them.
    let snapshotJobs = [];
    async function loadSnapshotJobs() {
      try {
        const r = await api.tryMcp("cron", "list", {});
        snapshotJobs = (r?.jobs ?? []).filter((j) => j.server === "desktop" && j.tool === "checkpoint");
      } catch { snapshotJobs = []; }
      render();
    }

    function render() {
      const d = os.doc;
      if (!d) return;
      const sel = (options, value, onchange) => {
        const el = h("select", null, ...options.map((o) =>
          h("option", { value: o.value, selected: String(o.value) === String(value) }, o.label)));
        el.addEventListener("change", () => onchange(el.value));
        return el;
      };
      const onoff = (value, onchange) => sel([{ value: "on", label: "on" }, { value: "off", label: "off" }], value ? "on" : "off", (v) => onchange(v === "on"));
      const num = (value, min, max, onchange) => {
        const el = h("input", { type: "number", min, max, value, style: { width: "64px" } });
        el.addEventListener("change", () => onchange(Number(el.value)));
        return el;
      };
      const row = (k, v) => h("div.kv", null, h("span.k", k), v);
      const label = (t) => h("div.section-label", { style: { padding: "14px 11px 6px" } }, t);
      const tab = (id, t) => h("button.chip", { class: section === id ? "on" : "", onclick: () => { section = id; call("windowSet", { id: win.id, props: { section } }).catch(() => {}); render(); } }, t);

      const nameEl = h("input", { value: d.name });
      nameEl.addEventListener("change", () => call("rename", { name: nameEl.value }));
      const assoc = Object.entries(d.shell.associations ?? {});
      const apps = (os.snap.apps ?? []).map((a) => ({ value: a.id, label: a.name }));

      const desktopSection = [
        label("Appearance"),
        row("Theme", sel((os.snap.themes ?? []).map((t) => ({ value: t.key, label: t.name })), d.theme.base, (v) => call("themeSet", { theme: v }))),
        row("Motion", sel((os.snap.animations ?? []).map((a) => ({ value: a.key, label: a.name })), d.animation.preset, (v) => call("animationSet", { preset: v }))),
        row("Reduced motion", sel([{ value: "auto", label: "follow my system setting" }, { value: "ignore", label: "always play the preset" }], d.animation.reducedMotion ?? "auto",
          (v) => call("patch", { patch: { animation: { reducedMotion: v } } }))),
        row("Wallpaper fit", sel(["cover", "contain", "tile"].map((f) => ({ value: f, label: f })), d.shell.wallpaperFit, (v) => call("shellSet", { wallpaperFit: v }))),
        label("Windows"),
        row("Layout", sel([{ value: "floating", label: "floating" }, { value: "tiling", label: "tiling" }], d.wm.mode, (v) => call("layoutSet", { mode: v }))),
        row("Tiling preset", sel([{ value: "", label: "keep the tree" }, ...["master-stack", "columns", "rows", "grid"].map((p) => ({ value: p, label: p }))], "", (v) => v && call("layoutSet", { preset: v }))),
        row("Gap", num(d.wm.gap, 0, 64, (v) => call("layoutSet", { gap: v }))),
        row("Snap to grid", onoff(d.wm.snap, (v) => call("layoutSet", { snap: v }))),
        row("Grid size", num(d.wm.gridSize, 1, 64, (v) => call("layoutSet", { gridSize: v }))),
        label("Dock"),
        row("Position", sel(["bottom", "top", "left", "right", "hidden"].map((p) => ({ value: p, label: p })), d.shell.dock.position, (v) => call("dockSet", { position: v, visible: v !== "hidden" }))),
        row("Size", num(d.shell.dock.size, 28, 96, (v) => call("dockSet", { size: v }))),
        row("Auto-hide", onoff(d.shell.dock.autohide, (v) => call("dockSet", { autohide: v }))),
        row("Pinned", h("span.v", d.shell.dock.pinned.join(", ") || "nothing")),
        label("Menu bar"),
        row("Visible", onoff(d.shell.menubar.visible, (v) => call("shellSet", { menubar: { visible: v } }))),
        row("Clock", onoff(d.shell.menubar.showClock, (v) => call("shellSet", { menubar: { showClock: v } }))),
        row("Status readings", onoff(d.shell.menubar.showStatus, (v) => call("shellSet", { menubar: { showStatus: v } }))),
        label("Notifications"),
        row("Enabled", onoff(d.shell.notifications.enabled, (v) => call("shellSet", { notifications: { enabled: v } }))),
        // Do-not-disturb records everything and interrupts with nothing; the
        // allow list is who still gets through (goal.md T3.3).
        row("Do not disturb", onoff(d.shell.notifications.dnd, (v) => call("shellSet", { notifications: { dnd: v } }))),
        ...NOTIFY_SOURCES.map(([key, what]) => row(`  …still let ${what} through`,
          onoff((d.shell.notifications.allow ?? []).includes(key), (v) => {
            const allow = new Set(d.shell.notifications.allow ?? []);
            if (v) allow.add(key); else allow.delete(key);
            return call("shellSet", { notifications: { allow: [...allow] } });
          }))),
        row("Kept", h("span.v", `${d.notifications.length} of ${os.snap.limits?.notifications ?? 60}`)),

        label("Keyboard"),
        ...Object.entries(KEY_ACTIONS).map(([action, what]) => row(what, keyField(action, d.shell.keys?.[action] ?? null))),
        h("div", { style: { padding: "6px 11px 10px" } },
          h("button.app-btn", { onclick: () => call("keySet", {}).catch((e) => toastError("Could not reset the keyboard", e)) }, "Restore the defaults")),
        h("div.dim", { style: { padding: "0 11px 10px", fontSize: "11px", lineHeight: "1.6" } },
          "Click a chord and press the keys you want. The map is in the document, so it travels with a distro — and ⌘? reads it."),

        label("Checkpoints"),
        ...((d.checkpoints ?? []).length
          ? d.checkpoints.slice().reverse().map((c) => row(
              h("span", null, c.name, c.auto ? h("span.dim", { style: { fontSize: "10px" } }, "  scheduled") : null),
              h("span", { style: { display: "flex", gap: "6px" } },
                h("span.v.dim", `r${c.rev}`),
                h("button.app-btn", { onclick: () => restoreCheckpoint(c) }, "Restore"),
                h("button.app-btn", { onclick: () => call("checkpointRemove", { id: c.id }).catch((e) => toastError("Could not forget it", e)) }, "Forget"))))
          : [h("div.dim", { style: { padding: "0 11px", fontSize: "11px" } }, "No named states yet. A checkpoint is a desktop you meant to come back to.")]),
        h("div", { style: { padding: "6px 11px 10px", display: "flex", gap: "6px", flexWrap: "wrap" } },
          h("button.app-btn", { onclick: () => nameCheckpoint() }, "Save this desktop…"),
          h("button.app-btn", { onclick: () => scheduleSnapshots() }, "Snapshot on a schedule…")),
        ...(snapshotJobs.length
          ? [
              ...snapshotJobs.map((j) => row(
                h("span.dim", `every ${Math.round((j.interval_ms ?? 0) / 60000)} minutes`),
                h("span", { style: { display: "flex", gap: "6px" } },
                  h("span.v.dim", j.due_at ? new Date(Number(j.due_at)).toLocaleTimeString() : "—"),
                  h("button.app-btn", { onclick: () => stopSnapshots(j.id) }, "Stop")))),
              h("div.dim", { style: { padding: "0 11px 10px", fontSize: "11px", lineHeight: "1.6" } },
                `The scheduler calls desktop.checkpoint with your capabilities, and every run is audited. Scheduled snapshots keep their own ${os.snap.limits?.autoCheckpoints ?? 6} slots, so they cannot push out a desktop you named.`),
            ]
          : []),
        label("Opens with"),
        ...(assoc.length ? assoc.map(([ext, appId]) => row(h("span.mono", ext),
          sel([...apps, { value: "", label: "— clear —" }], appId, (v) => call("associate", { ext, app: v || null })))) : [h("div.dim", { style: { padding: "0 11px", fontSize: "11px" } }, "No associations. Right-click a file in Files → Open with…")]),
        (() => {
          const ext = h("input", { placeholder: ".csv", style: { width: "70px" } });
          const app = sel(apps, "files", () => {});
          return h("div.kv", null, h("span.k", "Add"), h("span", { style: { display: "flex", gap: "6px" } }, ext, app,
            h("button.app-btn", { onclick: () => ext.value.trim() && call("associate", { ext: ext.value.trim(), app: app.value }).catch((e) => toastError("Could not associate", e)) }, "Set")));
        })(),
      ];

    /**
     * Run the project half of first run again, without touching the desktop.
     *
     * First run can complete with its serve step failed — an image with nothing
     * in it that can serve a folder, or, until this was fixed, a probe that asked
     * `busybox --help` and read its exit code as an answer. That left a machine
     * marked set up with nothing listening and no way to ask again short of
     * resetting the desktop, which is not a thing anybody should have to trade.
     */
    async function setUpProject() {
      const go = await confirmDialog(
        "Set up the welcome project?",
        "It writes a welcome/ folder into your volume, serves it as a supervised job called welcome, and exposes its port. Your windows, theme and apps are left exactly as they are.",
        { confirmLabel: "Set it up", danger: false },
      );
      if (!go) return;
      try {
        const r = await api.mcp("desktop", "setup", { keepDesktop: true });
        const failed = (r.steps ?? []).filter((x) => !x.ok);
        if (failed.length) {
          toastError("Partly done", new Error(failed.map((x) => `${x.what}: ${x.why ?? "did not happen"}`).join(" · ")));
        } else {
          toast(r.port ? `Serving on :${r.port}` : "Set up", {
            body: r.port ? "Open it in the Browser — it is in Ports too." : (r.steps ?? []).map((x) => x.what).join(" · "),
            kind: "ok", timeout: 5000,
          });
        }
      } catch (e) { toastError("Could not set it up", e); }
    }

      /** Capture a chord by listening for the next keypress, honestly. */
      function keyField(action, chord) {
        const btn = h("button.app-btn.chord", { title: "Click, then press the keys" }, chord ? prettyChord(chord) : "unbound");
        btn.addEventListener("click", () => {
          btn.textContent = "press keys…";
          btn.classList.add("listening");
          const onKey = async (e) => {
            if (["Shift", "Control", "Meta", "Alt"].includes(e.key)) return;
            e.preventDefault();
            e.stopPropagation();
            window.removeEventListener("keydown", onKey, true);
            btn.classList.remove("listening");
            if (e.key === "Escape") { render(); return; }
            if (e.key === "Backspace" || e.key === "Delete") {
              try { await call("keySet", { action, chord: null }); } catch (err) { toastError("Could not unbind it", err); render(); }
              return;
            }
            const parts = [];
            if (e.metaKey || e.ctrlKey) parts.push("mod");
            if (e.shiftKey && e.key.length > 1) parts.push("shift");
            if (e.altKey) parts.push("alt");
            parts.push(e.key.length === 1 ? e.key : e.key);
            try { await call("keySet", { action, chord: parts.join("+") }); }
            catch (err) { toastError("That chord did not take", err); render(); }
          };
          window.addEventListener("keydown", onKey, true);
        });
        return btn;
      }

      /**
       * A snapshot on a schedule (goal.md T3.4). Nothing new in the machine: it
       * is a cron job that calls `desktop.checkpoint` with `auto: true`, on your
       * behalf and with your capabilities, which is why it appears in Jobs →
       * Schedule and in the audit log like any other call.
       */
      async function scheduleSnapshots() {
        const got = await dialog({
          title: "Snapshot this desktop on a schedule",
          message: "The scheduler calls desktop.checkpoint for you at that interval. Scheduled snapshots keep their own slots, so they cannot push out a state you named yourself.",
          fields: [
            { name: "minutes", label: "Every (minutes)", type: "number", value: "60", hint: "60 is hourly; 1440 is daily" },
            { name: "name", label: "Called", value: "Scheduled snapshot" },
          ],
          confirmLabel: "Schedule",
        });
        if (!got) return;
        const minutes = Math.max(1, Math.round(Number(got.minutes) || 60));
        try {
          await api.mcp("cron", "every", {
            intervalMs: minutes * 60_000,
            server: "desktop", tool: "checkpoint",
            args: { name: (got.name || "Scheduled snapshot").slice(0, 64), auto: true },
          });
          toast(`Snapshotting every ${minutes} minutes`, { kind: "ok", timeout: 2600 });
          loadSnapshotJobs();
        } catch (e) { toastError("Could not schedule it", e); }
      }

      async function stopSnapshots(id) {
        try { await api.mcp("cron", "cancel", { id }); loadSnapshotJobs(); }
        catch (e) { toastError("Could not stop it", e); }
      }

      async function nameCheckpoint() {
        const got = await dialog({
          title: "Save this desktop",
          message: "A named state you can come back to, whatever happens to the revision history.",
          fields: [{ name: "name", label: "Name", placeholder: "before the redesign" }],
          confirmLabel: "Save",
        });
        if (!got?.name) return;
        try { await call("checkpoint", { name: got.name }); toast(`Saved “${got.name}”`, { timeout: 2200 }); }
        catch (e) { toastError("Could not save it", e); }
      }

      async function restoreCheckpoint(c) {
        let diff = null;
        try { diff = (await api.mcp("desktop", "checkpointDiff", { id: c.id })).diff; } catch { /* the diff is a courtesy */ }
        const summary = diff
          ? `Windows ${diff.windows.added ? `+${diff.windows.added} ` : ""}${diff.windows.removed ? `−${diff.windows.removed} ` : ""}${diff.windows.changed ? `~${diff.windows.changed}` : ""}`.trim()
          : "";
        if (!(await confirmDialog(`Go back to “${c.name}”?`, `${summary ? `${summary}. ` : ""}The restore is itself a revision, so you can undo it.`))) return;
        try { await call("checkpointRestore", { id: c.id }); }
        catch (e) { toastError("Could not restore it", e); }
      }

      const machineSection = [
        label("This machine"),
        row("OS name", nameEl),
        row("Revision", h("span.v", `r${d.rev}`)),
        row("Workspaces", h("span.v", String(d.workspaces.length))),
        row("Custom apps", h("span.v", `${Object.keys(d.apps).length}${Object.values(d.apps).filter((a) => a.mcp).length ? ` (${Object.values(d.apps).filter((a) => a.mcp).length} with tools)` : ""}`)),
        row("Distro", h("span.v", d.distro?.name ? `${d.distro.name}${d.distro.tenant ? " · another tenant" : ""}` : "none")),
        row("Server build", buildEl),

        // What this machine may use, and what it is using. Power that silently
        // hits an invisible ceiling is not power (goal.md T3.5).
        label("Allowance"),
        ...(limits
          ? [
            row("Agents", h("span.v", `${limits.using.agentsRunning} running of ${limits.quota.agents}`)),
            row("Sandboxes", h("span.v", `${limits.using.sandboxes} of ${limits.quota.sandboxes}`)),
            row("Cell power", h("span.v", `${limits.quota.memMb} MB · ${limits.quota.cpuShares} CPU`)),
            row("Shells open", h("span.v", String(limits.using.sessions))),
            row("Disk", h("span.v", limits.using.unavailable
              ? limits.using.unavailable
              : `${fmtBytes(limits.using.volumeBytes ?? 0)} in the volume · ${fmtBytes(limits.using.osBytes ?? 0)} for the desktop`)),
            label("Model use"),
            row(`Tokens, last ${limits.model.windowDays} days`, h("span.v", limits.model.total.toLocaleString())),
            ...(limits.model.byModel.length
              ? limits.model.byModel.slice(0, 4).map((m) => row(`  ${m.provider}${m.model ? ` · ${m.model}` : ""}`,
                h("span.v", `${(m.tokens ?? 0).toLocaleString()} · ${m.turns} turn${m.turns === 1 ? "" : "s"}`)))
              : [h("div.dim", { style: { padding: "0 11px", fontSize: "11px" } }, "No model calls yet.")]),
            h("div.dim", { style: { padding: "6px 11px 10px", fontSize: "11px", lineHeight: "1.6" } }, limits.model.note),
          ]
          : [h("div.dim", { style: { padding: "0 11px", fontSize: "11px" } }, "Reading the allowance…")]),
        h("div", { style: { padding: "10px", display: "flex", gap: "8px", flexWrap: "wrap" } },
          h("button.app-btn", { onclick: () => setUpProject() }, "Set up the welcome project…"),
          h("button.app-btn", { onclick: () => ctx.openStudio?.() }, "Open Studio"),
          h("button.app-btn", { onclick: () => (location.href = `/${slug}`) }, "Command Central"),
          h("button.app-btn", { onclick: () => ctx.launch?.("terminal") }, "Terminal"),
          h("button.app-btn", {
            onclick: async () => {
              if (await confirmDialog("Reset the desktop?", "Your windows, widgets and theme go back to the first-run seed. It is one revision — undo it from the Studio's history.")) call("reset", {});
            },
          }, "Reset desktop")),
        h("div.dim", { style: { padding: "0 10px 10px", fontSize: "11px", lineHeight: "1.6" } },
          "Every setting on this page is a ", h("code", "desktop.*"), " call — the same ones an agent makes. ⌘? shows the keyboard."),
      ];

      const aiSection = () => {
        if (!ai) return [h("div.dim", { style: { padding: "11px", fontSize: "11px" } }, "Reading your AI settings…")];
        if (ai.p?.error) return [h("div.dim", { style: { padding: "11px", fontSize: "11px" } }, `AI settings are unavailable: ${ai.p.error}`)];
        const prof = ai.p.profile;
        const providers = prof.providers ?? [];
        const current = providers.find((p) => p.id === prof.llmProvider);
        const usable = providers.filter((p) => p.configured || p.id === prof.llmProvider);
        // One group per provider that can make a call (and the current one, so a choice
        // never vanishes), each opening with "default", which follows the catalogue.
        const picker = h("select", { style: { maxWidth: "260px" } }, ...usable.map((p) => {
          const known = (p.catalogue ?? []).some((m) => m.id === prof.llmModel);
          const def = (p.catalogue ?? []).find((m) => m.id === p.defaultModel);
          return h("optgroup", { label: `${p.label}${p.configured ? "" : " — not connected"}` },
            h("option", { value: `${p.id}|`, selected: p.id === prof.llmProvider && !prof.llmModel }, `Default — ${def?.label ?? p.defaultModel ?? "provider default"}`),
            ...(p.catalogue ?? []).map((m) => h("option", { value: `${p.id}|${m.id}`, selected: p.id === prof.llmProvider && m.id === prof.llmModel },
              `${m.label} · ${m.tier}${m.previous ? " · previous" : ""}`)),
            p.id === prof.llmProvider && prof.llmModel && !known ? h("option", { value: `${p.id}|${prof.llmModel}`, selected: true }, `${prof.llmModel} · typed in`) : null);
        }));
        picker.addEventListener("change", () => {
          const [provider, ...rest] = picker.value.split("|");
          saveAi({ llmProvider: provider, llmModel: rest.join("|") || null }, "Model changed");
        });
        const spec = (current?.catalogue ?? []).find((m) => m.id === prof.effectiveModel);
        // Short, because the window is narrow; the provider's own sentence is the tooltip.
        const status = (p) => (p.billing === "subscription" ? (p.configured ? `connected${p.plan ? ` · ${p.plan}` : ""}` : "not connected") : (p.configured ? "key set" : "no key"));
        const action = (p) => {
          if (p.id === "claude-code") return ai.claude?.connected
            ? h("button.app-btn", { onclick: () => disconnectSubscription("claude") }, "Disconnect")
            : h("button.app-btn.primary", { onclick: () => connectSubscription("claude") }, "Connect");
          if (p.id === "gemini-cli") return ai.google?.connected
            ? h("button.app-btn", { onclick: () => disconnectSubscription("google") }, "Disconnect")
            : h("button.app-btn.primary", { onclick: () => connectSubscription("google") }, "Connect");
          if (p.billing === "subscription") return h("span.dim", { style: { fontSize: "10.5px" } }, "signed in on the host");
          return h("button.app-btn", { onclick: () => setKey(p) }, p.configured ? "Replace key" : "Add key");
        };
        return [
          label("Model"),
          row("Using", h("span.v", `${current?.label ?? prof.llmProvider} · ${spec?.label ?? prof.effectiveModel}`)),
          row("Choose", usable.length ? picker : h("span.dim", "connect a provider below first")),
          spec ? h("div.dim", { style: { padding: "0 11px 4px", fontSize: "11px", lineHeight: "1.5" } }, `${spec.tier} — ${spec.note}`) : null,
          row("Other model", h("span", { style: { display: "flex", gap: "6px" } }, aiTyped,
            h("button.app-btn", { onclick: async () => { const id = aiTyped.value.trim(); if (id && await saveAi({ llmModel: id }, "Model changed")) aiTyped.value = ""; } }, "Use"))),
          label("Providers"),
          ...providers.map((p) => row(h("span", null, p.label, p.id === prof.llmProvider ? h("span.dim", " · in use") : null),
            h("span", { style: { display: "flex", gap: "8px", alignItems: "center" } },
              h("span.v", { class: p.configured ? "ok" : "", title: p.detail ?? "" }, status(p)), action(p),
              p.configured && p.id !== prof.llmProvider ? h("button.app-btn", { onclick: () => saveAi({ llmProvider: p.id }, `Switched to ${p.label}`) }, "Use") : null))),
          h("div.dim", { style: { padding: "8px 11px 10px", fontSize: "11px", lineHeight: "1.6" } },
            "The Assistant, agents and natural-language commands run on this. The list is ai-auth's catalogue — light, balanced or heavy; a subscription meters each model on its own allowance, so a lighter one often still answers when a heavy one is refused. Keys are stored encrypted and never returned."),
        ];
      };

      fill(body,
        h("div.chip-row", { style: { padding: "4px 6px 8px" } }, tab("desktop", "Desktop"), tab("ai", "AI"), tab("machine", "Machine")),
        h("div.settings-col", null, ...(section === "machine" ? machineSection : section === "ai" ? aiSection() : desktopSection)));
      // The allowance is read when the tab that shows it is on screen.
      if (section === "machine") loadLimits();
      if (section === "ai") loadAi();
    }

    render();
    loadSnapshotJobs();
    return ctx.onDoc?.(render) ?? (() => {});
  },
};

// Keep the manual and machine tools off the startup path. A window may
// disappear while its module is loading, before it starts any polling.
function deferredApp(load) {
  return {
    mount(host, win, ctx) {
      let closed = false, stop;
      fill(host, h("div.dim", { style: { padding: "14px" } }, "Opening…"));
      load().then((apps) => {
        if (closed) return;
        const current = os.doc.windows.find(w => w.id === win.id);
        if (current?.app === win.app) stop = apps[win.app].mount(host, current, ctx);
      }).catch((error) => {
        if (!closed) fill(host, h("div.dim", error.message));
      });
      return () => { closed = true; stop?.(); };
    },
  };
}

const ops = deferredApp(() => import("./ops.js").then(m => m.OPS_APPS));
export const APPS = {
  files, terminal, console: consoleApp, notes, metrics, media, browser, settings,
  jobs: ops, ports: ops, agents: ops, secrets: ops, sync: ops, access: ops, audit: ops,
  help: deferredApp(() => import("./help.js").then(m => m.HELP_APP)),
};

/** Mount a built-in app into a window body. Returns a stopper, or null when the
 *  id is not built in (a bundle or URL app — the window manager handles those). */
export function mountApp(appId, host, win, ctx) {
  const app = APPS[appId];
  if (!app) return null;
  return app.mount(host, win, ctx) ?? (() => {});
}

export const knownBuiltin = (id) => Object.hasOwn(APPS, id);
