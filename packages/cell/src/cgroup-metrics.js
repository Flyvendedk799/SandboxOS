// Read the container's own Linux counters without running a sampling process
// inside it. Remote engines and hosts without cgroup v2 use the in-Cell probe.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);

export function containerCgroup(id, membership) {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const path = membership.trim().match(/^0::(\/[^\n]+)$/)?.[1];
  if (!path || path.split("/").includes("..")) return null;
  const leaf = path.split("/").at(-1);
  if (![id, `docker-${id}.scope`, `libpod-${id}.scope`].includes(leaf)) return null;
  return "/sys/fs/cgroup" + path;
}

async function locate(cell) {
  await cell.ensureRunning();
  const { stdout } = await run("docker", ["inspect", "-f", "{{.Id}} {{.State.Pid}}", cell.container], { timeout: 5000 });
  const [id, pid] = stdout.trim().split(" ");
  if (!/^[1-9]\d*$/.test(pid)) return null;
  const dir = containerCgroup(id, await readFile(`/proc/${pid}/cgroup`, "utf8"));
  return dir && { dir, pid };
}

async function counters({ dir, pid }) {
  const [stat, max, current, limit, procs, memoryStat] = await Promise.all(
    ["cpu.stat", "cpu.max", "memory.current", "memory.max", "cgroup.procs", "memory.stat"]
      .map((file) => readFile(`${dir}/${file}`, "utf8")));
  const pids = procs.trim().split(/\s+/);
  const [quota, period] = max.trim().split(/\s+/).map(Number);
  const usageUsec = Number(stat.match(/^usage_usec (\d+)$/m)?.[1]);
  const total = Number(limit), used = Number(current);
  if (!pids.includes(pid) || !(quota > 0 && period > 0 && total > 0 && used >= 0 && usageUsec >= 0)) {
    throw new Error("Missing container counters");
  }
  const file = Number(memoryStat.match(/^file (\d+)$/m)?.[1]);
  return { at: performance.now(), usageUsec, cores: quota / period,
    memory: { used, total, file: Number.isFinite(file) ? file : null, available: Math.max(0, total - used) }, processes: pids.length };
}

export function cpuInterval(before, after) {
  const ms = after.at - before.at;
  const delta = after.usageUsec - before.usageUsec;
  if (ms <= 0 || delta < 0 || before.cores !== after.cores || !(after.cores > 0)) return null;
  const percent = Math.min(100, Math.round(delta / (ms * after.cores)) / 10);
  return { percent, cores: after.cores, usageUsec: after.usageUsec, sampleMs: Math.round(ms) };
}

// Disk walks are independent of CPU sampling. Run outside the measured cgroup
// and cache their result so large workspaces don't slow down the live display.
async function diskUsage(root) {
  const options = { cwd: root, timeout: 15000, maxBuffer: 8 * 1024 * 1024 };
  const [size, files] = await Promise.all([
    run("du", ["-sk", "."], options),
    run("find", [".", "-type", "f", "-printf", "."], options),
  ]);
  return { diskBytes: parseInt(size.stdout, 10) * 1024, files: files.stdout.length };
}

export function containerSampler(cell) {
  let target, previous, disk, diskPending;
  let retryAt = 0, diskAt = -Infinity;
  return async () => {
    if (performance.now() < retryAt) return null;
    try {
      target ??= await locate(cell);
      if (!target) { retryAt = performance.now() + 30000; return null; }
      if (!diskPending && performance.now() - diskAt >= 30000) {
        diskAt = performance.now();
        diskPending = diskUsage(cell.root)
          .then((result) => { disk = result; })
          .catch(() => { disk = null; })
          .finally(() => { diskPending = null; });
      }
      let next = await counters(target);
      if (!previous || next.at - previous.at > 5000 || !cpuInterval(previous, next)) {
        previous = next;
        await delay(250);
        next = await counters(target);
      }
      const cpu = cpuInterval(previous, next);
      previous = next;
      if (!cpu) return null;
      return { cpu, memory: next.memory, processes: next.processes,
        diskBytes: disk?.diskBytes ?? null, files: disk?.files ?? null };
    } catch {
      // A stop or replacement invalidates the PID, the path and the baseline.
      target = previous = null;
      retryAt = performance.now() + 2000;
      return null;
    }
  };
}
