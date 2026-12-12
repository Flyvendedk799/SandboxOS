// metrics.js — the dashboard.
//
// Everything here comes from the `metrics` MCP server, so what you see is
// exactly what an agent holding `metrics.*` would see. Charts are hand-drawn
// SVG: a sparkline and a bar histogram are not worth a charting library, and a
// dependency-free page loads instantly on a phone over a tunnel.

import {
  $, $$, h, fill, api, bus, state, slug, fmtBytes, fmtAgo, fmtTime,
  emptyState, toastError, toast, dialog, debounce,
} from "./core.js";
import { watchMetrics, cpuText, memoryText } from "./live-metrics.js";

const WINDOWS = [
  { label: "15m", ms: 15 * 60_000 },
  { label: "1h", ms: 3_600_000 },
  { label: "24h", ms: 24 * 3_600_000 },
  { label: "7d", ms: 7 * 24 * 3_600_000 },
];

/** A filled sparkline over `values`, scaled to its own range. */
function sparkline(values, { width = 200, height = 32, color = "var(--accent)" } = {}) {
  const pts = values.filter((v) => v != null && Number.isFinite(v));
  if (pts.length < 2) return h("div.dim", { style: { fontSize: "var(--fs-xs)", height: `${height}px` } }, "collecting…");
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const step = width / (pts.length - 1);
  const y = (v) => height - 2 - ((v - min) / span) * (height - 4);
  const line = pts.map((v, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L${width},${height} L0,${height} Z`;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "spark");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  const mk = (tag, attrs) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  svg.append(mk("path", { d: area, fill: color, "fill-opacity": "0.14" }));
  svg.append(mk("path", { d: line, fill: "none", stroke: color, "stroke-width": "1.5", "stroke-linejoin": "round" }));
  return svg;
}

/** A bar histogram of {ts, n} buckets. */
function histogram(buckets, bucketMs) {
  if (!buckets.length) return h("div.dim", { style: { fontSize: "var(--fs-xs)" } }, "no calls in this window");
  const max = Math.max(1, ...buckets.map((b) => b.n));
  return h("div.row", { style: { alignItems: "flex-end", gap: "2px", height: "72px" } },
    ...buckets.map((b) => h("div", {
      title: `${new Date(b.ts).toLocaleString()} — ${b.n} call${b.n === 1 ? "" : "s"}`,
      style: {
        flex: "1",
        minWidth: "2px",
        maxWidth: "18px",
        height: `${Math.max(2, (b.n / max) * 72)}px`,
        borderRadius: "2px 2px 0 0",
        background: "var(--accent)",
        opacity: b.n ? "0.8" : "0.2",
      },
    })));
}

function stat(label, value, unit, spark) {
  return h("div.stat", null,
    h("div.label", label),
    h("div.value", value ?? "—", unit ? h("small", ` ${unit}`) : null),
    spark ?? null,
  );
}

export function initMetrics() {
  const body = $("#metrics-body");
  const ageEl = $("#metrics-age");
  let windowMs = 3_600_000;
  let timer = null;
  let lastAt = 0;
  let view = "overview";

  // ── Audit explorer ─────────────────────────────────────────────────────────
  // The audit log is the load-bearing artefact of this whole design — every
  // Kernel call writes exactly one hash-chained row. The dock tails it; this is
  // where you go through it.

  const filters = { server: "", tool: "", kind: "", limit: 100 };
  let events = [];
  let cursor = null;
  let chain = null;

  const exportUrl = (format) => {
    const p = new URLSearchParams({ format });
    if (filters.server) p.set("server", filters.server);
    if (filters.tool) p.set("tool", filters.tool);
    if (filters.kind) p.set("kind", filters.kind);
    return `/${slug}/audit/export?${p}`;
  };

  async function loadAudit({ more = false } = {}) {
    const p = new URLSearchParams({ limit: String(filters.limit) });
    if (filters.server) p.set("server", filters.server);
    if (filters.tool) p.set("tool", filters.tool);
    if (filters.kind) p.set("kind", filters.kind);
    if (more && cursor) p.set("cursor", String(cursor));
    try {
      const r = await api.get(`audit?${p}`);
      events = more ? [...events, ...(r.events ?? [])] : (r.events ?? []);
      cursor = r.nextCursor ?? null;
      lastAt = Date.now();
      renderAudit();
    } catch (e) {
      fill(body, emptyState("!", "Could not read the audit log", e.message));
    }
  }

  function renderAudit() {
    const filterBar = h("div.card", { style: { marginBottom: "var(--s-4)" } },
      h("div.row", { style: { flexWrap: "wrap" } },
        h("select", {
          onchange: (e) => { filters.server = e.target.value; cursor = null; loadAudit(); },
        },
          h("option", { value: "" }, "all servers"),
          ...(state.servers ?? []).map((sv) => h("option", { value: sv, selected: sv === filters.server }, sv))),
        h("input", {
          type: "search", placeholder: "tool", value: filters.tool,
          oninput: debounce((e) => { filters.tool = e.target.value.trim(); cursor = null; loadAudit(); }, 250),
        }),
        h("select", {
          onchange: (e) => { filters.kind = e.target.value; cursor = null; loadAudit(); },
        },
          h("option", { value: "" }, "all results"),
          ...["ok", "error", "denied"].map((k) => h("option", { value: k, selected: k === filters.kind }, k))),
        h("span.spacer"),
        chain
          ? h("span.chip", { class: chain.ok ? "ok" : "err", title: chain.ok ? "every row hashes to its predecessor" : `chain breaks at event ${chain.brokenAtId}` },
              chain.ok ? `chain verified · ${chain.count} events` : `chain broken at ${chain.brokenAtId}`)
          : (state.user?.isOperator
              ? h("button.ghost.sm", { onclick: verifyChain }, "Verify hash chain")
              : null),
        h("button.ghost.sm", { onclick: () => { window.location.href = exportUrl("json"); } }, "Export JSON"),
        h("button.ghost.sm", { onclick: () => { window.location.href = exportUrl("csv"); } }, "Export CSV"),
      ),
    );

    if (!events.length) {
      fill(body, filterBar, emptyState("◇", "No matching events",
        "Every Kernel call writes exactly one audit row. Widen the filters, or go and do something."));
      return;
    }

    const table = h("table.data", null,
      h("thead", null, h("tr", null,
        h("th", "Time"), h("th", "Tool"), h("th", "Result"), h("th", "Capability"), h("th", "Detail"))),
      h("tbody", null, ...events.slice().reverse().map((e) => h("tr", null,
        h("td.dim.mono", { title: new Date(e.ts).toLocaleString() }, fmtTime(e.ts)),
        h("td.mono", `${e.server}.${e.tool}`),
        h("td", h("span.chip", { class: e.result_kind === "ok" ? "ok" : e.result_kind === "denied" ? "warn" : "err" }, e.result_kind)),
        h("td.mono.dim", e.capability ?? "—"),
        h("td.dim.truncate", { style: { maxWidth: "320px" }, title: e.error ?? e.args_json ?? "" },
          e.error ?? e.args_json ?? ""),
      ))),
    );

    fill(body, filterBar, h("div.card", null, table,
      h("div.row", { style: { marginTop: "var(--s-3)" } },
        h("span.dim", { style: { fontSize: "var(--fs-xs)" } }, `${events.length} event${events.length === 1 ? "" : "s"} loaded`),
        h("span.spacer"),
        cursor
          ? h("button.ghost.sm", { onclick: () => loadAudit({ more: true }) }, "Load more")
          : h("span.dim", { style: { fontSize: "var(--fs-xs)" } }, "end of log"),
      )));
  }

  async function verifyChain() {
    try {
      chain = await api.get("/api/admin/audit/verify");
      toast(chain.ok ? "Audit chain verified" : "Audit chain broken",
        { body: chain.ok ? `${chain.count} events hash cleanly` : `first break at event ${chain.brokenAtId}`,
          kind: chain.ok ? "ok" : "err" });
      renderAudit();
    } catch (e) { toastError("Could not verify the chain", e); }
  }

  let stopMetrics, current, activity;
  let samples = [];
  function update(snapshot, full = false) {
    current = snapshot;
    if (!snapshot) {
      fill(body, emptyState("!", "Metrics unavailable", "Check the connection and the metrics server in Settings."));
      return;
    }
    lastAt = Date.now();
    const { ts, cpu, memory, disk, processes } = snapshot;
    if (samples.at(-1)?.ts !== ts) {
      samples = [...samples.slice(-59), { ts, cpuPercent: cpu?.percent, memUsed: memory?.used, disk: disk?.bytes, procs: processes }];
    }
    const grid = body.querySelector(".stat-grid");
    if (grid && !full) grid.replaceWith(statCards(snapshot, samples));
    else render(snapshot, samples, activity);
  }

  async function refresh() {
    if (view === "audit") {
      stopMetrics?.();
      stopMetrics = null;
      return loadAudit();
    }
    stopMetrics ??= watchMetrics(update);
    const [hist, act] = await Promise.all([
      api.tryMcp("metrics", "history", { limit: 60 }),
      api.tryMcp("metrics", "activity", { windowMs }),
    ]);
    if (!stopMetrics) return;
    samples = hist?.samples ?? samples;
    activity = act;
    if (current) update(current, true);
  }

  function statCards(s, samples) {
    const mem = s.memory;

    return h("div.stat-grid", null,
      stat("CPU", cpuText(s.cpu), s.cpu?.cores ? `${s.cpu.cores} vCPU` : "",
        s.cpu ? sparkline(samples.map((x) => x.cpuPercent)) : null),
      stat("Memory used", mem?.used != null ? memoryText(mem.used) : "—",
        mem?.total ? `of ${fmtBytes(mem.total)}` : "",
        mem?.used != null ? sparkline(samples.map((x) => x.memUsed), { color: "var(--info)" }) : null),
      stat("Disk", s.disk?.bytes != null ? fmtBytes(s.disk.bytes) : "—",
        s.disk?.files != null ? `${s.disk.files} files` : "",
        sparkline(samples.map((x) => x.disk), { color: "var(--sand)" })),
      stat("Processes", s.processes ?? "—", "",
        sparkline(samples.map((x) => x.procs), { color: "var(--ok)" })),
    );
  }

  function render(s, samples, act) {
    const cards = statCards(s, samples);
    const composition = h("div.card", { style: { marginTop: "var(--s-4)" } },
      h("h3", { style: { fontSize: "var(--fs-md)", marginBottom: "var(--s-3)" } }, "Composition"),
      h("div.row", { style: { flexWrap: "wrap", marginBottom: "var(--s-3)" } },
        ...(s.servers ?? []).map((n) => h("span.chip.mono.accent", n))),
      h("div.row", { class: "dim", style: { gap: "var(--s-4)", fontSize: "var(--fs-xs)", flexWrap: "wrap" } },
        h("span", `${s.tools ?? 0} tools`),
        h("span", `cell: ${s.cell?.backend ?? "—"}`),
        h("span", `state: ${s.sandbox?.state ?? "—"}`),
        h("span", `ports: ${s.ports?.length ? s.ports.join(", ") : "none"}`),
      ),
    );

    const activity = act ? h("div.card", { style: { marginTop: "var(--s-4)" } },
      h("div.row", { style: { marginBottom: "var(--s-3)" } },
        h("h3", { style: { fontSize: "var(--fs-md)" } }, "Kernel calls"),
        h("span.spacer"),
        ...WINDOWS.map((w) => h("button", {
          class: w.ms === windowMs ? "sm" : "ghost sm",
          onclick: () => { windowMs = w.ms; refresh(); },
        }, w.label)),
      ),
      histogram(act.histogram ?? [], act.bucketMs),
      h("div.row", { style: { gap: "var(--s-2)", marginTop: "var(--s-3)", flexWrap: "wrap" } },
        h("span.chip", `${act.total} total`),
        ...Object.entries(act.byKind ?? {}).map(([k, n]) =>
          h("span.chip", { class: k === "ok" ? "ok" : k === "denied" ? "warn" : "err" }, `${k} ${n}`)),
      ),
      (act.byTool ?? []).length
        ? h("table.data", { style: { marginTop: "var(--s-3)" } },
            h("thead", null, h("tr", null, h("th", "Tool"), h("th.right", "Calls"))),
            h("tbody", null, ...act.byTool.map((t) => h("tr", null,
              h("td.mono", `${t.server}.${t.tool}`),
              h("td.right", String(t.n)),
            ))))
        : null,
    ) : null;

    fill(body, cards, composition, activity);
  }

  function tickAge() {
    ageEl.textContent = lastAt ? fmtAgo(lastAt) : "—";
  }

  for (const btn of $$("#metrics-view button")) {
    btn.addEventListener("click", () => {
      view = btn.dataset.view;
      for (const b of $$("#metrics-view button")) b.classList.toggle("on", b === btn);
      refresh();
    });
  }

  $("#metrics-refresh").addEventListener("click", refresh);
  bus.on("workspace:metrics", () => {
    refresh();
    clearInterval(timer);
    timer = setInterval(() => { refresh(); }, 15_000);
  });
  bus.on("workspace", (e) => {
    if (e.detail !== "metrics") {
      clearInterval(timer);
      stopMetrics?.();
      stopMetrics = null;
      current = null;
    }
  });
  setInterval(tickAge, 1000);

  return { refresh };
}
