import { api, fmtBytes } from "./core.js";

// One request per visible desktop, even with multiple widgets and windows.
// Never let a slower response race a newer one.
const listeners = new Set();
let timer, busy = false;

async function refresh() {
  if (busy || document.hidden || !listeners.size) return;
  busy = true;
  try {
    const snapshot = await api.tryMcp("metrics", "snapshot", {});
    for (const receive of listeners) {
      try { receive(snapshot); } catch (error) { console.error(error); }
    }
  } finally { busy = false; }
}

export function watchMetrics(receive) {
  listeners.add(receive);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", refresh);
    timer = setInterval(refresh, 1000);
    refresh();
  }
  return () => {
    listeners.delete(receive);
    if (!listeners.size) {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    }
  };
}

export function cpuText(cpu) {
  return Number.isFinite(cpu?.percent) ? `${cpu.percent.toFixed(1)}%` : "—";
}

export function memoryText(bytes) {
  return bytes >= 1024 ** 2 && bytes < 1024 ** 3
    ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : fmtBytes(bytes);
}
