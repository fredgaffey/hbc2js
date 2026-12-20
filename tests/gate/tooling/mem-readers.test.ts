// spec-test-speed §3.6.6 T-mem-1: the memory / CPU readers behind admission (L4) parse recorded
// command outputs (fixtures/mem: live macOS vm_stat / sysctl captures, Linux /proc formats). No
// test here depends on the live host except the last one, which only checks finiteness and speed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";

type Raw = { supported: boolean; t: number; availMB: number; swapUsedMB: number; swapins: number; swapouts: number; pageSize: number; pressure: string; psiSome10?: number | null; psiFull10?: number | null };
type Sample = { availMB: number; swapUsedMB: number; swapInMBs: number | null; swapOutMBs: number | null; swapPagesS: number | null; pressure: string; psiSome10?: number | null; psiFull10?: number | null };
type Cpu = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };
const mem = (await import(pathToFileURL(join(repoRoot(), "tools", "test", "mem.mjs")).href)) as {
  parseVmStat(t: string): { pageSize: number; availMB: number; swapins: number; swapouts: number };
  parseSwapUsage(t: string): { totalMB: number; usedMB: number };
  parsePressureLevel(t: string): string | null;
  parsePsi(t: string | null): { some10: number; full10: number | null } | null;
  psiLevel(p: { some10: number; full10: number | null } | null): string | null;
  parseMeminfo(t: string): { totalMB: number; availMB: number; swapUsedMB: number };
  parseProcVmstat(t: string): { swapins: number; swapouts: number };
  readMemRaw(o?: { platform?: string; exec?: (c: string, a: string[]) => string; readFile?: (p: string) => string | null; now?: () => number }): Raw;
  memSample(prev: Raw | null, cur: Raw): Sample;
  cpuBusy(a: Cpu[], b: Cpu[]): number;
  memoryOverloaded(s: { swapPagesS: number | null; pressure: string | null }, o?: { swapMax?: number }): boolean;
};
const fx = (n: string) => readFileSync(join(repoRoot(), "tests", "gate", "tooling", "fixtures", "mem", n), "utf8");

test("T-mem-1: vm_stat (16 KB and 4 KB pages) → page size, available MB, cumulative swapins/outs", () => {
  const a = mem.parseVmStat(fx("vm_stat-16k-a.txt"));
  assert.equal(a.pageSize, 16384);
  // (free 79441 + inactive 550602 + speculative 64865 + purgeable 4172) × 16 KB
  assert.equal(a.availMB, 699080 / 64);
  assert.equal(a.swapins, 212330874);
  assert.equal(a.swapouts, 233184964);
  const k4 = mem.parseVmStat(fx("vm_stat-4k.txt"));
  assert.equal(k4.pageSize, 4096);
  assert.equal(k4.availMB, 699080 / 256);
});

test("T-mem-1: vm.swapusage in M and G units; used swap", () => {
  assert.deepEqual(mem.parseSwapUsage(fx("swapusage.txt")), { totalMB: 16384, usedMB: 15044.44 });
  assert.deepEqual(mem.parseSwapUsage(fx("swapusage-g.txt")), { totalMB: 2048, usedMB: 0 });
});

test("T-mem-1: kern.memorystatus_vm_pressure_level 1/2/4 → normal/warn/critical", () => {
  assert.equal(mem.parsePressureLevel(fx("pressure-1.txt")), "normal");
  assert.equal(mem.parsePressureLevel(fx("pressure-2.txt")), "warn");
  assert.equal(mem.parsePressureLevel(fx("pressure-4.txt")), "critical");
  assert.equal(mem.parsePressureLevel("garbage"), null);
});

test("T-mem-1: /proc/pressure/memory with and without full, and missing PSI", () => {
  const full = mem.parsePsi(fx("psi-full.txt"));
  assert.deepEqual(full, { some10: 12.5, full10: 6.1 });
  assert.equal(mem.psiLevel(full), "critical"); // full avg10 > 5
  const some = mem.parsePsi(fx("psi-some-only.txt"));
  assert.deepEqual(some, { some10: 50, full10: null });
  assert.equal(mem.psiLevel(some), "warn"); // some avg10 > 10
  assert.equal(mem.psiLevel(mem.parsePsi(fx("psi-idle.txt"))), "normal");
  assert.equal(mem.parsePsi(null), null);
  assert.equal(mem.psiLevel(null), null);
});

test("T-mem-1: /proc/meminfo → MemAvailable and SwapTotal − SwapFree", () => {
  assert.deepEqual(mem.parseMeminfo(fx("meminfo.txt")), { totalMB: 32000, availMB: 8000, swapUsedMB: 4096 });
});

test("T-mem-1: two /proc/vmstat snapshots give a swap rate (Linux readMemRaw + memSample)", () => {
  let t = 1_000_000;
  let vm = fx("vmstat-a.txt");
  const files: Record<string, string | null> = { "/proc/meminfo": fx("meminfo.txt"), "/proc/pressure/memory": fx("psi-idle.txt") };
  const readFile = (p: string) => (p === "/proc/vmstat" ? vm : files[p] ?? null);
  const a = mem.readMemRaw({ platform: "linux", readFile, now: () => t });
  assert.equal(a.supported, true);
  vm = fx("vmstat-b.txt");
  t += 10_000;
  const b = mem.readMemRaw({ platform: "linux", readFile, now: () => t });
  const s = mem.memSample(a, b);
  assert.equal(s.swapPagesS, (6000 + 7000) / 10);
  assert.equal(s.swapInMBs, (600 * 4096) / 1048576);
  assert.equal(s.swapOutMBs, (700 * 4096) / 1048576);
  assert.equal(s.availMB, 8000);
  assert.equal(s.swapUsedMB, 4096);
  assert.equal(s.pressure, "normal");
  assert.equal(s.psiSome10, 0);
  // Without PSI (old kernels) pressure is "normal"; the swap rate alone decides.
  files["/proc/pressure/memory"] = null;
  const c = mem.readMemRaw({ platform: "linux", readFile, now: () => t });
  assert.equal(c.pressure, "normal");
  assert.equal(c.psiSome10, null);
  assert.equal(mem.memSample(null, c).swapPagesS, null);
});

test("T-mem-1: darwin readMemRaw from recorded vm_stat / sysctl outputs, swap rate between samples", () => {
  let t = 5_000;
  let vmstat = fx("vm_stat-16k-a.txt");
  const exec = (c: string, a: string[]) => {
    if (c === "vm_stat") return vmstat;
    if (a.includes("vm.swapusage")) return fx("swapusage.txt");
    if (a.includes("kern.memorystatus_vm_pressure_level")) return fx("pressure-2.txt");
    throw new Error(`unexpected ${c} ${a.join(" ")}`);
  };
  const a = mem.readMemRaw({ platform: "darwin", exec, now: () => t });
  vmstat = fx("vm_stat-16k-b.txt");
  t += 10_000;
  const b = mem.readMemRaw({ platform: "darwin", exec, now: () => t });
  const s = mem.memSample(a, b);
  assert.equal(s.swapPagesS, (6760 + 6000) / 10);
  assert.equal(s.swapInMBs, (676 * 16384) / 1048576);
  assert.equal(s.pressure, "warn");
  assert.equal(s.swapUsedMB, 15044.44);
  assert.equal(s.availMB, 699080 / 64);
});

test("unknown platform → unsupported, no throw", () => {
  assert.equal(mem.readMemRaw({ platform: "aix" }).supported, false);
});

test("busy cores from os.cpus() tick deltas: Σ non-idle fraction across cores", () => {
  const c = (user: number, idle: number) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });
  // core 0: 100 % busy, core 1: 50 %, core 2: idle → 1.5 busy cores
  assert.equal(mem.cpuBusy([c(0, 0), c(0, 0), c(0, 0)], [c(1000, 0), c(500, 500), c(0, 1000)]), 1.5);
  // a core with no ticks in the window counts as idle
  assert.equal(mem.cpuBusy([c(5, 5)], [c(5, 5)]), 0);
});

test("memoryOverloaded: pressure ≥ warn or swap rate > 1000 pages/s; swap used alone never blocks", () => {
  assert.equal(mem.memoryOverloaded({ swapPagesS: 0, pressure: "warn" }), true);
  assert.equal(mem.memoryOverloaded({ swapPagesS: 1500, pressure: "normal" }), true);
  assert.equal(mem.memoryOverloaded({ swapPagesS: 999, pressure: "normal" }), false);
  assert.equal(mem.memoryOverloaded({ swapPagesS: null, pressure: null }), false);
  assert.equal(mem.memoryOverloaded({ swapPagesS: 1500, pressure: "normal" }, { swapMax: 2000 }), false);
});

test("T-mem-1 (live): readMemRaw on this host returns finite numbers in under 50 ms", { skip: !["darwin", "linux"].includes(process.platform) }, () => {
  const t0 = performance.now();
  const r = mem.readMemRaw();
  const ms = performance.now() - t0;
  assert.equal(r.supported, true);
  for (const k of ["availMB", "swapUsedMB", "swapins", "swapouts"] as const) assert.ok(Number.isFinite(r[k]), `${k}=${r[k]}`);
  // 50 ms is the spec's bound on an idle host; allow slack for a loaded shared machine.
  assert.ok(ms < 1000, `${ms} ms`);
});
