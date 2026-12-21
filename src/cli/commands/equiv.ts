// cli-heads: equiv
import { existsSync, readFileSync, statSync } from "node:fs";
import { parseEpoch } from "../../harness/boot-host/clock.ts";
import { join } from "node:path";
import { parseHbc } from "../../parse/module.ts";
import { runProgram } from "../../harness/runner.ts";
import type { RunOptions } from "../../harness/runner.ts";
import { compareTraces, TRACE_VERDICT } from "../../harness/compare.ts";
import { hbcVsJsUnderHermes } from "../../harness/hbc-equiv.ts";
import { overrideFor } from "../../harness/native-manifest.ts";
import { planHost } from "../../harness/boot-host/index.ts";
import { DEFAULT_FIRST_NATIVE, acquireBootSource, bootTrace, compareBootTraces, equivBootTraceOptions } from "../../harness/boot-equiv.ts";
import { normaliseModule, diffNormalised } from "../../harness/roundtrip.ts";
import { VERDICT } from "../../harness/ladder.ts";
import { enableProgress } from "../../util/progress.ts";
import { USAGE } from "../usage.ts";

// ---------------------------------------------------------------------------
// `hbc2js equiv` — docs/specs/06-harness.md §8 (additive; folded into the main
// CLI rather than a separate `hbc2js-equiv` binary per this milestone's task
// boundary).
// ---------------------------------------------------------------------------

interface EquivArgs {
  readonly help: boolean;
  readonly hbc: boolean;
  readonly boot: boolean;
  readonly json: boolean;
  readonly timeout: number;
  readonly seed: number;
  readonly epochMs: number | undefined;
  readonly fuzz: number;
  readonly relax: readonly string[];
  readonly firstNative: number;
  readonly vm: string | undefined;
  readonly phase: string;
  readonly horizonMs: number | undefined;
  readonly exportExec: string | undefined;
  readonly progress: boolean;
  readonly positional: string[];
}

export function parseEquivArgs(argv: readonly string[]): EquivArgs {
  let help = false;
  let hbc = false;
  let boot = false;
  let json = false;
  let timeout = 5000;
  let seed = 0;
  let epochMs: number | undefined;
  let fuzz = 0;
  let relax: string[] = ["fn-names"];
  let firstNative = DEFAULT_FIRST_NATIVE;
  let vm: string | undefined;
  let phase = "register";
  let horizonMs: number | undefined;
  let exportExec: string | undefined;
  let progressFlag = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--hbc") hbc = true;
    else if (a === "--boot") boot = true;
    else if (a === "--json") json = true;
    else if (a === "--timeout") timeout = Number(argv[++i]);
    else if (a === "--seed") seed = Number(argv[++i]);
    else if (a === "--epoch") epochMs = parseEpoch(argv[++i]);
    else if (a === "--fuzz") fuzz = 50;
    else if (a.startsWith("--fuzz=")) fuzz = Number(a.slice("--fuzz=".length));
    else if (a === "--relax") relax = String(argv[++i]).split(",").filter((s) => s.length > 0);
    else if (a === "--first-native") firstNative = Number(argv[++i]);
    else if (a === "--vm") vm = argv[++i];
    else if (a === "--phase") phase = String(argv[++i]);
    else if (a === "--horizon-ms") horizonMs = Number(argv[++i]);
    else if (a === "--export-exec") exportExec = String(argv[++i]);
    else if (a === "--progress") progressFlag = true;
    else positional.push(a);
  }
  return { help, hbc, boot, json, timeout, seed, epochMs, fuzz, relax, firstNative, vm, phase, horizonMs, exportExec, progress: progressFlag, positional };
}

function equivCode(v: string): number {
  return v === TRACE_VERDICT.EQUIVALENT || v === VERDICT.PASS ? 0 : v === TRACE_VERDICT.DIVERGENT || v === VERDICT.DIVERGENT ? 1 : 2;
}

function runEquivNormalise(a: string, b: string, json: boolean): number {
  let bytesA: Uint8Array;
  let bytesB: Uint8Array;
  try {
    bytesA = readFileSync(a);
    bytesB = readFileSync(b);
  } catch (e) {
    process.stderr.write(`hbc2js equiv normalise: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  try {
    const na = normaliseModule(parseHbc(bytesA));
    const nb = normaliseModule(parseHbc(bytesB));
    const d = diffNormalised(na, nb);
    if (json) {
      process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    } else if (d.equal) {
      process.stdout.write(`EQUIVALENT (normalised disassembly identical, ${na.length} functions)\n`);
    } else if (d.firstDivergence !== null) {
      process.stdout.write(`DIVERGENT (similarity ${(d.similarity * 100).toFixed(1)}%)\n  first difference at function ${d.firstDivergence.fn}:\n    - ${d.firstDivergence.a}\n    + ${d.firstDivergence.b}\n`);
    }
    return d.equal ? 0 : 1;
  } catch (e) {
    process.stderr.write(`hbc2js equiv normalise: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
}

// The comparison itself lives in `src/harness/hbc-equiv.ts` (spec 28 landing
// 2) so the rewrite gate can call the same oracle in-process instead of
// spawning this CLI. This wrapper is presentation only.
function runEquivHermes(a: string, b: string, o: EquivArgs): number {
  const r = hbcVsJsUnderHermes(a, b, { timeoutMs: o.timeout });
  if (o.json) {
    process.stdout.write(
      (r.vm === undefined ? JSON.stringify({ verdict: r.verdict, why: r.why }, null, 2) : JSON.stringify({ verdict: r.verdict, why: r.why, a, b }, null, 2)) + "\n",
    );
  } else process.stdout.write(`${r.verdict} — ${r.why}\n`);
  return equivCode(r.verdict);
}

// docs/specs/31-equiv-boot.md §6, §8: `equiv --boot` — a whole-bundle
// boot-trace oracle. The comparison lives in `src/harness/boot-equiv.ts`;
// this wrapper only acquires each side's source, calls it, and shapes the
// spec §6 JSON object. `ok:true` for EQUIVALENT and DIVERGENT (both
// measured, per the lane's diff(1) exception); `ok:false` only for
// INCONCLUSIVE (HA-01: never reported as EQUIVALENT/PASS).
function runEquivBoot(a: string, b: string, o: EquivArgs): number {
  let srcA: ReturnType<typeof acquireBootSource>;
  let srcB: ReturnType<typeof acquireBootSource>;
  let host: ReturnType<typeof planHost>;
  try {
    srcA = acquireBootSource(a);
    srcB = acquireBootSource(b);
    // Spec 31 §4.2 (L4): side A's host plan (+ its boot-native.json), for
    // both sides (BH5: the plan itself, no NativeManifest round trip). A bad
    // override is a usage error like an unreadable input.
    host = planHost(srcA.source, overrideFor(a));
  } catch (e) {
    process.stderr.write(`hbc2js equiv --boot: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  const opts = { seed: o.seed, firstNative: o.firstNative, timeoutMs: o.timeout, ...(o.epochMs !== undefined ? { epochMs: o.epochMs } : {}), ...(o.vm !== undefined ? { vm: o.vm } : {}) };
  // Class-syntax lowering resolves Babel from B's directory upward (nearest
  // node_modules), the same Babel for both sides (0.1.2 benchmark b2: an
  // npm-installed hbc2js has no Babel of its own); a webpack original is
  // detected from B's export tree as exportBootProof does.
  const side = equivBootTraceOptions(a, b, { ...opts, host });
  const ta = bootTrace(srcA.source, side.a);
  const tb = bootTrace(srcB.source, side.b);
  const cmp = compareBootTraces(ta, tb);
  const inconclusive = cmp.verdict === TRACE_VERDICT.INCONCLUSIVE;
  const vmPath = ta.vm?.path ?? tb.vm?.path ?? null;
  const result = {
    schema: "equiv-boot/1",
    tool: "equiv",
    mode: "boot",
    verdict: cmp.verdict,
    ok: !inconclusive,
    a: { sourceKind: srcA.sourceKind, records: ta.trace.records.length, reachedEnd: ta.reachedEnd },
    b: { sourceKind: srcB.sourceKind, records: tb.trace.records.length, reachedEnd: tb.reachedEnd },
    divergence: cmp.cmp?.divergence ?? null,
    context: cmp.cmp?.context ?? null,
    reason: inconclusive ? cmp.why : null,
    reasonSource: inconclusive ? "compareBootTraces" : "not applicable: the verdict is a measurement (EQUIVALENT or DIVERGENT), not a failure to measure",
    vm: vmPath,
    seed: o.seed,
    // deterministic prelude: what both sides ran with (meta v2)
    settings: ta.settings ?? tb.settings ?? null,
  };
  if (o.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(`${cmp.verdict} — ${cmp.why}\n`);
    if (cmp.cmp !== null && cmp.cmp.divergence !== null && cmp.cmp.context !== null) process.stdout.write(`\n  a = ${a}\n  b = ${b}\n\n${cmp.cmp.context}\n`);
  }
  return equivCode(cmp.verdict);
}

// docs/specs/33-export-boot.md §1/§3: `equiv --boot <original> <export-dir>`.
// A directory holding EXPORT.json switches to the boot projection; the
// comparison lives in `src/harness/export-boot.ts`, this is presentation.
function isExportDir(p: string): boolean {
  try {
    return statSync(p).isDirectory() && existsSync(join(p, "EXPORT.json"));
  } catch {
    return false;
  }
}

async function runEquivExportBoot(a: string, dir: string, o: EquivArgs): Promise<number> {
  if (o.phase !== "register" && o.phase !== "run") {
    process.stderr.write(`hbc2js equiv --boot: --phase must be register or run, not ${o.phase}\n`);
    return 3;
  }
  if (o.exportExec !== undefined && o.exportExec !== "source" && o.exportExec !== "bytecode") {
    process.stderr.write(`hbc2js equiv --boot: --export-exec must be source or bytecode\n`);
    return 3;
  }
  // Phase lines on stderr (minutes on a real app). Off under --json, as for
  // export/deps (src/util/progress.ts), unless --progress asks for them.
  if (!o.json || o.progress) enableProgress("equiv --boot");
  const { exportBootProof } = await import("../../harness/export-boot.ts");
  let r: Awaited<ReturnType<typeof exportBootProof>>;
  try {
    r = await exportBootProof(a, dir, {
      phase: o.phase,
      seed: o.seed,
      ...(o.firstNative !== DEFAULT_FIRST_NATIVE ? { firstNative: o.firstNative } : {}),
      ...(o.horizonMs !== undefined ? { horizonMs: o.horizonMs } : {}),
      ...(o.vm !== undefined ? { vm: o.vm } : {}),
      ...(o.exportExec !== undefined ? { exportExec: o.exportExec as "source" | "bytecode" } : {}),
      timeoutMs: Math.max(o.timeout, 60000),
    });
  } catch (e) {
    process.stderr.write(`hbc2js equiv --boot: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  if (o.json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else process.stdout.write(`${r.verdict} (${r.phase}, export ${r.exportExec}) — ${r.reason ?? `app keys ${r.appKeys.a.join(", ")}; ${r.factories.a} factories`}\n`);
  return equivCode(r.verdict);
}

export async function runEquiv(argv: readonly string[]): Promise<number> {
  const o = parseEquivArgs(argv);
  if (o.help || o.positional.length === 0) {
    process.stdout.write(USAGE);
    return o.help ? 0 : 3;
  }
  if (o.positional[0] === "normalise") {
    const [, a, b] = o.positional;
    if (a === undefined || b === undefined) {
      process.stderr.write("equiv normalise needs two .hbc files\n");
      return 3;
    }
    return runEquivNormalise(a, b, o.json);
  }
  const [a, b] = o.positional;
  if (a === undefined || b === undefined) {
    process.stderr.write(`equiv needs two files\n\n${USAGE}`);
    return 3;
  }
  if (o.boot && isExportDir(b)) return runEquivExportBoot(a, b, o);
  if (o.boot) return runEquivBoot(a, b, o);
  if (o.hbc || a.endsWith(".hbc")) return runEquivHermes(a, b, o);

  const runOpts: RunOptions = { seed: o.seed, timeout: o.timeout, syncTimeout: Math.max(100, o.timeout - 500), fuzz: o.fuzz, relax: o.relax, maxRecords: 20000 };
  const [ta, tb] = await Promise.all([runProgram(a, runOpts), runProgram(b, runOpts)]);
  const cmp = compareTraces(ta, tb);
  if (o.json) {
    process.stdout.write(JSON.stringify({ verdict: cmp.verdict, why: cmp.why, a, b, evidence: cmp.evidence, records: cmp.records, divergence: cmp.divergence }, null, 2) + "\n");
  } else {
    process.stdout.write(`${cmp.verdict} — ${cmp.why}\n`);
    if (cmp.divergence !== null && cmp.context !== null) process.stdout.write(`\n  a = ${a}\n  b = ${b}\n\n${cmp.context}\n`);
  }
  return equivCode(cmp.verdict);
}
