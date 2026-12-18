// docs/specs/33-export-boot.md — the export boot proof. The ORIGINAL bundle
// and the EXPORTED tree (re-bundled offline, spec 29 §4.6) both boot under
// spec 31's recording stub host (`boot-equiv.ts`); each trace is projected
// onto the version-independent boot projection (§3) and compared. The
// original is the control: a stub-host gap shows on it first, and is then
// INCONCLUSIVE, never blamed on the export.
//
// L1 scope: phase B1 ("register"), export side in source mode. The factory
// probe arrives as `call __HBC_BOOT_PROBE__ [ev, id]` records: emitted by
// the prelude's wrapped `__d` factories on the original side (§4 a) and by
// the export registry's `r()` under `--instrument=modules` (§4 b).
import { overrideFor } from "./native-manifest.ts";
import { planHost } from "./boot-host/index.ts";
import { PROBE_FN, observeRecords, project, projectRecords, type ProjectOptions, type RunObservation } from "./boot-host/project.ts";
export type { ProjectOptions, RunObservation } from "./boot-host/project.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireBootSource, bootTrace, manifestIsWebpack } from "./boot-equiv.ts";
import type { BootTraceResult } from "./boot-equiv.ts";
import { findAllHermesVms, findHermesVm } from "./hermes-vm.ts";
import { progress } from "../util/progress.ts";
import { findHermesc as findHermescVersion } from "./roundtrip.ts";
import type { Trace, TraceRecord } from "./trace.ts";

export const EXPORT_BOOT_SCHEMA = "export-boot/1" as const;
export type ExportBootVerdict = "EQUIVALENT" | "DIVERGENT" | "INCONCLUSIVE";
export type ExportBootPhase = "register" | "run";

/** §3 item 4's default `--first-native` window over the PROJECTED native
 *  calls (in-factory only). The stub host's own cap is lifted for this
 *  oracle: it counts out-of-factory calls too, which differ by construction
 *  (the export bundle also runs the installed RN's polyfills). */
export const DEFAULT_PROJECTED_NATIVE = 64;
/** §3 B2: the default `--horizon-ms`, in virtual ms. */
export const DEFAULT_HORIZON_MS = 1000;
const HOST_NATIVE_CAP = 1_000_000;

/** BH4: the projection lives in the host (boot-host/project.ts); these two
 *  names stay as shims over \`project()\` for existing callers. */
export function projectBootTrace(trace: Trace | readonly TraceRecord[] | readonly unknown[], opts: ProjectOptions = {}): string[] {
  return projectRecords(trace, opts);
}

export function observeRun(trace: Trace | readonly TraceRecord[] | readonly unknown[]): RunObservation {
  return observeRecords(trace);
}

export interface ExportBootOptions {
  readonly phase?: ExportBootPhase;
  readonly seed?: number;
  readonly horizonMs?: number;
  readonly firstNative?: number;
  readonly vm?: string;
  readonly timeoutMs?: number;
  /** Force the export side into source mode (default: bytecode when a
   *  `hermesc` + same-version VM pair exists). */
  readonly exportExec?: "source" | "bytecode";
  /** Repo whose node_modules supplies the offline Metro toolchain. */
  readonly repoRoot?: string;
}

export interface ExportBootDivergence {
  readonly index: number;
  readonly a: string | null;
  readonly b: string | null;
  /** The export's first factory throw (`throw <id>: <error>`) or top-level
   *  boot error, if any, even when the first mismatch came earlier. */
  readonly exportThrow?: string | null;
}

export interface ExportBootResult {
  readonly schema: typeof EXPORT_BOOT_SCHEMA;
  readonly verdict: ExportBootVerdict;
  readonly phase: ExportBootPhase;
  readonly appKeys: { readonly a: readonly string[]; readonly b: readonly string[] };
  readonly runApplication: { readonly a: string | null; readonly b: string | null };
  readonly factories: { readonly a: number; readonly b: number };
  readonly divergence: ExportBootDivergence | null;
  readonly masked: number;
  readonly exportExec: "source" | "bytecode";
  /** B2 only (empty / 0 in B1): created view names, never props, and the
   *  commit count (Paper root setChildren/manageChildren, Fabric completeRoot). */
  readonly views: { readonly a: readonly string[]; readonly b: readonly string[] };
  readonly commits: { readonly a: number; readonly b: number };
  readonly reason: string | null;
}

interface ExportManifestShape {
  readonly source?: { readonly hbcVersion?: number };
  readonly substitutions?: readonly { readonly boundaryModule: number; readonly replacedModules: readonly number[] }[];
}

/** Ids whose `EXPORT.json` row was substituted (spec 29 §5). */
export function substitutedIds(exportDir: string): Set<number> {
  const m = JSON.parse(readFileSync(join(exportDir, "EXPORT.json"), "utf8")) as ExportManifestShape;
  const ids = new Set<number>();
  for (const s of m.substitutions ?? []) {
    ids.add(s.boundaryModule);
    for (const id of s.replacedModules) ids.add(id);
  }
  return ids;
}

/** One VM for BOTH sides (source mode). The default discovery order starts
 *  at the oldest VM, whose parser predates BigInt literals that decompiled
 *  code can contain (`1n`), so prefer the VM of the bundle's own HBC
 *  version, else the newest one. */
export function pickBootVm(exportDir: string): string | undefined {
  const vms = findAllHermesVms();
  if (vms.length === 0) return undefined;
  let want: number | undefined;
  try {
    want = (JSON.parse(readFileSync(join(exportDir, "EXPORT.json"), "utf8")) as ExportManifestShape).source?.hbcVersion;
  } catch { /* no manifest: newest */ }
  const exact = vms.find((v) => v.hbcVersion === want);
  return (exact ?? vms.reduce((x, y) => (y.hbcVersion > x.hbcVersion ? y : x))).path;
}

export interface BootCompiler {
  readonly version: number;
  /** The pinned `hermesc` (spec 33 §1). */
  readonly hermesc: string;
  /** A VM of the same HBC version, to run its output with `hermes -b`. */
  readonly vm: string;
}

const COMPILER_VERSIONS = [84, 94, 96, 98, 99];

/** Spec 33 §1 (L2): the export side's compiler, a `hermesc` paired with a VM
 *  of the same HBC version. Prefers `version` (the bundle's own), else the
 *  newest pair found. Null when no pair exists: the export side then runs in
 *  source mode and the result says `exportExec:"source"`. */
export function findHermesc(version?: number): BootCompiler | null {
  const order = [...(version !== undefined ? [version] : []), ...[...COMPILER_VERSIONS].reverse()];
  for (const v of order) {
    const c = findHermescVersion(v);
    const vm = findHermesVm(v);
    if (c !== null && vm !== null) return { version: v, hermesc: c.path, vm: vm.path };
  }
  return null;
}

function manifestVersion(exportDir: string): number | undefined {
  try {
    return (JSON.parse(readFileSync(join(exportDir, "EXPORT.json"), "utf8")) as ExportManifestShape).source?.hbcVersion;
  } catch {
    return undefined;
  }
}

// manifestIsWebpack lives in boot-equiv.ts (equiv --boot needs it without
// loading this module); re-exported here for existing callers.
export { manifestIsWebpack } from "./boot-equiv.ts";

function defaultRepoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function errText(r: BootTraceResult): string {
  if (!r.ran) return r.why ?? "no boot trace";
  return r.bootError !== null ? `${r.bootError.name}: ${r.bootError.message}` : "did not reach the end of the top-level IIFE";
}

function enters(p: readonly string[]): number {
  return p.filter((e) => e.startsWith("enter ")).length;
}

function keys(p: readonly string[]): string[] {
  return p.filter((e) => e.startsWith("registerComponent ")).map((e) => e.slice("registerComponent ".length));
}

/** Spec 33 §1: `exportBootProof(original, exportDir, opts)`. Phase
 *  "register" is B1; "run" is B2 (B1 over the longer window, plus the
 *  runApplication key, view-name sequence and commits). */
export async function exportBootProof(original: string, exportDirIn: string, opts: ExportBootOptions = {}): Promise<ExportBootResult> {
  const exportDir = resolve(exportDirIn); // 0.1.2 benchmark b2: relative dirs reached createRequire
  const phase = opts.phase ?? "register";
  const seed = opts.seed ?? 0;
  const vm = opts.vm ?? pickBootVm(exportDir);
  const traceOpts = { seed, firstNative: HOST_NATIVE_CAP, lowerFrom: exportDir, ...(vm !== undefined ? { vm } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) };
  // \`host\` (the shared plan, below): JSI-global stub calls are counted too.
  const projOpts = (mask?: ReadonlySet<number>): ProjectOptions => ({ firstNative: opts.firstNative ?? DEFAULT_PROJECTED_NATIVE, plan: host, ...(mask !== undefined ? { mask } : {}) });
  const mask = substitutedIds(exportDir);
  // §1: the export side is compiled with the pinned hermesc (prelude
  // prepended first) and run with `hermes -b`; source mode without one. An
  // explicit `vm` override keeps both sides on that VM, in source mode.
  // Chosen up front so every result, the early INCONCLUSIVE ones included,
  // reports the mode the export side runs (or would have run) in.
  const compiler = opts.vm === undefined && opts.exportExec !== "source" ? findHermesc(manifestVersion(exportDir)) : null;
  const exportExec = compiler !== null ? ("bytecode" as const) : ("source" as const);
  const base = { schema: EXPORT_BOOT_SCHEMA, phase, runApplication: { a: null, b: null }, exportExec, views: { a: [] as string[], b: [] as string[] }, commits: { a: 0, b: 0 } };
  if (opts.exportExec === "bytecode" && compiler === null) {
    const why = opts.vm !== undefined ? "an explicit vm runs both sides in source mode" : `no hermesc + hermes VM pair found (HBC v${manifestVersion(exportDir) ?? "?"} preferred; see spec 33 §1)`;
    return { ...base, exportExec: "bytecode", verdict: "INCONCLUSIVE", appKeys: { a: [], b: [] }, factories: { a: 0, b: 0 }, divergence: null, masked: 0, reason: `--export-exec bytecode: ${why}` };
  }
  const run = phase === "run" ? { horizonMs: opts.horizonMs ?? DEFAULT_HORIZON_MS } : undefined;
  // §4(b): the export side's module records come only from the instrumented
  // registry. A tree exported without --instrument=modules boots silently (0
  // factories), which would read as a DIVERGENT \`<end>\`: say so up front,
  // before the slow decompile of the original.
  const registry = join(exportDir, "src", "_hbc", "registry.js");
  if (existsSync(registry) && !readFileSync(registry, "utf8").includes(PROBE_FN)) {
    return { ...base, verdict: "INCONCLUSIVE", appKeys: { a: [], b: [] }, factories: { a: 0, b: 0 }, divergence: null, masked: 0, reason: `the export tree ${exportDir} is not instrumented (exported without --instrument=modules), so its modules cannot be observed; re-export it with \`hbc2js export <app.hbc> --out <dir> --instrument=modules --substitute none\`` };
  }

  // The control first: if the original cannot boot here, nothing about the
  // export can be concluded, and the (slow) re-bundle is skipped.
  // Spec 31 §4.2 (L4): one host plan (native modules, device answers,
  // startup globals), derived from the original (plus its optional
  // boot-native.json), for BOTH sides.
  progress(original.endsWith(".hbc") ? `decompiling the original ${original} (the control)` : `reading the original ${original}`);
  const originalSource = acquireBootSource(original, { lenientEnv: true }).source;
  const host = planHost(originalSource, overrideFor(original));
  progress(`booting the original under the stub host (${vm ?? "discovered VM"}, source mode)`);
  const a = bootTrace(originalSource, { ...traceOpts, host, wrapFactories: true, ...(manifestIsWebpack(exportDir) ? { webpack: true } : {}), ...(run !== undefined ? { run } : {}) });
  const ja = project(a.trace, projOpts(mask));
  const ra = ja.run;
  const pa = ja.projection;
  const maskedCount = projectBootTrace(a.trace).filter((e) => e.startsWith("enter ")).length - enters(pa);
  const inconclusive = (reason: string, pb: readonly string[] = []): ExportBootResult => ({
    ...base, verdict: "INCONCLUSIVE", appKeys: { a: keys(pa), b: keys(pb) }, factories: { a: enters(pa), b: enters(pb) }, divergence: null, masked: maskedCount, reason,
  });
  if (a.vm === null) return inconclusive(a.why ?? "no Hermes VM found");
  // bootflake-1213: a killed VM run is environmental, never a verdict.
  if (a.incomplete != null) return inconclusive(`environment: the original's boot run did not finish: ${a.incomplete}`);
  if (!a.reachedEnd) return inconclusive(`the original did not boot under the stub host (${errText(a)}): a stub-host gap (spec 31 §4.1), not evidence about the export`);
  const aThrow = pa.find((e) => e.startsWith("throw "));
  if (aThrow !== undefined) {
    const msg = ja.throws.firstWithMessage;
    const why = msg !== null ? `: ${msg}` : "";
    return inconclusive(`the original's factory ${aThrow.slice(6)} threw under the stub host${why}: a stub-host gap (spec 31 §4.1), not evidence about the export`);
  }
  if (keys(pa).length === 0) return inconclusive("the original registered no app key under the stub host");
  if (run !== undefined) {
    const gap = ra.runApplication === null ? "never reached runApplication" : ra.fatal !== null ? `hit a fatal after runApplication (${ra.fatal})` : ra.commits === 0 ? "made no UI commit" : null;
    if (gap !== null) return { ...inconclusive(`the original ${gap} under the stub host: a stub-host gap (spec 31 §4.1), not evidence about the export`), runApplication: { a: ra.runApplication, b: null }, views: { a: ra.views, b: [] }, commits: { a: ra.commits, b: 0 } };
  }

  progress(`original booted: ${enters(pa)} factories, keys ${keys(pa).join(", ")}${a.lowered === true ? " (class syntax lowered for this VM)" : ""}; bundling the export offline (Metro)`);
  const { offlineBundle } = await import("../export/offline-check.ts");
  let bundlePath: string;
  try {
    bundlePath = (await offlineBundle(exportDir, opts.repoRoot ?? defaultRepoRoot())).bundlePath;
  } catch (e) {
    return { ...inconclusive(""), verdict: "DIVERGENT", divergence: { index: 0, a: null, b: null }, reason: `the export does not bundle offline: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!existsSync(bundlePath)) return inconclusive(`offline bundle missing at ${bundlePath}`);
  const bOpts = compiler !== null ? { ...traceOpts, vm: compiler.vm, hermesc: compiler.hermesc } : traceOpts;
  progress(compiler !== null ? `booting the export (hermesc v${compiler.version} + hermes -b)` : "booting the export (source mode)");
  const b = bootTrace(readFileSync(bundlePath, "utf8"), { ...bOpts, host, wrapFactories: false, ...(run !== undefined ? { run } : {}) });
  progress(`export booted: ${b.ran ? "trace" : "no trace"}; comparing projections`);
  const jb = project(b.trace, projOpts());
  const rb = jb.run;
  const pb = jb.projection;
  const runPart = run !== undefined ? { runApplication: { a: ra.runApplication, b: rb.runApplication }, views: { a: ra.views, b: rb.views }, commits: { a: ra.commits, b: rb.commits } } : {};
  const common = { ...base, ...runPart, exportExec, appKeys: { a: keys(pa), b: keys(pb) }, factories: { a: enters(pa), b: enters(pb) }, masked: maskedCount };
  if (!b.ran && compiler !== null && (b.why ?? "").startsWith("hermesc")) {
    // The export's own code does not compile to bytecode: a real failure.
    return { ...common, verdict: "DIVERGENT", divergence: { index: 0, a: null, b: null, exportThrow: b.why }, reason: b.why };
  }
  if (b.incomplete != null) {
    // bootprefix-1213: a kill only loses records at the END, so a mismatch
    // inside the common prefix of the projections is still a sound DIVERGENT.
    let k = 0;
    while (k < pa.length && k < pb.length && pa[k] === pb[k]) k++;
    if (k < pa.length && k < pb.length) {
      const divergence = { index: k, a: pa[k] ?? null, b: pb[k] ?? null };
      return { ...common, verdict: "DIVERGENT", divergence, reason: `first boot-projection mismatch at entry ${k}: original ${divergence.a}, export ${divergence.b} (the export's run was killed: ${b.incomplete}; the mismatch is inside the common prefix, which a kill cannot change)` };
    }
  }
  if (b.incomplete != null) return { ...inconclusive(`environment: the export's boot run did not finish: ${b.incomplete}`, pb), exportExec };
  if (!b.ran) return { ...inconclusive(`the export side produced no boot trace: ${errText(b)}`, pb), exportExec };

  const bThrow = jb.throws.first;
  const exportThrow = bThrow !== null
    ? `throw ${bThrow.id}: ${bThrow.message}`
    : b.reachedEnd ? null : `threw ${errText(b)}`;
  // Debugging aid: both projections, one entry per line.
  const dump = process.env.HBC2JS_EXPORT_BOOT_DUMP;
  if (dump !== undefined && dump !== "") { writeFileSync(`${dump}.a.txt`, pa.join("\n")); writeFileSync(`${dump}.b.txt`, pb.join("\n")); }
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
  if (i < pa.length || i < pb.length) {
    const divergence = { index: i, a: pa[i] ?? null, b: pb[i] ?? null, exportThrow };
    return { ...common, verdict: "DIVERGENT", divergence, reason: `first boot-projection mismatch at entry ${i}: original ${divergence.a ?? "<end>"}, export ${divergence.b ?? "<end>"}${b.reachedEnd ? "" : ` (export threw: ${errText(b)})`}` };
  }
  if (!b.reachedEnd) {
    // The original booted under this host, so an export throw is real (§3).
    return { ...common, verdict: "DIVERGENT", divergence: { index: i, a: "end", b: `threw ${errText(b)}`, exportThrow }, reason: `the export threw where the original did not: ${errText(b)}` };
  }
  if (run !== undefined) {
    // §3 B2. The original rendered and committed under this host (checked
    // above), so every difference here is the export's.
    if (rb.fatal !== null) return { ...common, verdict: "DIVERGENT", divergence: { index: i, a: "run", b: `fatal ${rb.fatal}`, exportThrow: rb.fatal }, reason: `the export hit a fatal after runApplication where the original did not: ${rb.fatal}` };
    if (rb.runApplication !== ra.runApplication) return { ...common, verdict: "DIVERGENT", divergence: { index: i, a: `runApplication ${ra.runApplication}`, b: `runApplication ${rb.runApplication ?? "<never>"}` }, reason: `runApplication: original ${ra.runApplication}, export ${rb.runApplication ?? "never reached"}` };
    let v = 0;
    while (v < ra.views.length && v < rb.views.length && ra.views[v] === rb.views[v]) v++;
    if (v < ra.views.length || v < rb.views.length) return { ...common, verdict: "DIVERGENT", divergence: { index: v, a: ra.views[v] !== undefined ? `view ${ra.views[v]}` : null, b: rb.views[v] !== undefined ? `view ${rb.views[v]}` : null }, reason: `first view-name mismatch at view ${v}: original ${ra.views[v] ?? "<end>"}, export ${rb.views[v] ?? "<end>"}` };
    if (rb.commits === 0) return { ...common, verdict: "DIVERGENT", divergence: { index: v, a: "commit", b: null }, reason: "the export made no UI commit" };
  }
  return { ...common, verdict: "EQUIVALENT", divergence: null, reason: null };
}
