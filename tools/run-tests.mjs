#!/usr/bin/env node
// `npm test` entry. With no arguments: typecheck, then the full gate (the
// same file set `test:gate` runs) and the deferred UI e2e smoke file.
// With path/glob arguments (`npm test -- tests/gate/foo.test.ts`): run ONLY
// those files under `node --test` (no typecheck, no e2e smoke) -- npm used to
// append the arguments to the last `node --test` in the `&&` chain, so the full
// gate still ran. Flags starting with `-` are passed through to `node --test`.
//
// Verdict (spec-test-speed §3.6.1, L1): every node --test stage also writes outcomes.jsonl
// (tools/test/outcome-reporter.mjs). Failed top-level tests whose every failing leaf is a
// structured timeout class are rerun once, serially, after all stages; a test is load-flaky only
// if that rerun shows it passing. Exit 0 iff no real failures. The final block printed last
// (`run-tests: REAL FAILURES …` + `report: <json>`) is the authoritative summary.
// Env: HBC2JS_RERUN=off (no rerun), HBC2JS_RERUN_MAX (5), HBC2JS_RERUN_WALL_MS (20 min),
// HBC2JS_STATE_DIR, HBC2JS_RUN_TESTS_FILES (comma/newline list replacing the gate globs).
// Admission (§3.6.4, L4, tools/test/admit.mjs): before the gate stage and before the rerun phase,
// wait while the machine is overloaded (busy cores / swap rate / memory pressure; loadavg only
// logged), at most HBC2JS_ADMIT_MAX_WAIT (15 min), then start with reduced --test-concurrency.
// HBC2JS_ADMIT=off (default under CI) disables; HBC2JS_SLOTS_FILE (default ~/hbc2js/wt/slots.json)
// is read when fresh; <state>/admission/<pid>.json is published while running.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, homedir, loadavg } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runGuarded } from "./test/run-guarded.mjs";
import { admit, admitConfig, describe, makeReader, pruneStaleAdmissions, readSlots, writeAdmissionState } from "./test/admit.mjs";
import { between, probe } from "./test/mem.mjs";
import { addCalibSamples, calibSample, capFromEnv, hostKey, isQuietSample, median, quietOf, readCalib, readSamples, sampleLine, writeCalib } from "./test/calib.mjs";
import { baselinesPath, budgetsOn, ceilMsFromEnv, peakRss, readBaselines, readJsonl, runQualifies, updateBaselines, writeBaselines } from "./test/budgets.mjs";
import { classify, exactTitlePattern, parseJsonl, planRerun, rerunPassed } from "./test/rerun-verdict.mjs";

// Hang guards: --test-timeout is the last-resort ceiling (L2: HBC2JS_TEST_TIMEOUT_CEIL, 1800 s; the
// preload gives each top-level test a load-aware timeout under it; HBC2JS_TEST_BUDGETS=off restores
// the fixed 600 s); the preload gives every sync child_process call a default timeout.
const NODE_FLAGS = ["--import", "./tools/test/preload.mjs", `--test-timeout=${budgetsOn() ? ceilMsFromEnv() : 600000}`];

const GATE_GLOBS = [
  "tests/gate/**/*.test.ts", "tests/artifact/**/*.test.ts", "tests/project/**/*.test.ts",
  "tests/projdb/**/*.test.ts", "tests/secrets/**/*.test.ts", "tests/security/**/*.test.ts",
  "tests/appgen/**/*.test.ts", "tests/mcp/**/*.test.ts", "tests/readability/**/*.test.ts",
  "tests/workers/**/*.test.ts", "tests/ui-core/**/*.test.ts", "tests/ui-server/**/*.test.ts",
  "tests/fuzz/spec-consistency.test.ts", "tests/cli/**/*.test.ts", "tests/agent/**/*.test.ts",
];

// Whole-stage watchdog: each stage runs in its own process group and the group is SIGKILLed
// (failing the run loudly) after this long. HBC2JS_GATE_STAGE_TIMEOUT_MS overrides all (0 disables).
const STAGE_MS = { typecheck: 15 * 60_000, gate: 120 * 60_000, e2e: 30 * 60_000 };
async function run(cmd, args, env, stage, timeoutOverride) {
  const o = process.env.HBC2JS_GATE_STAGE_TIMEOUT_MS;
  const timeoutMs = timeoutOverride ?? (o !== undefined ? Number(o) : STAGE_MS[stage]);
  const r = await runGuarded(cmd, args, { env, timeoutMs, label: `stage "${stage}"` });
  if (r.timedOut) console.error(`run-tests: stage "${stage}" HUNG (> ${timeoutMs} ms) and was killed`);
  return r;
}
const reporters = (outFile) => ["--test-reporter=spec", "--test-reporter-destination=stdout",
  "--test-reporter=./tools/test/outcome-reporter.mjs", `--test-reporter-destination=${outFile}`];

const args = process.argv.slice(2);
const listed = (process.env.HBC2JS_RUN_TESTS_FILES ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
// Test hook: print the plan instead of running it.
const dry = process.env.HBC2JS_RUN_TESTS_DRY === "1";
const plan = args.length > 0 || listed.length > 0
  ? [[process.execPath, [...NODE_FLAGS, "--test", ...(args.length > 0 ? args : listed)], { HBC2JS_E2E_DEFER: "1" }, "gate"]]
  : [
      ["npm", ["run", "typecheck"], {}, "typecheck"],
      [process.execPath, [...NODE_FLAGS, "--test", ...GATE_GLOBS], { HBC2JS_E2E_DEFER: "1" }, "gate"],
      [process.execPath, [...NODE_FLAGS, "--test", "tests/gate/ui/e2e-smoke.test.ts"], {}, "e2e"],
    ];
if (dry) {
  for (const [cmd, a] of plan) console.log([cmd === process.execPath ? "node" : cmd, ...a].join(" "));
  process.exit(0);
}

const stateDir = process.env.HBC2JS_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "hbc2js");
const git = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 10_000 });
const sha = git.status === 0 ? git.stdout.trim() : "nosha";
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
const runId = `${sha.slice(0, 12)}-${stamp}-${process.pid}`;
const runDir = join(stateDir, "runs", runId);
const t0 = Date.now();
// Keep the newest 20 run dirs (raw outcomes); the reports in gate-reports/ are kept.
try {
  const runsRoot = join(stateDir, "runs");
  const old = readdirSync(runsRoot).map((n) => ({ n, m: statSync(join(runsRoot, n)).mtimeMs })).sort((a, b) => b.m - a.m).slice(19);
  for (const { n } of old) rmSync(join(runsRoot, n), { recursive: true, force: true });
} catch { /* first run */ }
const loadSamples = [{ at: "start", loadavg: loadavg() }];
// Admission (L4). Readings come from probes (os.cpus ticks + mem.mjs), a fresh slots.json, or
// HBC2JS_ADMIT_FAKE (test hook: a JSON reading).
const probe0 = probe();
const slotsPath = process.env.HBC2JS_SLOTS_FILE || join(homedir(), "hbc2js", "wt", "slots.json");
const slots0 = readSlots(slotsPath);
const admitCfg = admitConfig({ env: process.env, cores: cpus().length, slots: slots0?.fresh ? slots0.data : null });
const admitFake = process.env.HBC2JS_ADMIT_FAKE ? JSON.parse(process.env.HBC2JS_ADMIT_FAKE) : null;
const baseRead = makeReader({ first: probe0, slotsPath, fake: admitFake, sampleMs: Number(process.env.HBC2JS_ADMIT_SAMPLE_MS || 3000) });

// Calibration slowdown ŝ (L2, tools/test/calib.mjs): one sample now (gate start), then the sampler
// child appends one to <run>/slowdown.jsonl every HBC2JS_SAMPLE_MS (20 s). calibQuiet is per host in
// <state>/calib.json (HBC2JS_CALIB_QUIET overrides); only quiet samples are added to it.
const host = hostKey();
const envQuiet = Number(process.env.HBC2JS_CALIB_QUIET);
const calibQuiet = Number.isFinite(envQuiet) && envQuiet > 0 ? envQuiet : quietOf(readCalib(stateDir), host);
const cap = capFromEnv();
const slowFile = join(runDir, "slowdown.jsonl");
mkdirSync(runDir, { recursive: true });
let lastProbe = probe0;
function takeSample() {
  const calibMs = calibSample();
  const cur = probe();
  const line = sampleLine({ t: Date.now(), calibMs, calibQuiet, reading: between(lastProbe, cur), cap });
  lastProbe = cur;
  appendFileSync(slowFile, JSON.stringify(line) + "\n");
  return line;
}
let lastS = takeSample();
const readLoad = async () => {
  const r = await baseRead();
  if (!admitFake) { // fake readings (test hook) keep their own slowdown
    if (Date.now() - lastS.t > 20_000) lastS = takeSample();
    r.slowdown = lastS["ŝ"];
  }
  return r;
};
const sampler = spawn(process.execPath, [fileURLToPath(new URL("./test/calib.mjs", import.meta.url)), "--sampler", slowFile,
  "--interval", String(Number(process.env.HBC2JS_SAMPLE_MS || 20_000)), "--parent", String(process.pid)],
  { stdio: "ignore", env: { ...process.env, HBC2JS_CALIB_QUIET: calibQuiet == null ? "" : String(calibQuiet) } });
sampler.unref();
process.on("exit", () => { try { sampler.kill(); } catch { /* gone */ } });
const preloadAbs = fileURLToPath(new URL("./test/preload.mjs", import.meta.url));
const baselineFile = baselinesPath(stateDir, host);
/** Env for node test processes: ŝ, calibQuiet, baselines, and the preload in every node descendant. */
const l2Env = () => ({ HBC2JS_SLOWDOWN_FILE: slowFile, HBC2JS_CALIB_QUIET: calibQuiet == null ? "" : String(calibQuiet), HBC2JS_BASELINES_FILE: baselineFile,
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : ""}--import ${JSON.stringify(preloadAbs)}` });
const admission = { config: admitCfg, gate: null, rerun: null };
const admissionDir = join(stateDir, "admission");
let admState = null;
function publishState(state, r) {
  if (admState?.state !== state) admState = { state, since: new Date().toISOString() };
  if (!admState.pruned) { pruneStaleAdmissions(admissionDir); admState.pruned = true; }
  const file = writeAdmissionState(admissionDir, { state, since: admState.since, busyCores: r.busyCores, swapPagesS: r.swapPagesS,
    load5: r.load5 ?? loadavg()[1], "ŝ": r.slowdown ?? null, worktree: process.cwd() });
  if (!admState.hooked) { process.on("exit", () => rmSync(file, { force: true })); admState.hooked = true; }
}
const sampleOf = (at, r) => ({ at, loadavg: loadavg(), busyCores: r?.busyCores ?? null, swapPagesS: r?.swapPagesS ?? null, pressure: r?.pressure ?? null,
  availMB: r?.availMB ?? null, swapUsedMB: r?.swapUsedMB ?? null, windowMs: r?.windowMs ?? null, ...(r?.slots ? { slots: r.slots } : {}) });
async function admitStage(mode, L) {
  const rec = await admit({ mode, cfg: admitCfg, read: readLoad, L, onState: publishState });
  if (rec.decision === "off") {
    if (/unsupported platform/.test(rec.why)) console.log(`admission: off (${rec.why})`);
    return rec;
  }
  loadSamples.push(sampleOf(`${mode}-admission`, rec.reading));
  const why = rec.reasons.length ? ` (${rec.reasons.join("+")})` : "";
  const workers = rec.Lprime != null ? `, workers ${L} → ${rec.Lprime}, heavy ${rec.Hprime}` : "";
  console.log(`admission: ${rec.decision}${why}${mode === "rerun" ? " [rerun]" : ""}, waited ${rec.waitedS} s, ${describe(rec.reading, admitCfg)}${workers}`);
  return rec;
}
const stages = [];
const groups = []; // all failures, each {stage, …classify() group, attempts}
const rerunMode = process.env.HBC2JS_RERUN === "off" ? "off" : "on";
const rerunMax = Number(process.env.HBC2JS_RERUN_MAX || 5);
const rerunWallMs = Number(process.env.HBC2JS_RERUN_WALL_MS || 20 * 60_000);
const readOutcomes = (dir) => parseJsonl(existsSync(join(dir, "outcomes.jsonl")) ? readFileSync(join(dir, "outcomes.jsonl"), "utf8") : "");
const readTimeouts = (dir) => parseJsonl(existsSync(join(dir, "child-timeouts.jsonl")) ? readFileSync(join(dir, "child-timeouts.jsonl"), "utf8") : "");

for (const [cmd, a, env, stage] of plan) {
  const dir = join(runDir, stage);
  mkdirSync(dir, { recursive: true });
  const isNodeTest = cmd === process.execPath;
  let pre = [];
  if (stage === "gate") {
    const given = a.find((x) => x.startsWith("--test-concurrency="));
    const L = given ? Number(given.split("=")[1]) : Math.max(1, availableParallelism() - 1);
    admission.gate = await admitStage("gate", L);
    if (admission.gate.Lprime != null && !given) pre = [`--test-concurrency=${admission.gate.Lprime}`];
  }
  const fullArgs = isNodeTest ? [...a.slice(0, NODE_FLAGS.length), ...pre, ...reporters(join(dir, "outcomes.jsonl")), ...a.slice(NODE_FLAGS.length)] : a;
  const stageEnv = { ...env, ...(isNodeTest ? l2Env() : {}), HBC2JS_RUN_DIR: dir, HBC2JS_RERUN: "0" };
  const st = Date.now();
  const r = await run(cmd, fullArgs, stageEnv, stage);
  stages.push({ stage, args: fullArgs, status: r.status, timedOut: r.timedOut, wallMs: Date.now() - st });
  const found = isNodeTest ? classify(readOutcomes(dir), readTimeouts(dir)) : [];
  for (const g of found) groups.push({ stage, env, ...g, attempts: [{ durationMs: g.durationMs, leaves: g.leaves }] });
  if (r.status !== 0 && (r.timedOut || found.length === 0)) {
    groups.push({ stage, env, file: null, title: r.timedOut ? `stage ${stage} hung` : `stage ${stage} exited ${r.status}`,
      eligible: false, classes: [r.timedOut ? "stage-hung" : "stage-exit"], leaves: [], attempts: [] });
  }
  // A real failure stops the run as before; a stage whose failures are all eligible continues.
  if (r.status !== 0 && groups.some((g) => !g.eligible)) break;
}

// Rerun phase: after every stage has finished.
const { toRerun, overloaded } = planRerun(groups, { max: rerunMax, mode: rerunMode });
if (overloaded) console.log(`run-tests: machine overloaded: ${groups.filter((g) => g.eligible).length} timeout failures, not rerun`);
const ran = [];
if (toRerun.length > 0) {
  admission.rerun = await admitStage("rerun", 1);
  console.log(`\nrun-tests: rerunning ${toRerun.length} timeout-only failure(s) serially (HBC2JS_RERUN=off disables)`);
  const deadline = Date.now() + rerunWallMs;
  const byFile = new Map();
  for (const g of toRerun) {
    const k = `${g.stage}\0${resolve(g.file)}`;
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(g);
  }
  let n = 0;
  for (const gs of byFile.values()) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const dir = join(runDir, `rerun-${n++}`);
    mkdirSync(dir, { recursive: true });
    const file = relative(process.cwd(), resolve(gs[0].file));
    const rArgs = [...NODE_FLAGS, ...reporters(join(dir, "outcomes.jsonl")), "--test", "--test-concurrency=1",
      ...gs.map((g) => `--test-name-pattern=${exactTitlePattern(g.title)}`), file];
    await run(process.execPath, rArgs, { ...gs[0].env, ...l2Env(), HBC2JS_RUN_DIR: dir, HBC2JS_RERUN: "1" }, "rerun", left);
    const outcomes = readOutcomes(dir);
    for (const g of gs) {
      ran.push(g.title);
      const top = outcomes.find((o) => o.path.length === 1 && o.path[0] === g.title && resolve(o.file ?? "") === resolve(g.file));
      g.attempts.push({ durationMs: top?.durationMs ?? null, status: top?.status ?? "not-run", leaves: classify(outcomes, readTimeouts(dir)).filter((x) => x.title === g.title).flatMap((x) => x.leaves) });
      if (rerunPassed(g, outcomes)) g.loadFlaky = true;
    }
  }
}

// Verdict and report.
const real = groups.filter((g) => !g.loadFlaky);
const flaky = groups.filter((g) => g.loadFlaky);
const exitStatus = real.length === 0 ? 0 : (stages.find((s) => s.status !== 0)?.status || 1);
// End sample: busy cores / swap rate averaged over the whole run.
loadSamples.push(sampleOf("end", between(probe0, probe())));
const admissionWaitedS = (admission.gate?.waitedS ?? 0) + (admission.rerun?.waitedS ?? 0);
const rel = (f) => (f ? relative(process.cwd(), resolve(f)) : "(stage)");
const secs = (ms) => (ms == null ? "?" : (ms / 1000).toFixed(1));
// L2: ŝ over the run, calibQuiet update (quiet samples only), baselines, per-test peak RSS.
try { sampler.kill(); } catch { /* gone */ }
takeSample(); // end sample: every run has at least a start and an end ŝ
const samples = readSamples(slowFile);
const sVals = samples.map((x) => x["ŝ"]).filter((x) => typeof x === "number");
const maxS = sVals.length ? Math.max(...sVals) : null;
const runCalibMs = median(samples.map((x) => x.calibMs));
const quietNew = samples.filter((x) => isQuietSample(x, { target: admitCfg.target, swapMax: admitCfg.swapMax })).map((x) => ({ t: x.t, ms: x.calibMs, source: "run" }));
if (quietNew.length) { try { writeCalib(stateDir, addCalibSamples(readCalib(stateDir), host, quietNew)); } catch { /* best effort */ } }
const stageDirs = [...stages.map((st) => st.stage), ...readdirSync(runDir).filter((d) => d.startsWith("rerun-"))].map((d) => join(runDir, d));
const rssRows = peakRss(stageDirs.flatMap((d) => readJsonl(join(d, "rss.jsonl"))));
const perfSkips = stageDirs.reduce((n, d) => n + readJsonl(join(d, "perf-skips.jsonl")).length, 0);
const qualifies = budgetsOn() && runQualifies({ maxS, acceptance: !!process.env.HBC2JS_LOAD_ACCEPTANCE, seeded: calibQuiet != null });
const passedTop = stages.filter((st) => st.stage === "gate" || st.stage === "e2e").flatMap((st) => readOutcomes(join(runDir, st.stage)))
  .filter((o) => o.path?.length === 1 && o.status === "pass" && o.file).map((o) => ({ file: rel(o.file), title: o.path[0], durationMs: o.durationMs }));
try { writeBaselines(baselineFile, updateBaselines(readBaselines(baselineFile), { tests: passedTop, calibMs: runCalibMs, qualifies, rss: rssRows })); } catch { /* best effort */ }
const rssOf = (g) => rssRows.find((x) => g.file && x.file === rel(g.file) && x.title === g.title)?.peakRssMB ?? null;
const sFmt = (v) => (v == null ? "n/a" : v.toFixed(2));
const slowdownReport = { calib: calibQuiet == null ? "unseeded" : "seeded", host, calibQuietMs: calibQuiet, cap, samples: samples.length,
  max: maxS, median: median(sVals), last: sVals[sVals.length - 1] ?? null, runCalibMs, quietSamplesAdded: quietNew.length, baselinesUpdated: qualifies, file: slowFile };
const reportDir = join(stateDir, "gate-reports");
mkdirSync(reportDir, { recursive: true });
const reportPath = join(reportDir, `${sha.slice(0, 12)}-${stamp}-${process.pid}.json`);
const report = {
  version: 1, sha, runId, runDir, argv: args, startedAt: new Date(t0).toISOString(), wallMs: Date.now() - t0, exitStatus,
  summary: { real: real.length, loadFlaky: flaky.length, perfSkippedUnderLoad: perfSkips, admissionWaitedS, maxSlowdown: maxS },
  overloaded, rerun: { mode: rerunMode, max: rerunMax, wallMs: rerunWallMs, ran },
  stages,
  failures: groups.map(({ env: _env, leaves: _leaves, durationMs: _d, eligible, loadFlaky, ...g }) => ({ ...g, file: g.file ? rel(g.file) : null, eligible, verdict: loadFlaky ? "load-flaky" : "real", peakRssMB: rssOf(g) })),
  load: loadSamples, slowdown: slowdownReport, rss: { tests: rssRows.length, top: rssRows.slice(0, 20) }, pools: null, admission, // L3: pools
};
writeFileSync(reportPath, JSON.stringify(report, null, 1));
console.log(`\nrun-tests: REAL FAILURES ${real.length} · load-flaky ${flaky.length} · perf-skipped-under-load ${perfSkips} · admission waited ${admissionWaitedS} s · ŝ max ${sFmt(maxS)} (calib ${slowdownReport.calib}) · top RSS ${rssRows[0] ? `${rssRows[0].peakRssMB} MB ${rel(rssRows[0].file)} › ${rssRows[0].title}` : "n/a"}`);
for (const g of flaky) console.log(`  load-flaky: ${rel(g.file)} › ${g.title} (${g.classes.join(", ")}; ${secs(g.attempts[0]?.durationMs)} s → rerun ${secs(g.attempts[1]?.durationMs)} s; run ŝ max ${sFmt(maxS)})`);
for (const g of real) console.log(`  real: ${rel(g.file)} › ${g.title} (${g.classes.join(", ")})`);
console.log(`report: ${reportPath}`);
process.exit(exitStatus);
