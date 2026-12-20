// Memory and CPU readers for gate admission (spec-test-speed §3.6.6, shipped in L4).
// One interface on darwin and linux; parsers are pure and tested on recorded outputs
// (tests/gate/tooling/fixtures/mem). No reader needs root; `memory_pressure(1)` is not used
// (slow, can allocate). Unknown platforms return {supported: false}.
//
//            darwin                                          linux
// pressure   sysctl kern.memorystatus_vm_pressure_level       /proc/pressure/memory (PSI; absent → "normal")
// available  vm_stat (free+inactive+speculative+purgeable)    /proc/meminfo MemAvailable
// swap used  sysctl vm.swapusage                             SwapTotal − SwapFree
// swap rate  Δ vm_stat Swapins/Swapouts (pages)             Δ /proc/vmstat pswpin/pswpout (pages)
// busy cores Δ os.cpus() ticks (on linux os.cpus() is /proc/stat)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";

const MiB = 1048576;
const num = (s) => Number(String(s).replace(/[,.]$/, ""));

export function parseVmStat(text) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
  const v = {};
  for (const line of text.split("\n")) {
    const m = /^"?([^:"]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (m) v[m[1].trim()] = num(m[2]);
  }
  const pages = (v["Pages free"] ?? 0) + (v["Pages inactive"] ?? 0) + (v["Pages speculative"] ?? 0) + (v["Pages purgeable"] ?? 0);
  return { pageSize, availMB: (pages * pageSize) / MiB, swapins: v["Swapins"] ?? 0, swapouts: v["Swapouts"] ?? 0 };
}

const toMB = (n, u) => Number(n) * ({ K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 }[u] ?? 1);
export function parseSwapUsage(text) {
  const t = /total = ([\d.]+)([KMGT])/.exec(text);
  const u = /used = ([\d.]+)([KMGT])/.exec(text);
  return { totalMB: t ? toMB(t[1], t[2]) : 0, usedMB: u ? toMB(u[1], u[2]) : 0 };
}

export function parsePressureLevel(text) {
  return { 1: "normal", 2: "warn", 4: "critical" }[String(text).trim()] ?? null;
}

export function parsePsi(text) {
  if (text == null) return null;
  const some = /^some .*?avg10=([\d.]+)/m.exec(text);
  if (!some) return null;
  const full = /^full .*?avg10=([\d.]+)/m.exec(text);
  return { some10: Number(some[1]), full10: full ? Number(full[1]) : null };
}

export function psiLevel(psi) {
  if (!psi) return null;
  if (psi.full10 != null && psi.full10 > 5) return "critical";
  if (psi.some10 > 10) return "warn";
  return "normal";
}

export function parseMeminfo(text) {
  const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
  return { totalMB: kb("MemTotal") / 1024, availMB: kb("MemAvailable") / 1024, swapUsedMB: (kb("SwapTotal") - kb("SwapFree")) / 1024 };
}

export function parseProcVmstat(text) {
  const g = (k) => Number(new RegExp(`^${k} (\\d+)`, "m").exec(text)?.[1] ?? 0);
  return { swapins: g("pswpin"), swapouts: g("pswpout") };
}

const defaultExec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
const defaultRead = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** One cumulative snapshot of memory state; rates come from memSample(prev, cur). */
export function readMemRaw({ platform = process.platform, exec = defaultExec, readFile = defaultRead, now = Date.now } = {}) {
  const t = now();
  if (platform === "darwin") {
    const vm = parseVmStat(exec("vm_stat", []));
    const sw = parseSwapUsage(exec("sysctl", ["-n", "vm.swapusage"]));
    let pressure = null;
    try { pressure = parsePressureLevel(exec("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])); } catch { /* not exposed */ }
    return { supported: true, t, availMB: vm.availMB, swapUsedMB: sw.usedMB, swapins: vm.swapins, swapouts: vm.swapouts, pageSize: vm.pageSize, pressure: pressure ?? "normal" };
  }
  if (platform === "linux") {
    const mi = parseMeminfo(readFile("/proc/meminfo") ?? "");
    const vs = parseProcVmstat(readFile("/proc/vmstat") ?? "");
    const psi = parsePsi(readFile("/proc/pressure/memory"));
    return { supported: true, t, availMB: mi.availMB, swapUsedMB: mi.swapUsedMB, swapins: vs.swapins, swapouts: vs.swapouts, pageSize: 4096,
      pressure: psiLevel(psi) ?? "normal", psiSome10: psi?.some10 ?? null, psiFull10: psi?.full10 ?? null };
  }
  return { supported: false, platform, t };
}

/** §3.6.6 memSample shape; rates are averages over [prev.t, cur.t] (null without prev). */
export function memSample(prev, cur) {
  const dt = prev ? (cur.t - prev.t) / 1000 : 0;
  const rate = (k) => (prev && dt > 0 ? Math.max(0, cur[k] - prev[k]) / dt : null);
  const inP = rate("swapins"), outP = rate("swapouts");
  const s = { availMB: cur.availMB, swapUsedMB: cur.swapUsedMB,
    swapInMBs: inP == null ? null : (inP * cur.pageSize) / MiB, swapOutMBs: outP == null ? null : (outP * cur.pageSize) / MiB,
    swapPagesS: inP == null ? null : inP + outP, pressure: cur.pressure };
  if ("psiSome10" in cur) { s.psiSome10 = cur.psiSome10; s.psiFull10 = cur.psiFull10; }
  return s;
}

/** Busy cores between two os.cpus() snapshots: Σ over cores of the non-idle tick fraction. */
export function cpuBusy(a, b) {
  let busy = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const ta = a[i].times, tb = b[i].times;
    const total = Object.keys(tb).reduce((s, k) => s + (tb[k] - (ta[k] ?? 0)), 0);
    if (total > 0) busy += 1 - (tb.idle - ta.idle) / total;
  }
  return busy;
}

/** §3.6.6 use 1. Swap *used* never blocks; the available-memory floor needs gate-peak RSS (L2). */
export function memoryOverloaded(s, { swapMax = 1000 } = {}) {
  return s.pressure === "warn" || s.pressure === "critical" || (s.swapPagesS != null && s.swapPagesS > swapMax);
}

/** Full probe: CPU ticks, memory snapshot, loadavg (logged only). */
export function probe(opts = {}) {
  return { t: (opts.now ?? Date.now)(), cpus: cpus().map((c) => ({ times: { ...c.times } })), mem: readMemRaw(opts), load5: loadavg()[1] };
}

/** Readings over the window between two probes. */
export function between(a, b) {
  const m = b.mem.supported ? memSample(a.mem.supported ? a.mem : null, b.mem) : null;
  return { busyCores: cpuBusy(a.cpus, b.cpus), swapPagesS: m?.swapPagesS ?? null, pressure: m?.pressure ?? null,
    availMB: m?.availMB ?? null, swapUsedMB: m?.swapUsedMB ?? null, swapInMBs: m?.swapInMBs ?? null, swapOutMBs: m?.swapOutMBs ?? null,
    load5: b.load5, windowMs: b.t - a.t };
}
