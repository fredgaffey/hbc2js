// spec-test-speed §3.6.4 (L4) T-admit-1..2, T-mem-2: gate admission by busy cores and swap rate
// (loadavg only logged), with injected readers, a fake clock and a fake sleep. The last test runs
// tools/run-tests.mjs end to end on a fixture with a fake overloaded reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";

type Reading = { busyCores: number; swapPagesS: number; pressure: string; slowdown: number | null; load5?: number; availMB?: number };
type Cfg = { enabled: boolean; why: string; target: number; busyMax: number; swapMax: number; maxWaitMs: number; rerunMaxWaitMs: number; pollMs: number };
type Rec = { mode: string; decision: string; reasons: string[]; waitedS: number; L: number | null; Lprime: number | null; Hprime: number | null; Lmem: number | null; reading: Reading | null };
const root = repoRoot();
const ad = (await import(pathToFileURL(join(root, "tools", "test", "admit.mjs")).href)) as {
  admitConfig(o: { env: Record<string, string | undefined>; platform: string; cores: number; slots?: { target_busy_cores?: number } | null }): Cfg;
  judge(r: Reading, c: Cfg, o?: { strict?: boolean }): { overloaded: boolean; reasons: string[] };
  reducedWorkers(o: { L: number; busyCores: number; target: number; Lmem: number }): number;
  memWorkerCap(o: { availMB: number; reserveMB: number; H?: number }): number;
  readSlots(p: string, now?: number): { fresh: boolean; ageMs: number; data: Record<string, unknown> } | null;
  admit(o: { mode: string; cfg: Cfg; read: () => Promise<Reading>; sleep?: (ms: number) => Promise<void>; now?: () => number; log?: (s: string) => void; L?: number; reserveMB?: number; onState?: (s: string, r: Reading) => void }): Promise<Rec>;
  writeAdmissionState(dir: string, info: Record<string, unknown>, o?: { pid?: number; start?: string | null }): string;
  isStaleAdmission(file: string, o?: { procStart?: (pid: number) => string | null }): boolean;
};

const cfg = ad.admitConfig({ env: {}, platform: "darwin", cores: 10 });
const R = (busyCores: number, swapPagesS = 0, slowdown: number | null = 2, pressure = "normal", load5 = 4): Reading => ({ busyCores, swapPagesS, pressure, slowdown, load5, availMB: 20000 });

test("config: darwin target 8 / busy max min(10, 0.9 × cores) / swap 1000 / 15 min; off by HBC2JS_ADMIT=off and under CI", () => {
  assert.equal(cfg.enabled, true);
  assert.deepEqual([cfg.target, cfg.busyMax, cfg.swapMax, cfg.maxWaitMs, cfg.rerunMaxWaitMs, cfg.pollMs], [8, 9, 1000, 15 * 60_000, 10 * 60_000, 15_000]);
  assert.equal(ad.admitConfig({ env: { HBC2JS_ADMIT: "off" }, platform: "darwin", cores: 10 }).enabled, false);
  assert.equal(ad.admitConfig({ env: { CI: "1" }, platform: "linux", cores: 4 }).enabled, false);
  assert.equal(ad.admitConfig({ env: { CI: "1", HBC2JS_ADMIT: "on" }, platform: "linux", cores: 4 }).enabled, true);
  const aix = ad.admitConfig({ env: {}, platform: "aix", cores: 4 });
  assert.equal(aix.enabled, false);
  assert.match(aix.why, /unsupported platform aix/);
  const lin = ad.admitConfig({ env: { HBC2JS_ADMIT_MAX_WAIT: "120000" }, platform: "linux", cores: 20 });
  assert.equal(lin.busyMax, 18); // 0.9 × cores elsewhere
  assert.equal(ad.admitConfig({ env: {}, platform: "darwin", cores: 16 }).busyMax, 10);
  assert.equal(ad.admitConfig({ env: { HBC2JS_ADMIT_MAX_WAIT: "0" }, platform: "darwin", cores: 10 }).maxWaitMs, 0);
  assert.equal(lin.maxWaitMs, 120000);
  assert.equal(ad.admitConfig({ env: {}, platform: "darwin", cores: 10, slots: { target_busy_cores: 6 } }).target, 6);
});

test("T-admit-1: busy 10.5/8 with ŝ 2 waits; ŝ 1.1 admits (niced background); load5 50 never blocks; swap 1500 waits", () => {
  assert.deepEqual(ad.judge(R(10.5, 0, 2), cfg), { overloaded: true, reasons: ["cpu"] });
  assert.deepEqual(ad.judge(R(10.5, 0, 1.1), cfg), { overloaded: false, reasons: [] });
  assert.deepEqual(ad.judge(R(3, 0, 2, "normal", 50), cfg), { overloaded: false, reasons: [] });
  assert.deepEqual(ad.judge(R(3, 1500), cfg), { overloaded: true, reasons: ["memory"] });
  assert.deepEqual(ad.judge(R(11, 1500), cfg), { overloaded: true, reasons: ["cpu", "memory"] });
  // No calibration yet (L2): ŝ unknown counts as slow, busy cores alone decide.
  assert.equal(ad.judge(R(10.5, 0, null), cfg).overloaded, true);
});

test("T-mem-2: few busy cores with pressure warn waits; 20 GB swap used at rate 0 is admitted", () => {
  assert.deepEqual(ad.judge(R(2, 0, 1, "warn"), cfg), { overloaded: true, reasons: ["memory"] });
  assert.deepEqual(ad.judge({ ...R(2, 0, 1), availMB: 20000 }, cfg), { overloaded: false, reasons: [] });
});

test("rerun threshold is stricter: busy ≤ target or ŝ ≤ 1.5, and swap < 1000 with pressure normal", () => {
  assert.equal(ad.judge(R(9, 0, 2), cfg, { strict: true }).overloaded, true);
  assert.equal(ad.judge(R(9, 0, 1.4), cfg, { strict: true }).overloaded, false);
  assert.equal(ad.judge(R(8, 0, 3), cfg, { strict: true }).overloaded, false);
  assert.deepEqual(ad.judge(R(2, 0, 1, "warn"), cfg, { strict: true }).reasons, ["memory"]);
});

test("reduced workers: L' = max(2, min(L − ceil(busy − target), L_mem)), never above L", () => {
  assert.equal(ad.reducedWorkers({ L: 9, busyCores: 10.5, target: 8, Lmem: 20 }), 6);
  assert.equal(ad.reducedWorkers({ L: 9, busyCores: 30, target: 8, Lmem: 20 }), 2);
  assert.equal(ad.reducedWorkers({ L: 9, busyCores: 2, target: 8, Lmem: 4 }), 4);
  assert.equal(ad.reducedWorkers({ L: 9, busyCores: 2, target: 8, Lmem: 50 }), 9);
  // L_mem = max(2, floor((avail − reserve − H × 4 GB) / 600 MB))
  assert.equal(ad.memWorkerCap({ availMB: 10000, reserveMB: 4096, H: 1 }), 3);
  assert.equal(ad.memWorkerCap({ availMB: 1000, reserveMB: 4096, H: 1 }), 2);
});

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

test("T-admit-1: admit() waits while overloaded, polls every 15 s, logs once a minute, then admits", async () => {
  const c = clock();
  const seq = [R(11), R(11), R(11), R(11), R(11), R(3)];
  const lines: string[] = [];
  const states: string[] = [];
  const rec = await ad.admit({ mode: "gate", cfg, read: async () => seq.shift() ?? R(3), ...c, log: (s) => lines.push(s), L: 9, onState: (s) => states.push(s) });
  assert.equal(rec.decision, "admitted");
  assert.equal(rec.waitedS, 75);
  assert.equal(rec.Lprime, null);
  assert.equal(lines.filter((l) => l.startsWith("admission: waiting")).length, 2);
  assert.match(lines[0]!, /^admission: waiting, busy 11\.0\/8 cores, swap 0 pages\/s, ŝ 2\.0, load5 4\.0, 0 min/);
  assert.deepEqual([states[0], states.at(-1)], ["waiting", "running"]);
});

test("T-admit-1 / T-mem-2: max wait passes → starts reduced with L', H' = 1 and the reason", async () => {
  const c = clock();
  const cpu = await ad.admit({ mode: "gate", cfg: { ...cfg, maxWaitMs: 60_000 }, read: async () => R(10.5), ...c, log: () => {}, L: 9, reserveMB: 4096 });
  assert.equal(cpu.decision, "admitted-under-load");
  assert.deepEqual(cpu.reasons, ["cpu"]);
  assert.equal(cpu.waitedS, 60);
  assert.equal(cpu.Lprime, 6);
  assert.equal(cpu.Hprime, 1);
  const c2 = clock();
  const m = await ad.admit({ mode: "gate", cfg: { ...cfg, maxWaitMs: 30_000 }, read: async () => ({ ...R(2, 1500), availMB: 8000 }), ...c2, log: () => {}, L: 9, reserveMB: 4096 });
  assert.deepEqual(m.reasons, ["memory"]);
  assert.ok(m.Lprime! <= m.Lmem!, JSON.stringify(m));
  assert.equal(m.Lmem, 2);
});

test("T-admit-1: disabled config → no wait, decision off, no reading taken", async () => {
  let reads = 0;
  const rec = await ad.admit({ mode: "gate", cfg: ad.admitConfig({ env: { CI: "true" }, platform: "darwin", cores: 10 }), read: async () => { reads++; return R(50); }, L: 9 });
  assert.equal(rec.decision, "off");
  assert.equal(rec.waitedS, 0);
  assert.equal(reads, 0);
});

test("T-admit-2: slots.json is used only when fresh (< 10 min)", () => {
  const d = mkdtempSync(join(tmpdir(), "hbc2js-slots-"));
  try {
    const p = join(d, "slots.json");
    writeFileSync(p, JSON.stringify({ mode: "run", compute_launch_ok_now: false, busy_cores: 8.8, swap_pages_s: 221, written_at: "2026-12-14T10:18+11:00" }));
    const at = Date.parse("2026-12-14T10:18+11:00");
    assert.equal(ad.readSlots(p, at + 9 * 60_000)!.fresh, true);
    assert.equal(ad.readSlots(p, at + 11 * 60_000)!.fresh, false);
    assert.equal(ad.readSlots(join(d, "missing.json"), at), null);
    writeFileSync(p, "{not json");
    assert.equal(ad.readSlots(p, at), null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("T-admit-2: admission/<pid>.json: live pid with same start is current; dead pid or reused pid is stale", () => {
  const d = mkdtempSync(join(tmpdir(), "hbc2js-adm-"));
  try {
    const mine = ad.writeAdmissionState(d, { state: "waiting" });
    assert.equal(JSON.parse(readFileSync(mine, "utf8")).state, "waiting");
    assert.equal(ad.isStaleAdmission(mine), false);
    assert.equal(ad.isStaleAdmission(mine, { procStart: () => "Thu Jan  1 00:00:00 1970" }), true);
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
    const f = ad.writeAdmissionState(d, { state: "running" }, { pid: dead, start: "x" });
    assert.equal(ad.isStaleAdmission(f), true);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("run-tests.mjs: admission block in the report; reduced start; state file removed on exit", () => {
  const state = mkdtempSync(join(tmpdir(), "hbc2js-admit-run-"));
  const base = { ...process.env };
  delete base["NODE_TEST_CONTEXT"];
  delete base["CI"];
  // Pin every host-dependent input: the gate threshold (default 0.9 x cpus() differs per host and OS), the target,
  // the memory reserve, and anything a gate job inherits that changes L or the pool (HBC2JS_WORKERS, HBC2JS_POOL*).
  for (const k of Object.keys(base)) if (k === "HBC2JS_WORKERS" || k.startsWith("HBC2JS_POOL") || k.startsWith("HBC2JS_ADMIT") || k === "HBC2JS_MEM_RESERVE_MB") delete base[k];
  try {
    const fake = JSON.stringify({ busyCores: 12, swapPagesS: 0, pressure: "normal", slowdown: null, load5: 40, availMB: 30000 });
    const r = spawnSync(process.execPath, [join(root, "tools", "run-tests.mjs"), join("tests", "gate", "tooling", "fixtures", "rerun", "timeout-then-pass.mjs")], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...base, HBC2JS_STATE_DIR: state, HBC2JS_ADMIT: "", HBC2JS_ADMIT_BUSY_MAX: "9", HBC2JS_ADMIT_TARGET: "8", HBC2JS_MEM_RESERVE_MB: "4096", HBC2JS_POOL: "off", HBC2JS_ADMIT_FAKE: fake, HBC2JS_ADMIT_MAX_WAIT: "0", HBC2JS_ADMIT_RERUN_MAX_WAIT: "0", HBC2JS_SLOTS_FILE: join(state, "none.json"), HBC2JS_RUN_DIR: "" },
    });
    const out = `${r.stdout}${r.stderr}`;
    const m = /^report: (.+\.json)$/m.exec(out);
    assert.ok(m, out.slice(-3000));
    const rep = JSON.parse(readFileSync(m[1]!, "utf8"));
    assert.equal(rep.admission.gate.decision, "admitted-under-load");
    assert.deepEqual(rep.admission.gate.reasons, ["cpu"]);
    // L = availableParallelism() - 1 is the one input the env cannot pin (a CPU quota shrinks it): check L' against the formula on the recorded L.
    const g = rep.admission.gate;
    assert.equal(g.L, Math.max(1, availableParallelism() - 1));
    assert.equal(g.Lprime, Math.min(g.L, Math.max(2, Math.min(g.L - Math.ceil(12 - 8), g.Lmem))));
    assert.ok(g.Lprime >= Math.min(2, g.L) && g.Lprime <= g.L);
    assert.ok(rep.stages[0].args.includes(`--test-concurrency=${rep.admission.gate.Lprime}`), JSON.stringify(rep.stages[0]));
    assert.equal(rep.load.find((x: { at: string }) => x.at === "gate-admission").busyCores, 12);
    assert.equal(rep.summary.admissionWaitedS, 0);
    assert.equal(rep.admission.rerun.decision, "admitted-under-load"); // the fixture times out once, so the rerun phase is admitted too
    assert.match(out, /admission: admitted-under-load \(cpu\)/);
    assert.equal(existsSync(join(state, "admission", `${r.pid}.json`)), false);
  } finally { rmSync(state, { recursive: true, force: true }); }
});
