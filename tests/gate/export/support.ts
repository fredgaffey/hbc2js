// Shared helpers for the spec 29 (`docs/specs/29-export.md`) acceptance tests.
//
// These tests ship WITH the spec and before the implementation: every test in
// this directory is guarded by `IMPLEMENTED` and skips itself until
// `src/export/index.ts` exists (spec 29 §9). That keeps the test count stable
// across the spec -> implementation boundary: the export implementation does not add gate
// tests, it turns these green.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { cachedExport, exportTimeoutMs, normaliseExportArgs, type CliRun } from "./export-cache.ts";

export const CLI = join(repoRoot(), "src", "cli.ts");

/** Spec 29 §9: the guard that keeps these tests skipped-by-design until the
 *  export implementation lands. */
export const IMPLEMENTED = existsSync(join(repoRoot(), "src", "export", "index.ts"));

export const RN_TEMPLATE = join(
  repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.debug.hbc",
);
export const HELD_OUT = join(
  repoRoot(), "tests", "fixtures", "bundles", "react-navigation-example-0.85.3",
  "react-navigation-example.debug.hbc",
);

export type { CliRun };

export function runCli(args: readonly string[]): CliRun {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", shell: false });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

let fingerprintMemo: string | undefined;

/** sha1 of path+CONTENT of every file under src/ and third_party/ plus the
 *  lockfile: any change to the exporter or its data tables invalidates the
 *  export cache (see docs/TESTING.md "Test suite performance"). */
function inputFingerprint(): string {
  if (fingerprintMemo !== undefined) return fingerprintMemo;
  const h = createHash("sha1");
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else { h.update(`${p.slice(repoRoot().length)}\0`); h.update(readFileSync(p)); h.update("\0"); }
    }
  };
  visit(join(repoRoot(), "src"));
  visit(join(repoRoot(), "third_party"));
  h.update(readFileSync(join(repoRoot(), "package-lock.json")));
  fingerprintMemo = h.digest("hex");
  return fingerprintMemo;
}

/** Expected uncached export time on a quiet box, per bundle (unlisted: default).
 *  Scaled by load and the measured slowdown in `exportTimeoutMs`. Measured: uncached
 *  rn-template ~600 s at 1-min load ~200 on 10 cores (factor 20 -> ~30 s quiet). */
const EXPECTED_EXPORT_MS = new Map<string, number>([[RN_TEMPLATE, 60_000], [HELD_OUT, 120_000]]);
const DEFAULT_EXPECTED_EXPORT_MS = 60_000;

/** Cache root; HBC2JS_EXPORT_CACHE_DIR overrides (e.g. an empty dir to force the
 *  real cold-export path). */
export function exportCacheDir(): string {
  return process.env["HBC2JS_EXPORT_CACHE_DIR"] ?? join(tmpdir(), "hbc2js-test-export-cache-v1");
}

/** Export `bundle` into a fresh temp dir and return it. Callers pass the dir to
 *  `cleanup` when done. Successful exports are memoised on disk (keyed by bundle
 *  bytes + args with default-valued flags dropped + inputFingerprint) and each call
 *  gets its own fresh COPY of the cached tree, so tests may still mutate or build
 *  inside `out`. A cold export runs once per key across concurrent test processes
 *  (lock) under a load-scaled timeout, not the preload's 180 s default
 *  (export-cache.ts). Callers should assert `run.status === 0` before reading. */
export function exportTo(bundle: string, extra: readonly string[] = []): { out: string; run: CliRun } {
  const out = mkdtempSync(join(tmpdir(), "hbc2js-export-"));
  const key = createHash("sha1").update(readFileSync(bundle)).update("\0").update(JSON.stringify(normaliseExportArgs(extra))).update("\0").update(inputFingerprint()).digest("hex");
  const run = cachedExport({
    root: join(exportCacheDir(), key), out, label: relative(repoRoot(), bundle),
    file: process.execPath, args: [CLI, "export", bundle, "--out", out, "--overwrite", ...extra],
    timeoutMs: exportTimeoutMs(EXPECTED_EXPORT_MS.get(bundle) ?? DEFAULT_EXPECTED_EXPORT_MS),
  });
  return { out, run };
}

/** `run.status === 0`, else fail with the child's stderr (a killed or failed export
 *  otherwise surfaces later as an unrelated ENOENT on EXPORT.json). */
export function assertExported(run: CliRun, what = "export"): void {
  if (run.status !== 0) throw new Error(`${what} exited ${run.status}:\n${run.stderr.slice(-4000)}`);
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Every file under `dir`, as paths relative to `dir`, POSIX separators. */
export function walk(dir: string, base: string = dir): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walk(full, base));
    else found.push(relative(base, full).split("\\").join("/"));
  }
  return found;
}

export interface ExportManifest {
  readonly schema: string;
  readonly producer: { readonly hbc2js: string; readonly ts: string };
  readonly source: { readonly bundleSha256: string; readonly hbcVersion: number; readonly moduleCount: number; readonly entryModule: number | null };
  readonly app: { readonly name: string; readonly nameSource: string };
  readonly reactNative: { readonly version: string | null; readonly source: string };
  readonly dependencies: Readonly<Record<string, { readonly version: string; readonly kind: string; readonly source: string; readonly confidence: number | null }>>;
  readonly modules: readonly {
    readonly id: number;
    readonly path: string;
    readonly bucket: string;
    readonly tier: string;
    readonly tierDowngradeReason: string | null;
    readonly rendersJsx: boolean;
    readonly eagerDeps: number;
    readonly lazyDeps: number;
  }[];
  readonly substitutions: readonly {
    readonly package: string;
    readonly version: string;
    readonly confidence: number;
    readonly boundaryModule: number;
    readonly replacedModules: readonly number[];
    readonly edgesRewritten: number;
  }[];
  readonly unresolved: readonly { readonly kind: string; readonly detail: string }[];
  readonly counts: Readonly<Record<string, unknown>>;
  readonly leftOut: readonly string[];
}

export function readManifest(out: string): ExportManifest {
  return JSON.parse(readFileSync(join(out, "EXPORT.json"), "utf8")) as ExportManifest;
}

export interface PackageJson {
  readonly name?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

export function readPackageJson(out: string): PackageJson {
  return JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as PackageJson;
}

/** Every module id the split tree registered, read from the export tree's own
 *  MODULES.json when present, else from a separate `--split` run's copy. */
export function moduleIdsOf(modulesJsonPath: string): number[] {
  const parsed = JSON.parse(readFileSync(modulesJsonPath, "utf8")) as {
    readonly modules: readonly { readonly id: number }[];
  };
  return parsed.modules.map((m) => m.id);
}

/** Literal `require("...")` specifiers in a file. Spec 29 §4.4: Metro resolves
 *  statically, so every edge must be one of these. */
export function requireSpecifiers(text: string): string[] {
  const out: string[] = [];
  const re = /require\((['"])([^'"]+)\1\)/g;
  for (const m of text.matchAll(re)) {
    const spec = m[2];
    if (spec !== undefined) out.push(spec);
  }
  return out;
}
