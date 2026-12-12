import { TEST_HOME } from "./_setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { metricsServer } from "../packages/kernel/src/servers/metrics.js";

function fixture(backend, stdout) {
  const sandbox = { id: backend, volume_path: path.join(TEST_HOME, backend, "volume") };
  const cell = {
    backend, vcpus: 2, async ensureRunning() {},
    async exec(command) {
      if (backend !== "firecracker") assert.doesNotMatch(command, /loadavg|meminfo|\bps\b/);
      if (backend === "local") assert.doesNotMatch(command, /\/proc|cgroup/);
      if (backend === "hardened-docker") assert.match(command, /cgroup\.procs/);
      return { stdout: stdout + "\n<<disk\n12\n<<files\n2\n<<end\n" };
    },
  };
  return metricsServer({ sandbox, cell }).tools;
}

test("container CPU is relative to quota and memory is limited to this desktop", async () => {
  const tools = fixture("hardened-docker", `<<quota
50000 100000
<<limit
536870912
<<mem
8388608
<<procs
2
<<cpu
1234.00 4000000
1234.25 4062500`);
  const s = await tools.snapshot.handler();
  assert.deepEqual(s.cpu, { percent: 50, cores: 0.5 });
  assert.equal(s.load, null);
  assert.deepEqual(s.memory, { used: 8388608, total: 536870912, available: 528482304 });
  assert.equal(s.processes, 2);
  assert.deepEqual(s.disk, { bytes: 12288, files: 2 });
  const { samples } = await tools.history.handler(null, {});
  assert.equal(samples.at(-1).cpuPercent, 50);
  assert.equal(samples.at(-1).memUsed, s.memory.used);
});

test("shared hosts and missing limits never substitute VM metrics", async () => {
  for (const backend of ["local", "docker"]) {
    const tools = fixture(backend, "<<quota\nmax 100000\n<<limit\nmax\n<<mem\n123456\n<<load\n4.65 3.20 2.00");
    const s = await tools.snapshot.handler();
    assert.equal(s.cpu, null);
    assert.equal(s.load, null);
    assert.equal(s.memory, null);
    assert.equal(s.processes, null);
    assert.equal(s.disk.bytes, 12288);
  }
});

test("idle counters remain distinguishable from unavailable measurements", async () => {
  const s = await fixture("docker", "<<quota\n100000 100000\n<<cpu\n12 2000\n12.25 2000\n<<procs\n0").snapshot.handler();
  assert.equal(s.cpu.percent, 0);
  assert.equal(s.processes, 0);
  assert.equal(s.memory, null);
});

test("microVM counters measure CPU time inside the guest", async () => {
  const s = await fixture("firecracker", "<<cpu\ncpu  10 0 0 40 0\ncpu  20 0 0 70 0\n<<mem\nMemTotal: 1024 kB\nMemAvailable: 256 kB").snapshot.handler();
  assert.deepEqual(s.cpu, { percent: 25, cores: 2 });
  assert.equal(s.memory.used, 768 * 1024);
});
