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
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, homedir, loadavg } from "node:os";
import { join, relative, resolve } from "node:path";
import { runGuarded } from "./test/run-guarded.mjs";
import { defaultStateDir, pruneByAge } from "./test/state-dir.mjs";
import { admit, admitConfig, describe, makeReader, pruneStaleAdmissions, readSlots, writeAdmissionState } from "./test/admit.mjs";
import { between, probe } from "./test/mem.mjs";
import { buildRows, chronic, recordFindings } from "./test/findings-record.mjs";
import { classify, exactTitlePattern, parseJsonl, loadEvidence, planRerun, readVerdict, rerunPassed, slotsBusyCores, verdictProblem } from "./test/rerun-verdict.mjs";

// Hang guards: --test-timeout fails any single test after 10 min (slowest legit file ~200s under
// load); the preload gives every sync child_process call a default timeout.
const NODE_FLAGS = ["--import", "./tools/test/preload.mjs", "--test-timeout=600000"];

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

const gitCommon = spawnSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8", timeout: 10_000 });
const stateDir = defaultStateDir({ env: process.env, cwd: process.cwd(), gitCommonDir: gitCommon.status === 0 ? gitCommon.stdout.trim() : null, home: homedir() });
const git = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 10_000 });
const sha = git.status === 0 ? git.stdout.trim() : "nosha";
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
const runId = `${sha.slice(0, 12)}-${stamp}-${process.pid}`;
const runDir = join(stateDir, "runs", runId);
const t0 = Date.now();
// Prune by age, never by count (concurrent gates): run dirs (raw outcomes) after 24 h unless their
// pid is alive, gate reports after 30 days.
pruneByAge(join(stateDir, "runs"), { maxAgeMs: 24 * 3600_000 });
pruneByAge(join(stateDir, "gate-reports"), { maxAgeMs: 30 * 24 * 3600_000 });
// Load evidence (finding 5): a passing rerun is load-flaky only if the failing stage's sampled load
// exceeded the core count. busy_cores from a fresh HBC2JS_SLOTS_FILE (default ~/hbc2js/wt/slots.json,
// a local scheduler's output) when present, else os.loadavg. Sampled at stage start, every 10 s, end.
const cores = cpus().length;
const slotsFile = process.env.HBC2JS_SLOTS_FILE || join(homedir(), "hbc2js", "wt", "slots.json");
function sampleLoad(at) {
  let busyCores = null;
  try { busyCores = slotsBusyCores(readFileSync(slotsFile, "utf8"), statSync(slotsFile).mtimeMs, Date.now()); } catch { /* absent */ }
  return { at, loadavg: loadavg(), busyCores };
}
const loadSamples = [sampleLoad("start")];
// Admission (L4). Readings come from probes (os.cpus ticks + mem.mjs), a fresh slots.json, or
// HBC2JS_ADMIT_FAKE (test hook: a JSON reading).
const probe0 = probe();
const slotsPath = slotsFile;
const slots0 = readSlots(slotsPath);
const admitCfg = admitConfig({ env: process.env, cores: cpus().length, slots: slots0?.fresh ? slots0.data : null });
const readLoad = makeReader({ first: probe0, slotsPath, fake: process.env.HBC2JS_ADMIT_FAKE ? JSON.parse(process.env.HBC2JS_ADMIT_FAKE) : null,
  sampleMs: Number(process.env.HBC2JS_ADMIT_SAMPLE_MS || 3000) });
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
// Fail-closed: {outcomes, end, bad}; see verdictProblem() for when it cannot explain an exit.
const readOutcomes = (dir) => readVerdict(existsSync(join(dir, "outcomes.jsonl")) ? readFileSync(join(dir, "outcomes.jsonl"), "utf8") : "");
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
  const stageEnv = { ...env, HBC2JS_RUN_DIR: dir, HBC2JS_RERUN: "0" };
  const st = Date.now();
  const samples = [sampleLoad("stage-start")];
  const sampler = setInterval(() => samples.push(sampleLoad("stage")), 10_000);
  const r = await run(cmd, fullArgs, stageEnv, stage);
  clearInterval(sampler);
  samples.push(sampleLoad("stage-end"));
  stages.push({ stage, args: fullArgs, status: r.status, timedOut: r.timedOut, wallMs: Date.now() - st, load: loadEvidence(samples, cores), loadSamples: samples });
  const v = isNodeTest ? readOutcomes(dir) : null;
  const found = v ? classify(v.outcomes, readTimeouts(dir)) : [];
  for (const g of found) groups.push({ stage, env, ...g, attempts: [{ durationMs: g.durationMs, leaves: g.leaves }] });
  // A real sentinel whenever the outcomes cannot account for the exit: a hang, a non-zero exit with
  // no failure rows, or an unreliable outcomes file (torn line, missing end line, count mismatch).
  const problem = v && !r.timedOut ? verdictProblem(v, r.status) : null;
  if (problem) {
    groups.push({ stage, env, file: null, title: `stage ${stage} outcomes unreliable: ${problem}`,
      eligible: false, classes: ["verdict-incomplete"], leaves: [], attempts: [] });
  } else if (r.status !== 0 && (r.timedOut || found.length === 0)) {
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
  loadSamples.push(sampleLoad("rerun"));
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
    const rr = await run(process.execPath, rArgs, { ...gs[0].env, HBC2JS_RUN_DIR: dir, HBC2JS_RERUN: "1" }, "rerun", left);
    const rv = readOutcomes(dir);
    const rerunProblem = rr.timedOut ? "rerun hung" : verdictProblem(rv, rr.status);
    const outcomes = rv.outcomes;
    for (const g of gs) {
      ran.push(g.title);
      const tops = outcomes.filter((o) => o.path.length === 1 && o.path[0] === g.title && resolve(o.file ?? "") === resolve(g.file));
      const status = tops.length === 0 ? "not-run" : tops.every((o) => o.status === "pass") ? "pass" : tops.find((o) => o.status !== "pass").status;
      g.attempts.push({ durationMs: tops.length ? Math.max(...tops.map((o) => o.durationMs ?? 0)) : null, status, matches: tops.length,
        problem: rerunProblem, leaves: classify(outcomes, readTimeouts(dir)).filter((x) => x.title === g.title).flatMap((x) => x.leaves) });
      if (!rerunProblem && rerunPassed(g, outcomes)) {
        const ev = stages.find((x) => x.stage === g.stage)?.load ?? loadEvidence([], cores);
        g.loadEvidence = ev;
        if (ev.loaded) g.loadFlaky = true; else g.unexplained = true;
      }
    }
  }
}

// Verdict and report.
const real = groups.filter((g) => !g.loadFlaky);
const flaky = groups.filter((g) => g.loadFlaky);
const exitStatus = real.length === 0 ? 0 : (stages.find((s) => s.status !== 0)?.status || 1);
loadSamples.push(sampleLoad("end"));
// End sample: busy cores / swap rate averaged over the whole run.
loadSamples.push(sampleOf("end-average", between(probe0, probe())));
const admissionWaitedS = (admission.gate?.waitedS ?? 0) + (admission.rerun?.waitedS ?? 0);
const rel = (f) => (f ? relative(process.cwd(), resolve(f)) : "(stage)");
const secs = (ms) => (ms == null ? "?" : (ms / 1000).toFixed(1));
const reportDir = join(stateDir, "gate-reports");
mkdirSync(reportDir, { recursive: true });
const reportPath = join(reportDir, `${sha.slice(0, 12)}-${stamp}-${process.pid}.json`);
const report = {
  version: 1, sha, runId, runDir, argv: args, startedAt: new Date(t0).toISOString(), wallMs: Date.now() - t0, exitStatus,
  summary: { real: real.length, loadFlaky: flaky.length, perfSkippedUnderLoad: 0, admissionWaitedS },
  overloaded, rerun: { mode: rerunMode, max: rerunMax, wallMs: rerunWallMs, ran },
  stages,
  failures: groups.map(({ env: _env, leaves: _leaves, durationMs: _d, eligible, loadFlaky, unexplained, ...g }) => ({ ...g, file: g.file ? rel(g.file) : null, eligible,
    verdict: loadFlaky ? "load-flaky" : unexplained ? "rerun-passed-unexplained" : "real",
    rerunRatio: g.attempts?.[1]?.durationMs && g.attempts[0]?.durationMs ? +(g.attempts[1].durationMs / g.attempts[0].durationMs).toFixed(3) : null })),
  cores, slotsFile, load: loadSamples, slowdown: null, pools: null, admission, // L2 / L3
};
writeFileSync(reportPath, JSON.stringify(report, null, 1));
console.log(`\nrun-tests: REAL FAILURES ${real.length} · load-flaky ${flaky.length} · perf-skipped-under-load 0 · admission waited ${admissionWaitedS} s`);
for (const g of flaky) console.log(`  load-flaky: ${rel(g.file)} › ${g.title} (${g.classes.join(", ")}; ${secs(g.attempts[0]?.durationMs)} s → rerun ${secs(g.attempts[1]?.durationMs)} s; slowdown n/a)`);
const why = (g) => (g.unexplained ? `; rerun passed, no load evidence: ${g.loadEvidence.signal} ${g.loadEvidence.peak ?? "n/a"} <= ${g.loadEvidence.cores} cores` : "");
for (const g of real) console.log(`  real: ${rel(g.file)} › ${g.title} (${g.classes.join(", ")}${why(g)})`);
// L5 (§3.6.5): record load-flaky / rerun-unexplained rows, only into the shared HBC2JS_FINDINGS_DB.
const findingsDb = process.env.HBC2JS_FINDINGS_DB || undefined;
const rows = buildRows(report);
const rec = recordFindings(findingsDb, rows);
if (!findingsDb) console.log("findings: not recorded (HBC2JS_FINDINGS_DB unset)");
else if (rec.error) console.log(`findings: DB error, not recorded (${rec.error})`);
else if (rows.length > 0) console.log(`findings: recorded ${rec.recorded} infra row(s) in ${findingsDb}`);
for (const c of chronic(findingsDb)) console.log(`CHRONIC load-flaky: ${c.cluster} (n=${c.n}, ${c.shas} commits)`);
console.log(`report: ${reportPath}`);
process.exit(exitStatus);
