// The CLI body: main(), help pre-dispatch and the command if-chain. Entry: src/cli.ts.
// docs/specs/00-project-skeleton.md §6.3 — src/cli.ts and src/cli/** are the only places in the
// codebase allowed to touch stdout/stderr or call process.exit.
import { parseDepsArgs, type DepsArgs } from "../deps/cli-args.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import { parseHbc } from "../parse/module.ts";
import { VERSION } from "../version.ts";
import { runFindString, runModules, versionEvidence, versionReply } from "../machine.ts";
import { runProgram } from "../harness/runner.ts";
import type { RunOptions } from "../harness/runner.ts";
import { compareTraces, TRACE_VERDICT } from "../harness/compare.ts";
import { hbcVsJsUnderHermes } from "../harness/hbc-equiv.ts";
import { deriveNativeManifest, overrideFor } from "../harness/native-manifest.ts";
import { DEFAULT_FIRST_NATIVE, acquireBootSource, bootTrace, compareBootTraces, equivBootTraceOptions } from "../harness/boot-equiv.ts";
import { normaliseModule, diffNormalised } from "../harness/roundtrip.ts";
import { runTier, hbc2jsDecompiler } from "../harness/tiers.ts";
import type { Tier } from "../harness/tiers.ts";
import { VERDICT } from "../harness/ladder.ts";
import type { OracleName } from "../harness/ladder.ts";
import { decompile, decompileFunction, prepareModule } from "../decompile.ts";
import { analyseModule } from "../cfg/index.ts";
import { NameService, OverlayStore, bindingKey, regId, shortForm } from "../name-overlay/index.ts";
import type { Confidence, NameRecord, Source } from "../name-overlay/index.ts";
import { describePasses } from "../passes/index.ts";
import { runDeps } from "../deps/index.ts";
import { formatReportText, packageJsonDependencies } from "../deps/report.ts";
import { splitProject } from "../split/index.ts";
import { writeSplitResult } from "../split/write.ts";
import { renderModuleReadable } from "../split/render-module.ts";
import type { ReadableTier } from "../split/render-module.ts";
import type { ModulesIndex } from "../artifact/schema.ts";
import { writeArtifact } from "../artifact/write.ts";
import { ArtifactService } from "../artifact/service.ts";
import { listNameable, contextSites } from "../artifact/frame-queries.ts";
import { rawFrameBodies } from "../name-overlay/frames.ts";
import type { Stmt } from "../emit/ast.ts";
import { bindingHints } from "../readability/binding-hints.ts";
import { runNamePass, namedCount } from "../readability/name-pass.ts";
import { runAdversarialRecheck } from "../readability/evaluate.ts";
import { runReadabilityAgent, AgentDriverError } from "../readability/agent-driver.ts";
import { gateRewrite, rewriteSidecar } from "../readability/rewrite.ts";
import type { RewriteProposal } from "../readability/types.ts";
import { computeSrcScope } from "../readability/scope.ts";
import type { NamePassTarget } from "../readability/name-pass.ts";
import { exportProject as exportBundleProject, writeExportResult } from "../export/index.ts";
import type { ExportTier } from "../export/index.ts";
import type { SubstituteMode } from "../export/substitute.ts";
import type { DepsReport } from "../deps/report.ts";
import { reconstructNativeProject } from "../native/reconstruct.ts";
import { ingestNative, openApk } from "../native/ingest.ts";
import { ProjectService } from "../project/service.ts";
import type { AnnotationRow } from "../project/service.ts";
import type { EvidenceRef, FindingStatus, Provenance, Severity, Tag } from "../project/schema.ts";
import type { ResolvedFinding } from "../project/findings.ts";
import { SecretsService } from "../secrets/service.ts";
import { acquireOutLock } from "../util/out-lock.ts";
import type { OutLock } from "../util/out-lock.ts";
import { enableProgress } from "../util/progress.ts";
import { BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, maybeReexecForHeap } from "../util/heap-reexec.ts";
import { acquireHeavySlot } from "../util/heavy-lock.ts";
import type { Tier as SecretTier } from "../secrets/patterns.ts";
import { COMMAND_HELP, USAGE } from "./usage.ts";
import { exitCodeFor, fail } from "./shared/io.ts";
import { flagValue } from "./shared/args.ts";
import { truncationLine } from "./shared/text.ts";
import { buildAnalysis, defaultStorePath, llmFillBackend } from "./shared/naming.ts";
import { runCheckBundleCmd } from "./commands/check-bundle.ts";
import { runSizeDiffCmd } from "./commands/sizediff.ts";
import { runSeamsCmd } from "./commands/seams.ts";
import { runTracePropCmd } from "./commands/trace-prop.ts";
import { runScreensCmd } from "./commands/screens.ts";
import { runActionsCmd } from "./commands/actions.ts";
import { runSegregateCmd } from "./commands/segregate.ts";
import { runSetupVm } from "./commands/setup-vm.ts";
import { runHelpCmd } from "./commands/help.ts";
import { runDevice } from "./commands/device.ts";
import { parseArgs, runInfo } from "./commands/info.ts";
import { runDisasm } from "./commands/disasm.ts";
import { parseDecompileArgs, runDecompile } from "./commands/decompile.ts";
import { initInput, runInit } from "./commands/init.ts";
import { runUiServer } from "./commands/ui-server.ts";
import { runMcpServer } from "./commands/mcp-server.ts";
import { runHbcproj } from "./commands/hbcproj.ts";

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

function parseEquivArgs(argv: readonly string[]): EquivArgs {
  let help = false;
  let hbc = false;
  let boot = false;
  let json = false;
  let timeout = 5000;
  let seed = 0;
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
  return { help, hbc, boot, json, timeout, seed, fuzz, relax, firstNative, vm, phase, horizonMs, exportExec, progress: progressFlag, positional };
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
  try {
    srcA = acquireBootSource(a);
    srcB = acquireBootSource(b);
  } catch (e) {
    process.stderr.write(`hbc2js equiv --boot: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  const opts = { seed: o.seed, firstNative: o.firstNative, timeoutMs: o.timeout, ...(o.vm !== undefined ? { vm: o.vm } : {}) };
  // Spec 31 §4.2 (L4): side A's native-module manifest, for both sides.
  const natives = deriveNativeManifest(srcA.source, overrideFor(a));
  // Class-syntax lowering resolves Babel from B's directory upward (nearest
  // node_modules), the same Babel for both sides (0.1.2 benchmark b2: an
  // npm-installed hbc2js has no Babel of its own); a webpack original is
  // detected from B's export tree as exportBootProof does.
  const side = equivBootTraceOptions(a, b, { ...opts, natives });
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
  const { exportBootProof } = await import("../harness/export-boot.ts");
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

async function runEquiv(argv: readonly string[]): Promise<number> {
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

// ---------------------------------------------------------------------------
// `hbc2js gate` / `hbc2js sweep` — docs/specs/06-harness.md §7, §9.
// ---------------------------------------------------------------------------

interface TierArgs {
  readonly json: boolean;
  readonly only: string[] | undefined;
  readonly versions: number[] | undefined;
  /** `--identity`: score the harness's identity stand-in, not the decompiler. */
  readonly identity: boolean;
  readonly oracles: OracleName[] | undefined;
}

function parseTierArgs(argv: readonly string[]): TierArgs {
  let json = false;
  let only: string[] | undefined;
  let versions: number[] | undefined;
  let identity = false;
  let oracles: OracleName[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--identity") identity = true;
    else if (a === "--oracles") oracles = String(argv[++i]).split(",").filter((s) => s.length > 0) as OracleName[];
    else if (a === "--only") only = String(argv[++i]).split(",").filter((s) => s.length > 0);
    else if (a === "--versions") versions = String(argv[++i])
        .split(",")
        .filter((s) => s.length > 0)
        .map(Number);
  }
  return { json, only, versions, identity, oracles };
}

async function runTierCmd(tier: Tier, argv: readonly string[]): Promise<number> {
  const o = parseTierArgs(argv);
  // review M4-H1: the gate scored the *identity* decompiler by default, so the
  // command the docs point at contained no execution-equivalence check of the
  // decompiler at all. The real one is the default now; `--identity` keeps the
  // harness self-test reachable.
  const report = await runTier({
    tier,
    ...(o.identity ? {} : { decompiler: hbc2jsDecompiler }),
    ...(o.oracles !== undefined ? { oracles: o.oracles } : {}),
    ...(o.only !== undefined ? { only: o.only } : {}),
    ...(o.versions !== undefined ? { versions: o.versions } : {}),
  });
  if (o.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(`${tier}: ${report.summary.pass} PASS, ${report.summary.divergent} DIVERGENT, ${report.summary.inconclusive} INCONCLUSIVE, ${report.summary.error} ERROR (${report.results.length} checked, ${report.skippedByDesign.length} skipped-by-design)\n`);
    for (const r of report.results) {
      if (r.verdict !== VERDICT.PASS) {
        process.stdout.write(`  ${r.verdict.padEnd(12)} ${r.fixture.name}: ${r.oracles.map((x) => `${x.oracle}=${x.verdict}${x.detail !== undefined ? ` (${x.detail})` : ""}`).join("; ")}\n`);
      }
    }
    const caveatCount = report.results.reduce((n, r) => n + r.caveats.length, 0);
    if (caveatCount > 0) process.stdout.write(`  (${caveatCount} PASS-with-caveat — see docs/DECISIONS.md D14)\n`);
  }
  return report.summary.divergent + report.summary.error > 0 ? 1 : report.summary.inconclusive > 0 ? 2 : 0;
}

// ---------------------------------------------------------------------------
// `hbc2js deps` — docs/DECISIONS.md D17/D17a/D17b.
// ---------------------------------------------------------------------------

/** J7's `--known` path: informed confirm, offline by construction (see
 *  `runInformedDeps`'s doc comment). Text mode prints one line per
 *  candidate plus the precision/recall summary; `--json` prints the raw
 *  `InformedPackageResult[]` plus the summary numbers. */
function formatInformedResultsText(results: readonly import("../deps/index.ts").InformedPackageResult[]): string {
  const lines: string[] = [];
  const confirmed = results.filter((r) => r.status === "confirmed");
  const refused = results.filter((r) => r.status === "refused");
  const notFound = results.filter((r) => r.status === "not-found");
  lines.push(`hbc2js deps --known: ${results.length} known packages -- confirmed ${confirmed.length}, refused ${refused.length}, not-found ${notFound.length}`);
  for (const r of results) lines.push(`  ${r.status.padEnd(10)} ${r.package}${r.version !== null ? `@${r.version}` : ""}${r.tier !== null ? ` (${r.tier})` : ""}`);
  return lines.join("\n");
}

async function runInformedDepsCmd(args: DepsArgs): Promise<number> {
  const { loadKnownFile } = await import("../deps/known.ts");
  const { runInformedDeps } = await import("../deps/index.ts");
  const known = loadKnownFile(args.known!);
  const result = runInformedDeps(args.input!, known, {
    ...(args.sigdb !== undefined ? { sigdb: args.sigdb } : {}),
    noSharedDb: args.noSharedDb,
    ...(args.minInstr !== undefined ? { minInstr: args.minInstr } : {}),
  });
  if (args.json) {
    process.stdout.write(JSON.stringify({ results: result.results, report: result.report }, null, 2) + "\n");
  } else {
    process.stdout.write(formatInformedResultsText(result.results) + "\n");
  }
  return 0;
}

async function runDepsCmd(argv: readonly string[]): Promise<number> {
  const args = parseDepsArgs(argv);
  if (!args.json) enableProgress("deps");
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  if (args.known !== undefined) {
    try {
      return await runInformedDepsCmd(args);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
      else process.stderr.write(`hbc2js deps --known: ${message}\n`);
      return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
    }
  }
  try {
    const result = await runDeps(args.input, {
      ...(args.out !== undefined ? { out: args.out } : {}),
      confirm: args.confirm,
      confirmCache: args.confirmCache,
      ...(args.confirmJobs !== undefined ? { confirmJobs: args.confirmJobs } : {}),
      offline: args.offline,
      ...(args.sigdb !== undefined ? { sigdb: args.sigdb } : {}),
      noSharedDb: args.noSharedDb,
      exhaustive: args.exhaustive,
      ...(args.minInstr !== undefined ? { minInstr: args.minInstr } : {}),
      // `--confirm` can take several minutes with no other output (a real
      // scratch `npm install`, then one npm-pack + Metro bundle + hermesc
      // compile per candidate) — always to stderr, so it never mixes into
      // `--json`'s stdout.
      ...(args.confirm ? { onProgress: (message: string) => process.stderr.write(`hbc2js deps --confirm: ${message}\n`) } : {}),
    });
    if (process.env.HBC2JS_VERBOSE === "1") for (const h of result.hints) process.stderr.write(`hbc2js deps: hint: ${h}\n`);
    if (args.out !== undefined) {
      const deps = packageJsonDependencies(result.report);
      if (Object.keys(deps).length > 0) {
        mkdirSync(args.out, { recursive: true });
        const pkgJsonPath = join(args.out, "package.json");
        let existing: Record<string, unknown> = { name: "decompiled-app", version: "0.0.0", private: true };
        try {
          existing = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
        } catch {
          // no existing package.json — write a fresh one.
        }
        writeFileSync(pkgJsonPath, JSON.stringify({ ...existing, dependencies: deps }, null, 2) + "\n");
      }
      // spec 27 §L9 (closing the L8 gap): when the input is an `.apk`,
      // ingest its native side into `<out>/native/*.jsonl` first — the same
      // `ingestNative`/`buildNativeTables` API `check-native` verifies, not
      // a re-derivation — so a single `deps <app.apk> --out <dir>` run
      // yields both the JS-side `package.json` above and the native tables
      // the L8 reconstruction hook below reads. Never fails the run: a
      // native-ingestion problem is reported to stderr, exactly like the
      // `nativeChannelForApk` swallow-on-failure convention in
      // `src/deps/index.ts` ("native is optional-by-construction", §1.4).
      // Non-APK input is unchanged: no `native/` directory is written.
      // Re-running is idempotent: `ingestNative` rewrites the same tables
      // from the same bytes each time (spec 27 §4.1 "pure function of
      // input bytes").
      if (extname(args.input).toLowerCase() === ".apk") {
        try {
          const ingested = ingestNative(openApk(args.input), args.out);
          // Always one positive line on success, not just on failure — a
          // silent success looks identical to a build that never wired L9 in
          // the first place (docs/BUGS.md "deps --out native-ingest path
          // (stale dist)" row). `ingested.files` is the exact set of
          // `native/*.jsonl` files just written; `seams` is `null` only when
          // this directory has no JS artifact (yet) to join against.
          const seamsNote = ingested.seams === null ? "no JS artifact yet, seams pending" : `${ingested.seams.length} seams`;
          process.stderr.write(`hbc2js deps --out: native ingestion — ${ingested.tables.reactModules.length} modules, ${ingested.files.size} tables written, ${seamsNote}\n`);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          process.stderr.write(`hbc2js deps --out: native ingestion skipped — ${message}\n`);
        }
      }
      // spec 27 §L8: the native-side reconstruction hook — a silent no-op
      // when `args.out` holds no `native/*.jsonl` tables (never fails the
      // JS-side `deps --out` run over it), a one-line note to stderr when it
      // does run (mirrors `--confirm`'s onProgress convention above).
      const nativeSummary = reconstructNativeProject(args.out);
      if (nativeSummary.ran) {
        process.stderr.write(`hbc2js deps --out: native reconstruction — ${nativeSummary.note}\n`);
      }
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(result.report, null, 2) + "\n");
    } else {
      process.stdout.write(formatReportText(result.report) + "\n");
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js deps: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js export` — docs/specs/29-export.md §2: a bundle becomes a buildable
// React Native project tree (`--substitute none` only).
// ---------------------------------------------------------------------------

const EXPORT_USAGE = `usage: hbc2js export <bundle.hbc> --out <dir> [options]

Writes a buildable React Native project tree for the bundle (docs/specs/29-export.md).

  --out <dir>             the project directory to write (required; must be empty or new)
  --overwrite             write into a non-empty --out
  --tier passes|flat|jsx  per-module rendering: readable passes (default), flat, or passes + JSX recovery
  --substitute none|safe  swap recognised dependency packages for npm installs (default safe)
  --deps-report <file>    use this deps report (JSON) instead of the offline deps run
  --app-name <name>       the app name for package.json / app.json (default: recovered from the bundle)
  --rn-version <x.y.z>    the react-native version to pin (default: detected)
  --instrument=modules    add per-module boot timing to the tree (needed for equiv --boot; without it a hint is printed)
  --json                  print EXPORT.json's manifest on stdout instead of progress lines
  -h, --help              print this help

Environment: HBC2JS_WORKERS=<n> render threads (default: by cores and memory);
HBC2JS_HEAP_REEXEC=0 keeps Node's heap limit as is.
Two exports into the same --out at once are refused (lock file <dir>.hbc2js.lock).
`;

interface ExportArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly out: string | undefined;
  readonly overwrite: boolean;
  readonly tier: ExportTier;
  readonly appName: string | undefined;
  readonly rnVersion: string | undefined;
  readonly depsReportPath: string | undefined;
  readonly json: boolean;
  readonly substitute: SubstituteMode;
  readonly instrument: string | undefined;
}

function parseExportArgs(argv: readonly string[]): ExportArgs {
  let help = false;
  let input: string | undefined;
  let out: string | undefined;
  let overwrite = false;
  let tier: ExportTier = "passes";
  let appName: string | undefined;
  let rnVersion: string | undefined;
  let depsReportPath: string | undefined;
  let json = false;
  let substitute: SubstituteMode = "safe";
  let instrument: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--out") out = argv[++i];
    else if (a === "--overwrite") overwrite = true;
    else if (a === "--tier") tier = argv[++i] as ExportTier;
    else if (a === "--app-name") appName = argv[++i];
    else if (a === "--rn-version") rnVersion = argv[++i];
    else if (a === "--deps-report") depsReportPath = argv[++i];
    else if (a === "--json") json = true;
    else if (a === "--substitute") substitute = argv[++i] as SubstituteMode;
    else if (a.startsWith("--instrument=")) instrument = a.slice("--instrument=".length);
    else if (input === undefined && !a.startsWith("-")) input = a;
  }
  return { help, input, out, overwrite, tier, appName, rnVersion, depsReportPath, json, substitute, instrument };
}

async function runExportCmd(argv: readonly string[]): Promise<number> {
  const args = parseExportArgs(argv);
  if (!args.json) enableProgress("export");
  if (args.help || args.input === undefined || args.out === undefined) {
    process.stdout.write(EXPORT_USAGE);
    return args.help ? 0 : 2;
  }
  if (args.tier !== "passes" && args.tier !== "flat" && args.tier !== "jsx") {
    process.stderr.write(`hbc2js export: --tier must be one of passes|flat|jsx (got ${args.tier})\n`);
    return 2;
  }
  if (args.substitute !== "none" && args.substitute !== "safe") {
    process.stderr.write(`hbc2js export: --substitute must be one of none|safe (got ${args.substitute})\n`);
    return 2;
  }
  if (args.instrument !== undefined && args.instrument !== "modules") {
    process.stderr.write(`hbc2js export: --instrument must be "modules" (got ${args.instrument})\n`);
    return 2;
  }
  let lock: OutLock;
  try {
    lock = acquireOutLock(args.out, "hbc2js export");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js export: ${message}\n`);
    return 2;
  }
  try {
    // Fail before minutes of work, not after (writeExportResult checks again).
    if (!args.overwrite && existsSync(args.out) && readdirSync(args.out).length > 0) {
      throw new Hbc2jsError(ErrorCode.E_USAGE, `export: ${args.out} already exists and is not empty (pass --overwrite)`);
    }
    const depsReport = args.depsReportPath !== undefined ? (JSON.parse(readFileSync(args.depsReportPath, "utf8")) as DepsReport) : undefined;
    const result = await exportBundleProject(args.input, {
      tier: args.tier,
      substitute: args.substitute,
      ...(args.appName !== undefined ? { appName: args.appName } : {}),
      ...(args.rnVersion !== undefined ? { rnVersion: args.rnVersion } : {}),
      ...(depsReport !== undefined ? { depsReport } : {}),
      ...(args.instrument === "modules" ? { instrument: "modules" as const } : {}),
    });
    writeExportResult(result.files, args.out, args.overwrite);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
    } else {
      const counts = result.manifest["counts"] as Record<string, unknown>;
      process.stdout.write(`hbc2js export: ${counts["modules"]} module(s) -> ${args.out}\n`);
      if (args.instrument !== "modules") {
        process.stdout.write(
          `hbc2js export: this tree is not boot-provable as written; re-export with --instrument=modules (and --substitute none), then run \`hbc2js equiv --boot <original.hbc> ${args.out}\`\n`,
        );
      }
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js export: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  } finally {
    lock.release();
  }
}

/** The token-minimal record line (spec §10): `{42,7} userInput [med llm gate:passed]`. */
function recordLine(r: NameRecord): string {
  const id = r.id.kind === "reg" ? shortForm(r.id) : `{fn:${r.id.fn}}`;
  return `${id} ${r.name} [${r.confidence} ${r.source} gate:${r.gate}]`;
}

async function runNameOverlay(argv: readonly string[]): Promise<void> {
  const sub = argv[0];
  const rest = argv.slice(1);
  const json = rest.includes("--json");
  const hbc = flagValue(rest, "--hbc");
  const storePath = defaultStorePath(hbc, flagValue(rest, "--store"));

  if (sub === "set") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    const name = rest[2];
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || name === undefined || name.startsWith("-")) {
      fail(ErrorCode.E_USAGE, "name set <fn> <reg> <newName> [--conf ...] [--evidence <s>] [--override] [--hbc <in.hbc>]", 2, json);
    }
    if (hbc === undefined) fail(ErrorCode.E_USAGE, "name set requires --hbc <input.hbc> to run the reuse gate", 2, json);
    const confidence = (flagValue(rest, "--conf") ?? "med") as Confidence;
    const evidence = flagValue(rest, "--evidence") ?? "";
    const source = (flagValue(rest, "--source") ?? "human") as Source;
    const override = rest.includes("--override");
    const store = OverlayStore.load(storePath, hbc);
    const svc = new NameService(await buildAnalysis(hbc), store);
    const outcome = svc.setName(regId(fn, reg), name, { confidence, evidence, source, override });
    if (!outcome.ok) {
      const hint = outcome.overridable ? " (use --override to force)" : "";
      if (json) process.stdout.write(JSON.stringify({ ok: false, id: { fn, reg }, name, reason: outcome.reason, overridable: outcome.overridable }) + "\n");
      else process.stderr.write(`refused ${shortForm(regId(fn, reg))} ${name} [${outcome.reason}]${hint}\n`);
      process.exit(3);
    }
    store.save(storePath);
    const r = outcome.result.record;
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`named ${shortForm(regId(fn, reg))} → ${r.name} [${r.confidence}, gate:${r.gate}]\n`);
    process.exit(0);
  }

  if (sub === "get") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name get <fn> <reg>", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const r = store.getName(regId(fn, reg));
    if (r === null) {
      if (json) process.stdout.write("null\n");
      else process.stdout.write(`${shortForm(regId(fn, reg))} unnamed (r${reg})\n`);
      process.exit(0);
    }
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  if (sub === "revert") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name revert <fn> <reg> [--to <ts>]", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const to = flagValue(rest, "--to");
    const now = store.revert(regId(fn, reg), to);
    store.save(storePath);
    const target = now === null ? `r${reg}` : now.name;
    if (json) process.stdout.write(JSON.stringify({ id: { fn, reg }, name: now?.name ?? null }) + "\n");
    else process.stdout.write(`reverted ${shortForm(regId(fn, reg))} → ${target}\n`);
    process.exit(0);
  }

  if (sub === "search") {
    const store = OverlayStore.load(storePath, hbc);
    const fnFilter = flagValue(rest, "--fn");
    const results = store.search({
      ...(flagValue(rest, "--conf") !== undefined ? { confidence: flagValue(rest, "--conf") as Confidence } : {}),
      ...(flagValue(rest, "--source") !== undefined ? { source: flagValue(rest, "--source") as Source } : {}),
      ...(flagValue(rest, "--gate") !== undefined ? { gate: flagValue(rest, "--gate") as "passed" | "overridden" } : {}),
      ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}),
      ...(flagValue(rest, "--text") !== undefined ? { text: flagValue(rest, "--text")! } : {}),
    });
    if (json) process.stdout.write(JSON.stringify(results) + "\n");
    else for (const r of results) process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  // `name list <fn>` / `name context <fn> <reg>` — P2.1a(b), docs/specs/
  // 10-artifact-format.md §3.1. Live verbs: served from the warm gate/frame
  // computation over the bundle itself, not from the index files (§3.3).
  if (sub === "list") {
    const fn = Number(rest[0]);
    if (!Number.isInteger(fn) || hbc === undefined) fail(ErrorCode.E_USAGE, "name list <fn> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const overlayStore = existsSync(storePath) ? OverlayStore.load(storePath, hbc) : undefined;
    const rows = listNameable(frames, fn, overlayStore);
    if (json) process.stdout.write(JSON.stringify(rows) + "\n");
    else for (const r of rows) process.stdout.write(`r${r.reg} uses:${r.uses} role:${r.role} named:${r.named ?? "-"}\n`);
    process.exit(0);
  }
  if (sub === "context") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || hbc === undefined) fail(ErrorCode.E_USAGE, "name context <fn> <reg> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const CONTEXT_CAP = 40;
    const rows = contextSites(frames, fn, reg);
    const shown = rows.slice(0, CONTEXT_CAP);
    if (json) process.stdout.write(JSON.stringify({ rows: shown, total: rows.length }) + "\n");
    else {
      for (const r of shown) process.stdout.write(`${r}\n`);
      if (rows.length > shown.length) process.stdout.write(`… ${rows.length - shown.length} more; use --all\n`);
    }
    process.exit(0);
  }

  fail(ErrorCode.E_USAGE, "name <set|get|revert|search|list|context|llm-fill> …", 2, json);
}

// ---------------------------------------------------------------------------
// `hbc2js name llm-fill <input.hbc>` — spec 28 section 3/9.7: the batch CLI
// that drains the naming pass over every nameable register in a bundle. Same
// core (`runNamePass`) the spec-23 workers use with backend `haiku` (spec 28
// section 5, "one core, two callers").
// ---------------------------------------------------------------------------

/** Every nameable, not-yet-named register in `fn`, as ONE `NamePassFunctionTarget`
 *  (spec 28 section 9.1: one model call per function, not per register) --
 *  the default for `name llm-fill`. `renderFn` is `decompileFunction`'s
 *  scoped single-function render (BUGS 2026-09-11 "render() is O(whole-bundle)
 *  per call": this is what stopped calling `NameService.render({fn})`, which
 *  re-emits the whole module per call). Returns `[]` when `fn` has nothing
 *  left to name. */
function llmFillTargetsForFn(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store).filter((reg) => reg.named === null); // spec 28 section 2: never rename an already-named slot
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const ids = nameable.map((reg) => regId(fn, reg.reg));
  return [{ kind: "suggest-name", fn, regs: ids, context: { fn, targets: ids.map((id) => shortForm(id)), hints: bindingHints(source, fn, ids), source } }];
}

/** `--per-register`'s old landing-1 shape: one `NamePassTarget` (one backend
 *  call) per nameable register, kept for the tests and calling patterns that
 *  still want it. */
function llmFillTargetsForFnPerRegister(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store);
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const out: NamePassTarget[] = [];
  for (const reg of nameable) {
    if (reg.named !== null) continue;
    const id = regId(fn, reg.reg);
    out.push({ bindingId: id, kind: "suggest-name", context: { target: shortForm(id), fn, reg: reg.reg, source } });
  }
  return out;
}

async function runNameLlmFill(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.includes("--help")) {
    process.stdout.write(
      "Usage: hbc2js name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]\n",
    );
    return 0;
  }
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]",
      2,
      json,
    );
  }
  const budgetRaw = flagValue(argv, "--budget-tokens");
  const budgetTokens = budgetRaw !== undefined ? Number(budgetRaw) : undefined;
  const perRegister = argv.includes("--per-register");
  const onlyArg = flagValue(argv, "--only");
  if (onlyArg !== undefined && onlyArg !== "src") {
    fail(ErrorCode.E_USAGE, `name llm-fill: --only must be "src", got ${onlyArg}`, 2, json);
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  // Scoped per-function render, not `service.render({fn})` (BUGS 2026-09-11):
  // reads `hbc`'s own bytes once, independent of `buildAnalysis`'s copy.
  const bytes = readFileSync(hbc);

  let analysis: ReturnType<typeof analyseModule>;
  let allowedFns: ReadonlySet<number> | null = null;
  let serviceStrictEnv = true;
  if (onlyArg === "src") {
    const scope = await computeSrcScope(hbc, bytes);
    analysis = scope.analysis;
    allowedFns = scope.srcFns;
    serviceStrictEnv = false;
    if (!json) {
      process.stderr.write(`name llm-fill: --only src selected ${String(scope.srcModuleCount)}/${String(scope.totalModuleCount)} module(s)\n`);
    }
  } else {
    analysis = await buildAnalysis(hbc);
  }
  const store = OverlayStore.load(storePath, hbc);
  const service = new NameService(analysis, store, { strictEnv: serviceStrictEnv });
  const frames = rawFrameBodies(analysis, { strictEnv: serviceStrictEnv });
  const backend = llmFillBackend(argv, json);
  const preparedForRender = prepareModule(bytes, { strictEnv: false });
  const renderFn = (fn: number): string => decompileFunction(bytes, fn, { strictEnv: false, prepared: preparedForRender }).code;

  const totalFnsToConsider = allowedFns !== null ? allowedFns.size : analysis.module.functions.length;
  let fnsConsidered = 0;
  const collectionProgressEvery = Math.max(1, Math.floor(totalFnsToConsider / 20));
  const targets: NamePassTarget[] = [];
  for (let fn = 0; fn < analysis.module.functions.length; fn++) {
    if (allowedFns !== null && !allowedFns.has(fn)) continue;
    fnsConsidered += 1;
    targets.push(...(perRegister ? llmFillTargetsForFnPerRegister(frames, store, fn, renderFn) : llmFillTargetsForFn(frames, store, fn, renderFn)));
    if (!json && (fnsConsidered % collectionProgressEvery === 0 || fnsConsidered === totalFnsToConsider)) {
      process.stderr.write(`name llm-fill: collecting ${String(fnsConsidered)}/${String(totalFnsToConsider)} function(s) (${String(targets.length)} target(s) so far)\n`);
    }
  }
  if (!json) process.stderr.write(`name llm-fill: ${String(targets.length)} target(s) collected, starting the naming pass\n`);

  const onProgress = json
    ? undefined
    : (p: { readonly index: number; readonly total: number; readonly target: NamePassTarget }): void => {
        const t = p.target;
        const label = "regs" in t ? `fn ${String(t.fn)} (${String(t.regs.length)} reg(s))` : `fn ${String(t.context["fn"])} r${String(t.context["reg"])}`;
        process.stderr.write(`name llm-fill: target ${String(p.index + 1)}/${String(p.total)}: ${label}\n`);
      };

  const result = await runNamePass(targets, {
    backend,
    service,
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(onProgress !== undefined ? { onProgress } : {}),
  });
  store.save(storePath);
  const named = namedCount(result.outcomes);
  const summary = {
    targets: targets.length,
    named,
    droppedUnknownNames: result.droppedUnknownNames,
    tokensUsed: result.tokensUsed,
    stoppedAtBudget: result.stoppedAtBudget,
    equiv: result.equiv.verdict,
  };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    process.stdout.write(
      `named ${String(named)}/${String(targets.length)} targets (tokens ${String(result.tokensUsed)}, equiv ${result.equiv.verdict}` +
        `${result.stoppedAtBudget ? ", budget-stopped" : ""})\n`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// `hbc2js readability rewrite <input.hbc> --fn N --code <file>` — spec 28
// section 9.7's `readability rewrite` verb, landing 2. The candidate comes
// from a FILE, not from the network: whoever produced it (the Haiku backend,
// another agent, a human) is irrelevant to the gate, which only ever asks the
// equivalence oracle. Exit 0 = accepted, 1 = rejected, 2 = usage.
// ---------------------------------------------------------------------------
async function runReadabilityRewrite(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability rewrite <input.hbc> --fn N --code <candidate.js> [--evidence <text>] [--out <sidecar.json>] [--out-js <file>] [--fuzz N] [--json]",
      2,
      json,
    );
  }
  const fnRaw = flagValue(argv, "--fn");
  const codePath = flagValue(argv, "--code");
  if (fnRaw === undefined || codePath === undefined) {
    fail(ErrorCode.E_USAGE, "readability rewrite needs --fn <index> and --code <candidate.js>", 2, json);
  }
  const fn = Number(fnRaw);
  if (!Number.isInteger(fn) || fn < 0) fail(ErrorCode.E_USAGE, `readability rewrite --fn must be a function index, got ${String(fnRaw)}`, 2, json);
  const fuzzRaw = flagValue(argv, "--fuzz");
  const faithful = decompile(readFileSync(hbc)).code;
  const proposal: RewriteProposal = {
    fn,
    code: readFileSync(codePath as string, "utf8"),
    confidence: "med",
    evidence: flagValue(argv, "--evidence") ?? `${codePath as string}`,
  };
  const attempt = await gateRewrite(proposal, {
    faithfulCode: faithful,
    hbcPath: hbc,
    outputPath: flagValue(argv, "--out-js") ?? `${hbc}.js`,
    ...(fuzzRaw !== undefined ? { fuzz: Number(fuzzRaw) } : {}),
  });
  const outJs = flagValue(argv, "--out-js");
  if (attempt.accepted && outJs !== undefined) writeFileSync(outJs, attempt.code);
  const sidecar = flagValue(argv, "--out");
  if (attempt.record !== undefined && sidecar !== undefined) writeFileSync(sidecar, rewriteSidecar([attempt.record]));
  if (json) {
    process.stdout.write(`${JSON.stringify({ fn, verdict: attempt.verdict, accepted: attempt.accepted, detail: attempt.detail, equiv: attempt.proof ?? null })}\n`);
  } else {
    process.stdout.write(`${attempt.verdict} — ${attempt.detail}\n`);
    if (!attempt.accepted) process.stdout.write("the faithful decompile is unchanged\n");
  }
  return attempt.accepted ? 0 : 1;
}

// ---------------------------------------------------------------------------
// `hbc2js readability review <input.hbc> [--adversarial]` — spec 28 section
// 9.7's `readability review` verb (landing 5). Reviews the LLM-sourced
// suggestions already sitting in the overlay store (section 1d's queue);
// `--adversarial` runs section 1b step 8's re-check over the high-value ones
// (security-relevant via `--security-relevant fn:reg,...`, or `high`
// confidence) and demotes any `misleading` verdict in place. Never touches
// the network on its own -- `--backend haiku` is the only path that can, same
// as `name llm-fill`.
// ---------------------------------------------------------------------------
function parseSecurityRelevantFlag(argv: readonly string[]): ReadonlySet<string> {
  const raw = flagValue(argv, "--security-relevant");
  if (raw === undefined || raw.trim() === "") return new Set();
  const out = new Set<string>();
  for (const pair of raw.split(",")) {
    const [fnRaw, regRaw] = pair.split(":");
    const fn = Number(fnRaw);
    const reg = Number(regRaw);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) continue;
    out.add(bindingKey(regId(fn, reg)));
  }
  return out;
}

async function runReadabilityReview(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const adversarial = argv.includes("--adversarial");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability review <input.hbc> [--adversarial] [--backend haiku|replay|heuristic] [--recording <file>] [--security-relevant fn:reg,...] [--store <path>] [--json]",
      2,
      json,
    );
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const suggested = store.search({ source: "llm" });

  let flagged = 0;
  if (adversarial && suggested.length > 0) {
    const backend = llmFillBackend(argv, json);
    const securityRelevant = parseSecurityRelevantFlag(argv);
    const targets = suggested.map((r) => ({
      targetId: bindingKey(r.id),
      proposedName: r.name,
      confidence: r.confidence,
      evidence: r.evidence,
      securityRelevant: securityRelevant.has(bindingKey(r.id)),
    }));
    const verdicts = await runAdversarialRecheck(targets, backend);
    const byId = new Map(suggested.map((r) => [bindingKey(r.id), r]));
    for (const v of verdicts) {
      if (!v.misleading) continue;
      const record = byId.get(v.targetId);
      if (record === undefined) continue;
      const flaggedEvidence = `[flagged: misleading] ${v.rationale} (was: ${record.evidence})`;
      if (store.demote(record.id, { confidence: "low", evidence: flaggedEvidence }) !== null) flagged += 1;
    }
    store.save(storePath);
  }
  const summary = { reviewed: suggested.length, adversarial, flagged };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else process.stdout.write(`reviewed ${String(suggested.length)} suggested name(s)${adversarial ? `, flagged ${String(flagged)} misleading` : ""}\n`);
  return 0;
}

async function runReadabilityAgentCmd(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write(
      "Usage: hbc2js readability agent <project> --module M | --fn N | --file <path> --hbc <bundle.hbc> [--llm-backend <id>] [--model <m>] [--max-turns N] [--budget-tokens N] [--json]\n",
    );
    return argv.includes("--help") ? 0 : 2;
  }
  const moduleRaw = flagValue(argv, "--module");
  const fnRaw = flagValue(argv, "--fn");
  const file = flagValue(argv, "--file");
  const scope = {
    ...(moduleRaw !== undefined ? { module: Number(moduleRaw) } : {}),
    ...(fnRaw !== undefined ? { fn: Number(fnRaw) } : {}),
    ...(file !== undefined ? { file } : {}),
  };
  if (Object.keys(scope).length !== 1) {
    fail(ErrorCode.E_USAGE, "readability agent needs exactly one of --module <id>, --fn <id>, --file <path>", 2, json);
  }
  const hbc = flagValue(argv, "--hbc");
  const llmBackend = flagValue(argv, "--llm-backend");
  const model = flagValue(argv, "--model");
  const maxTurnsRaw = flagValue(argv, "--max-turns");
  const budgetRaw = flagValue(argv, "--budget-tokens");
  try {
    const result = await runReadabilityAgent({
      projectDir,
      scope,
      ...(hbc !== undefined ? { hbc } : {}),
      ...(llmBackend !== undefined ? { llmBackend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTurnsRaw !== undefined ? { maxTurns: Number(maxTurnsRaw) } : {}),
      ...(budgetRaw !== undefined ? { budgetTokens: Number(budgetRaw) } : {}),
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`${result.resultText}\n`);
      process.stdout.write(`--- end-of-run check ---\n`);
      process.stdout.write(`tool calls: ${String(result.toolCalls)}\n`);
      process.stdout.write(`wrote ${String(result.written.length)} suggestion(s) (all tier:suggested)\n`);
      for (const item of result.written) {
        if (item.kind === "name") process.stdout.write(`  name: ${item.bindingId} -> ${item.name}\n`);
      }
      if (result.equiv !== undefined) process.stdout.write(`tree equiv: ${result.equiv.verdict} — ${result.equiv.why}\n`);
      process.stdout.write(`tokens in/out: ${String(result.usage.tokensIn ?? 0)}/${String(result.usage.tokensOut ?? 0)}\n`);
    }
    // item 3d: zero tool calls (or a crashed/timed-out child) is a failure,
    // not a quiet success -- `result.exitCode` already folds both in.
    return result.exitCode === 0 ? 0 : 1;
  } catch (e) {
    const message = e instanceof AgentDriverError || e instanceof Error ? e.message : String(e);
    if (json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js readability agent: ${message}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js query <verb> …` — docs/specs/10-artifact-format.md §3. A thin
// formatting wrapper over `ArtifactService`; the caps + truncation markers
// here are the CLI's own presentation of §3.1's bounds, never a second
// source of truth for them (the service already slices to the cap).
// ---------------------------------------------------------------------------
function edgeLine(e: {
  readonly fn: number | string;
  readonly file: string | null;
  readonly line: number | null;
  readonly kind: string;
  readonly why?: string;
  readonly confidence?: "points-to";
  readonly exportName?: string;
  readonly module?: number;
}): string {
  const loc = e.file !== null && e.line !== null ? `${e.file}:${e.line}` : "";
  const target = typeof e.fn === "number" ? `fn:${e.fn}` : e.fn;
  const why = e.why !== undefined ? ` why:${e.why}` : "";
  // §14.4: a points-to edge is marked so it can never read as a direct edge.
  const pt = e.confidence === undefined ? "" : ` confidence:${e.confidence} via:m:${e.module ?? "-"}.${e.exportName ?? "-"}`;
  return [target, loc, e.kind + why + pt].filter((s) => s.length > 0).join(" ");
}

/** `query object-tables` text output shows at most this many members per
 *  table before `… (+n more)` — the inventory is a map of the bundle, not a
 *  dump (spec 10 §3.1). */
const MEMBER_LINES = 20;

function runQuery(argv: readonly string[]): void {
  const verb = argv[0];
  const rest = argv.slice(1).filter((a) => a !== "--all" && a !== "--json");
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  const hbc = flagValue(argv, "--hbc");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "query <verb> --artifact <dir> …", 2, json);

  let svc: ArtifactService;
  try {
    svc = new ArtifactService(artifactDir, hbc !== undefined ? { hbc } : {});
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "fn") {
      const summary = svc.fn(Number(positional[0]));
      if (json) {
        process.stdout.write(JSON.stringify(summary) + "\n");
      } else {
        process.stdout.write(
          [
            `fn:${summary.fn} name:${summary.name ?? "-"} overlayName:${summary.overlayName ?? "-"}`,
            `module:${summary.module ?? "-"} file:${summary.file ?? "-"}${summary.lines !== null ? `:${summary.lines[0]}-${summary.lines[1]}` : ""}`,
            `params:${summary.params} kind:${summary.kind}`,
            `edges in:${summary.edgesIn} out:${summary.edgesOut} native:${summary.nativeSurfaceCount}`,
            ...(summary.degraded !== null ? [`! degraded: ${summary.degraded}`] : []),
          ].join("\n") + "\n",
        );
      }
    } else if (verb === "who-calls" || verb === "calls-from") {
      const fn = Number(positional[0]);
      const result = verb === "who-calls" ? svc.whoCalls(fn, { all }) : { ...svc.callsFrom(fn, { all }), unknownInScope: undefined };
      if (json) {
        process.stdout.write(JSON.stringify(result) + "\n");
      } else {
        for (const e of result.rows) process.stdout.write(`${edgeLine(e)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if ("unknownInScope" in result && result.unknownInScope !== undefined) process.stdout.write(`unknown-callee edges in scope: ${result.unknownInScope}\n`);
      }
    } else if (verb === "who-calls-by-name") {
      // `who-calls-by-name <fn:N>` or `who-calls-by-name --name X` (§14).
      const nameArg = flagValue(argv, "--name");
      const fnArg = positional[0];
      let result;
      if (nameArg !== undefined) {
        result = svc.whoCallsByName({ name: nameArg }, { all });
      } else if (fnArg !== undefined) {
        const fn = fnArg.startsWith("fn:") ? Number(fnArg.slice(3)) : Number(fnArg);
        result = svc.whoCallsByName({ fn }, { all });
      } else {
        fail(ErrorCode.E_USAGE, "query who-calls-by-name <fn:N | --name X> …", 2, json);
        return;
      }
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const n of result.names) {
          if (n.ambiguous) process.stdout.write(`! name "${n.name}" ambiguous: ${n.why}\n`);
          else if (n.sid === null) process.stdout.write(`- name "${n.name}": ${n.why}\n`);
          else process.stdout.write(`# name "${n.name}" (sid:${n.sid})\n`);
        }
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} name:${r.name} ${r.role} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"} confidence:${r.confidence}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if (result.excludedModule !== null) process.stdout.write(`excluded exporting module: ${result.excludedModule}\n`);
      }
    } else if (verb === "object-tables") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.objectTables({
        ...(num("--min-props") !== undefined ? { minProps: num("--min-props")! } : {}),
        ...(num("--string-ratio") !== undefined ? { stringRatio: num("--string-ratio")! } : {}),
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--min-matched") !== undefined ? { minMatched: num("--min-matched")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        ...(flagValue(argv, "--key") !== undefined ? { key: flagValue(argv, "--key")! } : {}),
        ...(flagValue(argv, "--value") !== undefined ? { value: flagValue(argv, "--value")! } : {}),
        ...(all ? { limit: Number.MAX_SAFE_INTEGER } : {}),
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const t of result.tables) {
          process.stdout.write(`fn ${t.fn} @${t.offset}  module ${t.module ?? "-"}  keys=${t.members.length} strings=${t.strings} matched=${t.matched}\n`);
          for (const m of t.members.slice(0, MEMBER_LINES)) {
            process.stdout.write(`  ${m.key}: ${m.kind === "string" ? m.value : m.kind === "computed" ? "<computed>" : `<${m.kind}>`}\n`);
          }
          if (t.members.length > MEMBER_LINES) process.stdout.write(`  … (+${t.members.length - MEMBER_LINES} more)\n`);
        }
        const tl = truncationLine(result.total, result.tables.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "template-injections") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.templateInjections({
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        all,
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          process.stdout.write(
            `fn:${r.fn} @${r.offset} module:${r.module ?? "-"} kind:${r.kind} subs-in-quotes:${r.substitutions}/${r.nSubs} ${r.quote}\n  …${r.prefix}${r.quote}[${r.substitutions} sub${r.substitutions === 1 ? "" : "s"}]${r.quote}${r.suffix}…\n`,
          );
        }
        const tl = truncationLine(result.total, result.rows.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "string") {
      const sid = Number(positional[0]);
      const showFull = argv.includes("--full");
      const { value, uses } = svc.string(sid);
      if (json) {
        process.stdout.write(JSON.stringify({ value, uses }) + "\n");
      } else {
        if (value === undefined) process.stdout.write(`sid:${sid} <no such string>\n`);
        else if ("v" in value) process.stdout.write(`${value.v}\n`);
        else process.stdout.write(showFull ? `${value.head}… [truncated, len:${value.len} sha256:${value.sha256}]\n` : `${value.head}… [head only, len:${value.len}; use --full]\n`);
        for (const u of uses.rows) process.stdout.write(`fn:${u.fn} ${u.role} n:${u.n} module:${svc.moduleOfFn(u.fn) ?? "-"}\n`);
        if (value !== undefined && uses.total === 0) process.stdout.write(`no rows: no function loads sid ${sid} by operand (it may live only in an object/array literal)\n`);
        const tl = truncationLine(uses.total, uses.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "string-uses") {
      const sid = Number(positional[0]);
      const fnFlag = flagValue(argv, "--fn");
      const result = svc.stringUseSites(sid, { ...(fnFlag !== undefined ? { fn: Number(fnFlag) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.fnName ?? "-"} pc:${r.pc} ${r.opcode} ${r.role} module:${r.moduleId ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no use sites of sid ${sid}${fnFlag !== undefined ? ` in fn ${fnFlag}` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "string-grep") {
      const grep = svc.stringGrep(positional[0] as string, { all });
      // F12: the functions and modules that load each string, so an agent
      // doesn't have to run `query string` once per sid.
      const result = {
        ...grep,
        rows: grep.rows.map((r) => {
          const fns = [...new Set(svc.string(r.sid).uses.rows.map((u) => u.fn))];
          const modules = [...new Set(fns.map((f) => svc.moduleOfFn(f)).filter((m): m is number => m !== null))];
          return { ...r, fns, modules };
        }),
      };
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.sid}  ${r.head}  ${r.uses}  fns:${r.fns.join(",") || "-"}  modules:${r.modules.join(",") || "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no string in this artifact's string table contains ${JSON.stringify(positional[0])}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "global-uses") {
      const result = svc.globalUses(positional[0] as string, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.access} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no function reads or writes the global ${JSON.stringify(positional[0])} by name (a call through an alias or a property of another object is not counted)\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "native" && ["modules", "module", "seams", "manifest", "resources"].includes(positional[0] ?? "")) {
      // spec 27 §L5: `query native modules|module <X>|seams|manifest|
      // resources`, over the native/ tables (L1-L4) — a DIFFERENT surface
      // from the legacy `query native --fn N` branch below (that one is
      // spec 10's own JS-side host-access surface, `native.jsonl`; this one
      // reads `native/*.jsonl` -- the APK-ingested tables). Distinguished by
      // the first positional token so both stay reachable.
      const sub = positional[0];
      if (sub === "modules") {
        const result = svc.nativeModules({ all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const m of result.rows) process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} firstParty:${m.firstParty ?? "-"} methods:${m.methods.length}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "module") {
        const x = positional[1];
        if (x === undefined) fail(ErrorCode.E_USAGE, "query native module <X> --artifact <dir>", 2, json);
        const result = svc.nativeModule(x as string);
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write(`no such native module: ${x}\n`);
        else {
          const m = result.module;
          process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} implClass:${m.implClass} nameEvidence:${m.nameEvidence} firstParty:${m.firstParty ?? "-"}\n`);
          for (const meth of m.methods) process.stdout.write(`  method ${meth.jsName} -> ${meth.nativeMethod}\n`);
          for (const s of result.seams) process.stdout.write(`  seam ${s.key} status:${s.status}\n`);
        }
      } else if (sub === "seams") {
        const status = flagValue(argv, "--status");
        const firstParty = argv.includes("--first-party") ? true : undefined;
        const result = svc.seams({
          ...(status !== undefined ? { status: status as "linked" | "js-only" | "native-only" } : {}),
          ...(firstParty !== undefined ? { firstParty } : {}),
          all,
        });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const s of result.rows) process.stdout.write(`${s.key} status:${s.status} jsName:${s.jsName ?? "-"} native:${s.native?.module ?? "-"} firstParty:${s.firstParty ?? "-"}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "manifest") {
        const result = svc.nativeManifest();
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write("no native side ingested into this artifact\n");
        else process.stdout.write(`package:${result.package ?? "-"} versionName:${result.versionName ?? "-"} versionCode:${result.versionCode ?? "-"} permissions:${result.permissions.length} components:${result.components.length}\n`);
      } else {
        const key = flagValue(argv, "--key");
        if (key === undefined) fail(ErrorCode.E_USAGE, "query native resources --key <re> --artifact <dir>", 2, json);
        const result = svc.nativeResources(key as string, { all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const r of result.rows) process.stdout.write(`${r.key} = ${JSON.stringify(r.value)} [${r.config}]\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      }
    } else if (verb === "native") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.native({ ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.surface} ${r.name} n:${r.n}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "module") {
      const result = svc.module(Number(positional[0]));
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else
        process.stdout.write(
          `file:${result.file ?? "-"}\ndeps:${result.deps.join(",") || "-"}\ndependents:${result.dependents.join(",") || "-"}\nownedFnCount:${result.ownedFnCount}\n`,
        );
    } else if (verb === "source") {
      const fn = Number(positional[0]);
      const linesArg = flagValue(argv, "--lines");
      const range = linesArg !== undefined ? (linesArg.split("-").map(Number) as [number, number]) : undefined;
      process.stdout.write(svc.source(fn, range) + "\n");
    } else {
      fail(ErrorCode.E_USAGE, "query <fn|who-calls|who-calls-by-name|calls-from|string|string-uses|string-grep|global-uses|native|object-tables|template-injections|module|source> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

// ---------------------------------------------------------------------------
// `hbc2js project <verb> …` — docs/specs/11-project-store.md §3, §7 step 5.
// A thin formatting wrapper over `ProjectService`, same split as `query`'s
// CLI is over `ArtifactService` — the caps/truncation markers here present
// `ProjectService`'s already-bounded row sets, never a second source of
// truth for the §3.1 caps.
// ---------------------------------------------------------------------------
function requireProv(argv: readonly string[], json: boolean): Provenance {
  const source = flagValue(argv, "--prov-source");
  const who = flagValue(argv, "--prov-who");
  const run = flagValue(argv, "--prov-run");
  if (source === undefined || who === undefined || !["human", "llm", "tool"].includes(source)) {
    fail(ErrorCode.E_USAGE, "project <write-verb>: needs --prov-source <human|llm|tool> --prov-who <id> [--prov-run <id>]", 2, json);
  }
  return { source: source as Provenance["source"], who, ...(run !== undefined ? { run } : {}) };
}

/** `--evidence ref=role` (repeatable); `=` is unambiguous against the ref
 *  vocabulary's own `:`-separated prefixes (`fn:`/`reg:F:R`/`sid:`/`mod:`/
 *  `trace:`/`fuzz:`/`repro:`, none of which contain `=`). */
function parseEvidence(argv: readonly string[]): readonly EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--evidence" && i + 1 < argv.length) {
      const raw = argv[i + 1] as string;
      const eq = raw.indexOf("=");
      refs.push(eq >= 0 ? { ref: raw.slice(0, eq), role: raw.slice(eq + 1) } : { ref: raw, role: "context" });
    }
  }
  return refs;
}

function annotationLine(row: AnnotationRow): string {
  if (row.type === "tag") return `tag ${row.record.tag} ${provLine(row.record.prov)}${row.record.note !== undefined ? ` "${row.record.note}"` : ""}`;
  if (row.type === "comment") return `comment${row.record.range !== undefined ? ` L${row.record.range.line}` : ""} "${row.record.body.slice(0, 60)}"`;
  const rf: ResolvedFinding = row.record;
  return `finding#${rf.record.rid} ${rf.record.severity} ${rf.status} "${rf.record.claim.slice(0, 40)}"`;
}

function provLine(prov: Provenance): string {
  return prov.run !== undefined ? `${prov.source}@${prov.run}` : prov.source;
}

function runProject(argv: readonly string[]): void {
  const verb = argv[0];
  const sub = argv[1];
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "project <verb> --artifact <dir> …", 2, json);

  let artifact: ArtifactService;
  let svc: ProjectService;
  try {
    artifact = new ArtifactService(artifactDir);
    svc = new ProjectService(artifactDir, artifact);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const rest = argv.slice(verb === "tag" || verb === "finding" || verb === "bookmark" || verb === "comment" ? 2 : 1);
  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "for-fn") {
      const result = svc.forFn(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${annotationLine(r)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "tag" && sub === "set") {
      const target = positional[0] as string;
      const tag = positional[1] as Tag;
      const note = flagValue(argv, "--note");
      const prov = requireProv(argv, json);
      const result = svc.setTag(target, tag, prov, note !== undefined ? { note } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "tag" && sub === "get") {
      const result = svc.tagsOn(positional[0] as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.tag} ${provLine(r.prov)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "findings") {
      const tag = flagValue(argv, "--tag");
      const severity = flagValue(argv, "--severity");
      const status = flagValue(argv, "--status");
      const result = svc.findings(
        { ...(tag !== undefined ? { tag: tag as Tag } : {}), ...(severity !== undefined ? { severity: severity as Severity } : {}), ...(status !== undefined ? { status: status as FindingStatus } : {}) },
        { all },
      );
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const rf of result.rows) process.stdout.write(`#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} "${rf.record.claim.slice(0, 40)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "finding" && sub === "show") {
      const rf = svc.finding(positional[0] as string);
      if (rf === null) fail(ErrorCode.E_USAGE, `finding show: no such finding ${positional[0]}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(rf) + "\n");
      else {
        process.stdout.write(`finding#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} valid:${rf.valid}\n`);
        process.stdout.write(`claim: ${rf.record.claim}\n`);
        for (const e of rf.refs) process.stdout.write(`evidence ${e.ref.ref} [${e.ref.role}] resolved:${e.resolved}\n`);
      }
    } else if (verb === "finding" && sub === "add") {
      const target = positional[0] as string;
      const claim = flagValue(argv, "--claim") ?? "";
      const severity = (flagValue(argv, "--severity") ?? "low") as Severity;
      const cwe = flagValue(argv, "--cwe");
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.addFinding({ target, claim, severity, evidence, prov, ...(cwe !== undefined ? { cwe } : {}) });
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "finding" && sub === "set-status") {
      const rid = positional[0] as string;
      const to = positional[1] as FindingStatus;
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.setFindingStatus(rid, to, evidence, prov);
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comment" && sub === "add") {
      const target = positional[0] as string;
      const body = flagValue(argv, "--body") ?? "";
      const rangeArg = flagValue(argv, "--range");
      const prov = requireProv(argv, json);
      const range = rangeArg !== undefined ? (rangeArg.includes(":") ? { line: Number(rangeArg.split(":")[0]), col: Number(rangeArg.split(":")[1]) } : { line: Number(rangeArg) }) : undefined;
      const result = svc.addComment(target, body, prov, range !== undefined ? { range } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comments") {
      const result = svc.comments(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.rid}${r.range !== undefined ? ` L${r.range.line}` : ""} "${r.body.slice(0, 60)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "bookmark" && sub === "add") {
      const target = positional[0] as string;
      const label = flagValue(argv, "--label");
      const prov = requireProv(argv, json);
      const result = svc.addBookmark(target, prov, label !== undefined ? { label } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "bookmarks") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.bookmarks(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.target}${r.label !== undefined ? ` "${r.label}"` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "orphans") {
      const result = svc.orphans({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          const ctxBits = [r.ctx.name, r.ctx.loc, r.ctx.ownerFn].filter((x) => x !== undefined).join(" ");
          process.stdout.write(`${r.kind}#${r.rid} ${r.target}${ctxBits !== "" ? ` [${ctxBits}]` : ""}\n`);
        }
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "conflicts") {
      const result = svc.conflicts({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`conflict#${r.record.rid} ${r.file} ${r.record.target} rids:[${r.record.rids.join(",")}]\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "merge") {
      const otherDir = positional[0];
      if (otherDir === undefined) fail(ErrorCode.E_USAGE, "project merge <otherArtifactDir>", 2, json);
      const result = svc.mergeFrom(otherDir as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else process.stdout.write(`merged ${otherDir}: conflicts:${result.conflictCount}\n`);
    } else if (verb === "stat") {
      const s = svc.stat();
      if (json) process.stdout.write(JSON.stringify(s) + "\n");
      else {
        process.stdout.write(`comments:${s.comments} tags:${s.tags} bookmarks:${s.bookmarks} findings:${s.findings}\n`);
        process.stdout.write(`invalidFindings:${s.invalidFindings} orphans:${s.orphans} conflicts:${s.conflicts}\n`);
      }
    } else {
      fail(
        ErrorCode.E_USAGE,
        "project <for-fn|tag set|tag get|findings|finding show|finding add|finding set-status|comment add|comments|bookmark add|bookmarks|orphans|conflicts|merge <dir>|stat> …",
        2,
        json,
      );
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

/** `hbc2js secrets <verb> --artifact <dir> …` (spec 12 §5). Every verb here
 *  is a read over `SecretsService`'s own bounds (§5's table) — `scan` is the
 *  one verb that writes, and it self-provenances its findings as
 *  `prov.source:"tool"` inside `SecretsService.scan()` (module header), so
 *  unlike `project`'s write verbs this command never needs `--prov-*`
 *  flags. `show`/`hosts`/`paths` need the artifact ROOT `SecretsService`
 *  already resolves against (deliverable 1 of this step's layout fix);
 *  `hosts`/`paths` are honestly empty until the spec-11 tag taxonomy lands
 *  (module header in src/secrets/service.ts) — not a bug in this wiring. */
function runSecrets(argv: readonly string[]): void {
  const verb = argv[0];
  const json = argv.includes("--json");
  const force = argv.includes("--force");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "secrets <verb> --artifact <dir> …", 2, json);

  let svc: SecretsService;
  try {
    // Open the same ArtifactService every other artifact-reading CLI verb
    // opens (e.g. `runProject` above) so a DB-backed (.hbcproj-only, spec 16
    // §2.4) artifact works here too — `SecretsService`'s legacy direct-disk
    // path (no `artifact` passed) only understands `index/strings.json` +
    // `index/string-uses.jsonl` on disk and throws ENOENT against a
    // DB-backed project (docs/BUGS.md `SecretsService` row). Fall back to
    // the legacy path only for the narrow index-only fixtures that have
    // neither a `manifest.json` nor a `.hbcproj` — `ArtifactService` cannot
    // open those at all (module header, src/secrets/service.ts).
    let artifact: ArtifactService | undefined;
    try {
      artifact = new ArtifactService(artifactDir);
    } catch {
      artifact = undefined;
    }
    svc = new SecretsService(artifact !== undefined ? { artifactDir, artifact } : { artifactDir });
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = argv.slice(1).filter((a) => !a.startsWith("--"));

  try {
    if (verb === "scan") {
      const summary = svc.scan({ force });
      if (json) process.stdout.write(JSON.stringify(summary) + "\n");
      else {
        process.stdout.write(
          `secrets scan: ${summary.new} new, ${summary.cached} cached, ${summary.skippedRefuted} refuted-skipped, ` +
            `${summary.total} strings scanned (${summary.wallTimeMs}ms)\n`,
        );
      }
    } else if (verb === "report") {
      const lines = svc.report();
      if (json) process.stdout.write(JSON.stringify({ lines }) + "\n");
      else for (const l of lines) process.stdout.write(`${l}\n`);
    } else if (verb === "list") {
      const category = flagValue(argv, "--category");
      const tier = flagValue(argv, "--tier");
      const rows = svc.list({ ...(category !== undefined ? { category } : {}), ...(tier !== undefined ? { tier: tier as SecretTier } : {}) });
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        for (const r of rows) {
          const patternId = r.ctx.patternId ?? "";
          const uses = r.evidence.filter((e) => e.role === "use-site").length;
          process.stdout.write(`#${r.id} ${r.ctx.tier ?? "-"} ${r.severity} ${r.target} uses:${uses} ${patternId}\n`);
        }
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "show") {
      const id = positional[0];
      if (id === undefined) fail(ErrorCode.E_USAGE, "secrets show <finding-id> --artifact <dir>", 2, json);
      const row = svc.list().find((r) => r.id === id);
      if (row === undefined) fail(ErrorCode.E_USAGE, `secrets show: no such finding ${id}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(row) + "\n");
      else {
        process.stdout.write(`finding#${row!.id} ${row!.ctx.tier ?? "-"} ${row!.severity} ${row!.status} ${row!.target}\n`);
        for (const e of row!.evidence) {
          const span = e.span !== undefined ? ` span=[${e.span[0]},${e.span[1]}]` : "";
          process.stdout.write(`evidence ${e.ref} [${e.role}]${span}${e.note !== undefined ? ` ${e.note}` : ""}\n`);
        }
      }
    } else if (verb === "hosts") {
      const rows = svc.hosts();
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.host}  paths:${r.paths}  fns:${r.fns}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no http(s):// or ws(s):// URL literals in this artifact's string table\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "paths") {
      const host = positional[0];
      if (host === undefined) fail(ErrorCode.E_USAGE, "secrets paths <host> --artifact <dir>", 2, json);
      const rows = svc.paths(host as string);
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.path}  fn:${r.fn >= 0 ? r.fn : "-"}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no URL literal with host ${String(host)} (see hbc2js secrets hosts)\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else {
      fail(ErrorCode.E_USAGE, "secrets <scan [--force]|report|list [--category c] [--tier t]|show <id>|hosts|paths <host>> --artifact <dir> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

async function runRender(argv: readonly string[]): Promise<void> {
  const hbc = flagValue(argv, "--hbc") ?? argv.find((a) => !a.startsWith("-") && a.endsWith(".hbc"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, "render --hbc <input.hbc> [--fn N] [--store <path>] [--out <file>]", 2, false);
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const svc = new NameService(await buildAnalysis(hbc), store);
  const fnStr = flagValue(argv, "--fn");
  const out = svc.render(fnStr !== undefined ? { fn: Number(fnStr) } : {});
  for (const c of out.collisions) {
    process.stderr.write(`hbc2js render: collision in fn ${c.id.fn}: wanted "${c.wanted}", emitted "${c.rendered}"\n`);
    store.flagCollision(c.id, c.rendered);
  }
  if (out.collisions.length > 0) store.save(storePath);
  const outPath = flagValue(argv, "--out");
  if (outPath !== undefined) writeFileSync(outPath, out.code);
  else process.stdout.write(out.code);
  process.exit(0);
}

interface RenderModulesArgs {
  readonly hbc: string;
  readonly outDir: string;
  readonly tier: ReadableTier;
  readonly namesPath?: string;
  readonly only: "components" | "src" | "single";
  readonly moduleId?: number;
  readonly limit?: number;
  readonly overwrite: boolean;
}

async function runRenderModulesCore(args: RenderModulesArgs): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.hbc);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.hbc}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  const moduleName = basename(args.hbc);
  const jsxTier = args.tier === "jsx";
  const passesOpt = jsxTier ? { optIn: ["jsx-recover"] } : {};

  // ONE parse + ONE analysis for the whole batch: `splitProject` builds both
  // and exposes them (`SplitResult.module`/`.analysis`) precisely so a
  // caller doing more work against the same bytes never repeats them
  // (src/split/index.ts's own comment on that field; docs/BUGS.md
  // 2026-09-03 "index build 51.4% of decompile" was ~78% this exact gap).
  const splitResult = splitProject(bytes, { moduleName, ...(jsxTier ? { passes: passesOpt, jsx: true } : {}) });
  writeSplitResult(splitResult, args.outDir);
  writeArtifact({ bytes, splitResult, outDir: args.outDir, passes: passesOpt, strictEnv: false, form: "flat", overwrite: args.overwrite });
  const modulesIndex = JSON.parse(readFileSync(join(args.outDir, "index", "modules.json"), "utf8")) as ModulesIndex;

  let selectedIds: number[];
  if (args.only === "single") {
    if (args.moduleId === undefined) fail(ErrorCode.E_USAGE, "render-module requires --module N", 2, false);
    selectedIds = [args.moduleId];
  } else if (args.only === "components") {
    selectedIds = modulesIndex.modules.filter((m) => m.rendersJsx).map((m) => m.id);
  } else {
    // --only src: `computeSrcScope` runs its OWN splitProject+deps+segregate
    // call to classify modules (a second, separate parse -- it needs the
    // dependency classifier this batch does not otherwise build) but that
    // cost is paid ONCE for the whole selection step, never inside the
    // per-module render loop below.
    const scope = await computeSrcScope(args.hbc, bytes, { moduleName });
    const srcModuleIds = new Set<number>();
    for (const [fnStr, modId] of Object.entries(modulesIndex.fnOwnership)) {
      if (scope.srcFns.has(Number(fnStr))) srcModuleIds.add(modId);
    }
    selectedIds = modulesIndex.modules.filter((m) => srcModuleIds.has(m.id)).map((m) => m.id);
  }
  if (args.limit !== undefined) selectedIds = selectedIds.slice(0, args.limit);

  const store = args.namesPath !== undefined ? OverlayStore.load(args.namesPath, args.hbc) : undefined;
  const modulesJsonPath = join(args.outDir, "MODULES.json");
  const modulesJson = JSON.parse(readFileSync(modulesJsonPath, "utf8")) as {
    modules: { id: number; file: string; [k: string]: unknown }[];
    [k: string]: unknown;
  };
  const fileById = new Map(modulesJson.modules.map((m) => [m.id, m.file]));

  mkdirSync(join(args.outDir, "readable"), { recursive: true });
  let rendered = 0;
  let stubbed = 0;
  const readableByModuleId = new Map<number, string>();
  for (const id of selectedIds) {
    const entry = modulesIndex.modules.find((m) => m.id === id);
    if (entry === undefined || entry.factoryFn === null) continue;
    const out = renderModuleReadable(splitResult.analysis, entry.factoryFn, id, {
      tier: args.tier,
      passes: passesOpt,
      strictEnv: false,
      moduleName,
      ...(store !== undefined ? { store } : {}),
      dependencyAnnotations: { deps: entry.deps.map((d) => d.id) },
    });
    const relPath = `readable/${basename(fileById.get(id) ?? `module_${id}.js`)}`;
    writeFileSync(join(args.outDir, relPath), out.code);
    readableByModuleId.set(id, relPath);
    rendered += 1;
    stubbed += out.decompileDiagnostics;
  }

  modulesJson.modules = modulesJson.modules.map((m) => ({ ...m, readable: readableByModuleId.get(m.id) ?? null }));
  writeFileSync(modulesJsonPath, JSON.stringify(modulesJson, null, 2) + "\n");

  const selectionLabel = args.only === "single" ? `module ${String(args.moduleId)}` : `--only ${args.only}`;
  process.stdout.write(`hbc2js: rendered ${String(rendered)}/${String(modulesIndex.modules.length)} module(s) (${selectionLabel}, tier ${args.tier}) to ${join(args.outDir, "readable")}\n`);
  if (stubbed > 0) {
    process.stderr.write(`hbc2js: ${String(stubbed)} function(s) across the rendered modules could not be decompiled and were stubbed; see W_FUNCTION_STUBBED diagnostics.\n`);
  }
  process.exit(0);
}

function parseTierFlag(argv: readonly string[], usage: string): ReadableTier {
  const tier = flagValue(argv, "--tier") ?? "passes";
  if (tier !== "passes" && tier !== "jsx") fail(ErrorCode.E_USAGE, `${usage}: --tier must be "passes" or "jsx", got ${tier}`, 2, false);
  return tier;
}

async function runRenderModuleCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-module <input.hbc> --module N [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const moduleStr = flagValue(argv, "--module");
  if (moduleStr === undefined || !Number.isInteger(Number(moduleStr))) fail(ErrorCode.E_USAGE, `${usage} (--module N required)`, 2, false);
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-module-")),
    tier: parseTierFlag(argv, "render-module"),
    only: "single",
    moduleId: Number(moduleStr),
    overwrite: argv.includes("--overwrite"),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

async function runRenderModulesCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-modules <input.hbc> --only components|src [--limit N] [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const only = flagValue(argv, "--only") ?? "components";
  if (only !== "components" && only !== "src") fail(ErrorCode.E_USAGE, `${usage} (--only must be "components" or "src", got ${only})`, 2, false);
  const limitStr = flagValue(argv, "--limit");
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-modules-")),
    tier: parseTierFlag(argv, "render-modules"),
    only,
    overwrite: argv.includes("--overwrite"),
    ...(limitStr !== undefined ? { limit: Number(limitStr) } : {}),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

/** Subcommands whose own `--help` `help <command>` forwards to. */
const HELP_COMMANDS: readonly string[] = [
  "export", "setup-vm", "equiv", "decompile", "disasm", "modules", "query", "project", "secrets", "segregate",
  "check-bundle", "sizediff", "seams", "trace-prop", "screens", "actions", "init", "mcp-server", "deps", "gate", "sweep",
  "hbcproj", "name", "readability", "render", "render-module", "render-modules", "device", "ui-server",
];

/** Whole-bundle commands: queue on a heavy slot (src/util/heavy-lock.ts, F6),
 *  then re-run with a bigger heap when the bundle needs one (F2), else run
 *  here. Bundles under HBC2JS_HEAVY_MIN_BYTES (default 8 MB, about 2.4 GB of heap) skip the queue. */
function heavyEntry(cmd: string, argv: readonly string[], input: string | undefined, bytesPerByte: number, runHere: () => void, onChildExit: (code: number) => void): void {
  let size = 0;
  try {
    if (input !== undefined) size = statSync(input).size;
  } catch {
    /* the command reports the missing input */
  }
  const minBytes = Number(process.env.HBC2JS_HEAVY_MIN_BYTES ?? 8 * 2 ** 20);
  const slot = input !== undefined && !argv.includes("--no-lock") && size >= minBytes ? acquireHeavySlot({ label: `hbc2js ${cmd} ${input}` }) : null;
  const reexec = maybeReexecForHeap(input, bytesPerByte);
  if (reexec === null) {
    runHere();
    return;
  }
  void reexec.then((code) => {
    slot?.release();
    if (code >= 128) {
      process.stderr.write(
        `hbc2js ${cmd}: the re-run with a larger heap died (exit ${code}${code === 134 ? ", most likely out of memory" : ""}); nothing complete was written. ` +
          `Free memory (or raise the cap with an explicit node --max-old-space-size=<MB>) and run again.\n`,
      );
    }
    onChildExit(code);
  });
}

/** `decompile` / the bare `hbc2js <in.hbc>` form: a whole-bundle text run
 *  queues on the heavy slot and sizes its heap; --fn/--json/--help run here. */
function decompileEntry(argv: readonly string[]): void {
  const a = parseDecompileArgs(argv);
  const whole = !a.help && !a.json && a.scopedFn === undefined && a.input !== undefined;
  heavyEntry("decompile", argv, whole ? a.input : undefined, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => runDecompile(argv), (code) => process.exit(code));
}

export function main(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === "help") {
    process.exitCode = runHelpCmd(argv.slice(1), HELP_COMMANDS);
    return;
  }
  if (argv.length >= 2 && argv[1] === "-h") argv[1] = "--help";
  // `hbc2js <cmd> [...] --help`: that command's usage, options and verbs.
  // `hbcproj <sub> --help` and `name <sub> --help` (e.g. llm-fill) are handled by the group's own
  // per-subcommand help, so only intercept the bare `hbcproj --help` / `name --help`.
  const ownSubHelp = (argv[0] === "hbcproj" || argv[0] === "name") && argv[1] !== undefined && !argv[1].startsWith("-");
  if (!ownSubHelp && argv[0] !== undefined && Object.hasOwn(COMMAND_HELP, argv[0]) && argv.slice(1).some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(`${COMMAND_HELP[argv[0]]}\n`);
    return;
  }
  if (argv[0] === "info") argv[0] = "--info";
  if (argv[0] === "setup-vm") {
    process.exitCode = runSetupVm(argv.slice(1));
    return;
  }
  if (argv[0] === "find-string") {
    process.exitCode = runFindString(argv.slice(1));
    return;
  }
  if (argv[0] === "modules") {
    process.exitCode = runModules(argv.slice(1));
    return;
  }
  if (argv[0] === "decompile") {
    decompileEntry(argv.slice(1));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "rewrite") {
    void runReadabilityRewrite(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "review") {
    void runReadabilityReview(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "agent") {
    void runReadabilityAgentCmd(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name" && argv[1] === "llm-fill") {
    void runNameLlmFill(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name") {
    // Every branch of `runNameOverlay` ends in `process.exit`, so the
    // promise is the only thing keeping the loop alive (same shape as
    // `readability rewrite` above).
    void runNameOverlay(argv.slice(1));
    return;
  }
  if (argv[0] === "render") {
    void runRender(argv.slice(1));
    return;
  }
  if (argv[0] === "render-module") {
    void runRenderModuleCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "render-modules") {
    void runRenderModulesCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "query") {
    runQuery(argv.slice(1));
    return;
  }
  if (argv[0] === "project") {
    runProject(argv.slice(1));
    return;
  }
  if (argv[0] === "secrets") {
    runSecrets(argv.slice(1));
    return;
  }
  if (argv[0] === "segregate") {
    process.exitCode = runSegregateCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "export") {
    // Large bundles: re-run once with a heap sized from the bundle
    // (src/util/heap-reexec.ts) instead of OOMing at Node's default.
    const ex = parseExportArgs(argv.slice(1));
    const setCode = (code: number): void => {
      process.exitCode = code;
    };
    heavyEntry("export", argv, ex.help ? undefined : ex.input, 250, () => void runExportCmd(argv.slice(1)).then(setCode), setCode);
    return;
  }
  if (argv[0] === "check-bundle") {
    void runCheckBundleCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "sizediff") {
    void runSizeDiffCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "seams") {
    void runSeamsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "trace-prop") {
    void runTracePropCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "screens") {
    void runScreensCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "actions") {
    void runActionsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "device") {
    process.exitCode = runDevice(argv.slice(1));
    return;
  }
  if (argv[0] === "init") {
    const rest = argv.slice(1);
    heavyEntry("init", rest, initInput(rest), DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => {
      process.exitCode = runInit(rest);
    }, (code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "hbcproj") {
    process.exitCode = runHbcproj(argv.slice(1));
    return;
  }
  if (argv[0] === "ui-server") {
    void runUiServer(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "mcp-server") {
    process.exitCode = runMcpServer(argv.slice(1));
    return;
  }
  if (argv[0] === "disasm") {
    runDisasm(argv.slice(1));
    return;
  }
  if (argv[0] === "equiv") {
    // `equiv --boot` decompiles the whole original like export does: same
    // automatic heap re-run, sized for the boot harness (src/util/heap-reexec.ts).
    const ea = parseEquivArgs(argv.slice(1));
    heavyEntry("equiv --boot", argv, ea.boot && !ea.help ? ea.positional[0] : undefined, BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, () => void runEquiv(argv.slice(1)).then((code) => process.exit(code)), (code) => process.exit(code));
    return;
  }
  if (argv[0] === "gate" || argv[0] === "sweep") {
    void runTierCmd(argv[0], argv.slice(1)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "deps") {
    // `process.exitCode`, not `process.exit()`: a piped stdout is async in
    // Node, and exiting early truncates `--json` output at the 64 KB pipe
    // buffer (docs/BUGS.md; regression test in tests/gate/cli/deps.test.ts).
    void runDepsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  // `hbc2js <input.hbc> [out.js]` is the default command; `--info` and the other
  // subcommands keep their existing behaviour (additive, per this milestone's
  // task boundary).
  if (argv.includes("--list-passes")) {
    process.stdout.write(`${describePasses()}\n`);
    return;
  }
  const first = argv[0];
  if (first !== undefined && !first.startsWith("-") && argv.every((a) => a !== "--info")) {
    decompileEntry(argv);
    return;
  }
  const args = parseArgs(argv);

  if (args.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (args.version) {
    if (args.json) {
      process.stdout.write(JSON.stringify(args.evidence ? versionEvidence(versionReply()) : versionReply()) + "\n");
      process.exit(0);
    }
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  runInfo(args);
}
