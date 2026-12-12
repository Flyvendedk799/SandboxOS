// The `metrics` core MCP server — what this machine is actually doing.
//
// Observability is a capability like any other, so it is a server rather than a
// side channel: an agent can watch its own Sandbox's load with the same call the
// dashboard makes, and every read is authorized and audited.
//
// Numbers come from inside the Cell wherever they are meaningful (load, memory,
// disk, process count) and from the control plane where they are not (audit
// rollups, uptime, the Cell's declared state). Anything a backend cannot answer
// comes back null rather than zero — a missing reading and an idle machine are
// different facts.

import { auditRollup, recentAudit } from "../../../control-db/src/registry.js";
import { containerSampler } from "../../../cell/src/cgroup-metrics.js";
import { exposedPorts } from "./ports.js";

/** Rolling samples per Sandbox so the dashboard can draw a sparkline. */
const _history = new Map(); // sandboxId -> [{ ts, cpuPercent, memUsed, memTotal, disk, procs }]
const MAX_SAMPLES = 120;

function record(sandboxId, sample) {
  const arr = _history.get(sandboxId) ?? [];
  arr.push(sample);
  if (arr.length > MAX_SAMPLES) arr.splice(0, arr.length - MAX_SAMPLES);
  _history.set(sandboxId, arr);
  return arr;
}

export function _resetMetrics(sandboxId) {
  if (sandboxId) _history.delete(sandboxId); else _history.clear();
}

/** Parse `/proc/meminfo` into bytes. Absent on macOS — callers handle null. */
function parseMeminfo(text) {
  const kb = (key) => {
    const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"));
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  if (total == null) return null;
  return { total, available, used: available == null ? null : total - available };
}

// Docker and Podman expose the host's /proc load and memory. Only read
// counters at the root of a private cgroup v2 namespace with real limits.
// Use shell builtins to keep the sampling process out of the process count.
const containerProbe = `
  cg=/sys/fs/cgroup
  if read -r group < /proc/self/cgroup && [ "$group" = "0::/" ] && [ -r "$cg/cpu.max" ]; then
    echo '<<quota'
    cat "$cg/cpu.max"
    echo '<<limit'
    cat "$cg/memory.max"
    echo '<<mem'
    cat "$cg/memory.current"
    echo '<<procs'
    n=0
    while read -r pid; do
      if [ "$pid" != "$$" ] && [ "$pid" != 0 ]; then n=$((n+1)); fi
    done < "$cg/cgroup.procs" && echo "$n"
    sample() {
      read -r seconds rest < /proc/uptime || return
      while read -r key value; do
        if [ "$key" = usage_usec ]; then echo "$seconds $value"; break; fi
      done < "$cg/cpu.stat"
    }
    echo '<<cpu'
    sample
    sleep 0.25 && sample
  fi
`.trim();

// A microVM has its own kernel. Its /proc counters cover only the guest.
const guestProbe = [
  "echo '<<mem'", "head -5 /proc/meminfo",
  "echo '<<procs'", "ls -d /proc/[0-9]* | wc -l",
  "echo '<<cpu'", "head -1 /proc/stat", "sleep 0.25 && head -1 /proc/stat",
].join("; ");

function cpuPercent(before, after) {
  if (!before || !after) return null;
  const elapsed = after.total - before.total;
  const busy = after.busy - before.busy;
  if (!(elapsed > 0 && busy >= 0)) return null;
  return Math.min(100, Math.round(1000 * busy / elapsed) / 10);
}

function guestSample(line) {
  if (!line?.startsWith("cpu ")) return null;
  const ticks = line.trim().split(/\s+/).slice(1, 9).map(Number);
  const total = ticks.reduce((sum, n) => sum + n, 0);
  return { total, busy: total - ticks[3] - ticks[4] };
}

export function metricsServer(deps) {
  const { cell, sandbox, kernel } = deps;
  const backend = cell.backend ?? sandbox.cell_backend;
  const container = backend === "docker" || backend === "hardened-docker";
  const guest = backend === "firecracker";

  const sample = container && process.platform === "linux" && cell.container && cell.root
    ? containerSampler(cell) : null;
  let pending, latest;

  async function probe() {
    const direct = await sample?.();
    if (direct) return direct;
    await cell.ensureRunning();
    const r = await cell.exec([
      // Local and unknown backends share the host. Only measure the volume.
      ...(container ? [containerProbe] : guest ? [guestProbe] : []),
      "echo '<<disk'", "du -sk . 2>/dev/null | cut -f1",
      "echo '<<files'", "find . -type f 2>/dev/null | wc -l",
      "echo '<<end'",
    ].join("; "), { timeoutMs: 15_000 });

    const sections = {};
    let key = null;
    for (const line of (r.stdout ?? "").split("\n")) {
      const m = line.match(/^<<(\w+)$/);
      if (m) { key = m[1]; sections[key] = []; continue; }
      if (key) sections[key].push(line);
    }
    const text = (k) => (sections[k] ?? []).join("\n").trim();
    const num = (k) => /^\d+$/.test(text(k)) ? Number(text(k)) : null;
    const diskKb = num("disk");
    let memory = null;
    let percent = null;
    let cores = null;
    if (container) {
      const total = num("limit"), used = num("mem");
      if (total > 0 && used != null) {
        memory = { total, used, available: Math.max(0, total - used) };
      }
      const [quota, period] = text("quota").split(/\s+/).map(Number);
      if (quota > 0 && period > 0) {
        cores = quota / period;
        const samples = (sections.cpu ?? []).map((line) => {
          const [seconds, busy] = line.split(/\s+/).map(Number);
          return { total: seconds * 1e6 * cores, busy };
        });
        percent = cpuPercent(samples[0], samples[1]);
      }
    } else if (guest) {
      memory = parseMeminfo(text("mem"));
      percent = cpuPercent(guestSample(sections.cpu?.[0]), guestSample(sections.cpu?.[1]));
      cores = cell.vcpus;
    }
    return {
      cpu: percent == null ? null : { percent, cores },
      memory,
      diskBytes: diskKb == null ? null : diskKb * 1024,
      files: num("files"),
      // The guest pipeline sees the probe shell, ls and wc as well.
      processes: guest && num("procs") != null ? Math.max(0, num("procs") - 3)
        : container ? num("procs") : null,
      unavailable: r.failure?.message ?? (memory == null && percent == null && diskKb == null
        ? "Resource usage could not be measured for this desktop" : null),
    };
  }

  async function snapshot() {
    const p = await probe();
    const ts = Date.now();
    record(sandbox.id, {
      ts,
      cpuPercent: p.cpu?.percent ?? null,
      cpuUsageUsec: p.cpu?.usageUsec ?? null,
      sampleMs: p.cpu?.sampleMs ?? null,
      memUsed: p.memory?.used ?? null,
      memTotal: p.memory?.total ?? null,
      disk: p.diskBytes,
      procs: p.processes,
    });
    const value = {
      ts,
      ...(p.unavailable ? { unavailable: p.unavailable } : {}),
      sandbox: { id: sandbox.id, slug: sandbox.slug, name: sandbox.name, state: sandbox.state },
      cell: { backend: cell.backend ?? sandbox.cell_backend, root: undefined },
      load: null, // A host load average is never a substitute for Cell CPU usage.
      cpu: p.cpu,
      memory: p.memory,
      disk: { bytes: p.diskBytes, files: p.files },
      processes: p.processes,
      servers: kernel ? [...kernel.servers.keys()] : [],
      tools: kernel ? kernel.listTools().length : null,
      ports: Object.keys(exposedPorts(sandbox)).map(Number).sort((a, b) => a - b),
      hostUptimeMs: Math.round(process.uptime() * 1000),
    };
    latest = { at: performance.now(), value };
    return value;
  }

  return {
    name: "metrics",
    tools: {
      snapshot: {
        description: "Current resource usage for this Sandbox: CPU percent of quota, memory, disk, processes, and what is enabled.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          // A widget and a menu bar may ask together. Keep one measurement
          // and one history entry per interval for this desktop.
          if (container && latest && performance.now() - latest.at < 500) return latest.value;
          pending ??= snapshot().finally(() => { pending = null; });
          return pending;
        },
      },

      history: {
        description: "Recent metric samples for this Sandbox, oldest first.",
        inputSchema: { type: "object", properties: { limit: { type: "number" } } },
        async handler(_ctx, a) {
          const arr = _history.get(sandbox.id) ?? [];
          const limit = Math.min(Number(a.limit ?? MAX_SAMPLES), MAX_SAMPLES);
          return { samples: arr.slice(-limit) };
        },
      },

      activity: {
        description: "Audit rollup for this Sandbox: call counts by server, tool and result over a window.",
        inputSchema: {
          type: "object",
          properties: { windowMs: { type: "number", description: "Look-back window (default 1h)." } },
        },
        async handler(_ctx, a) {
          const windowMs = Math.min(Number(a.windowMs ?? 3_600_000), 30 * 24 * 3_600_000);
          const since = Date.now() - windowMs;
          const roll = auditRollup(sandbox.id, since);
          return { since, windowMs, ...roll };
        },
      },

      recent: {
        description: "The most recent audit events for this Sandbox.",
        inputSchema: { type: "object", properties: { limit: { type: "number" } } },
        async handler(_ctx, a) {
          const rows = recentAudit(sandbox.id, Math.min(Number(a.limit ?? 50), 500));
          return {
            events: rows.map((r) => ({
              id: r.id, ts: r.ts, server: r.server, tool: r.tool,
              resultKind: r.result_kind, error: r.error, capability: r.capability,
              // How long it took, when the row has it: older rows predate the
              // column, and "not recorded" is not "instant".
              ms: r.ms ?? null,
            })),
          };
        },
      },
    },
  };
}
