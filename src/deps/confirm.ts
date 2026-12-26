// src/deps/confirm.ts — the D17a "confirm" stage: install a guessed
// candidate (and its own real dependency tree) into a scratch RN project,
// bundle + compile it with the toolchain matched to the target bundle's HBC
// version, fingerprint, and match against the target's own module
// inventory. On success the signature is written into the project-local DB
// (and user cache) so it's free next time (docs/DECISIONS.md D17a/D17b).
//
// Never executes the candidate's own code: `installCandidate` always passes
// `--ignore-scripts` (npm's documented, standard way to install a full
// dependency tree — the candidate's own listed dependencies included, not
// just the candidate itself — with no lifecycle script, of the candidate
// or of anything underneath it, ever running). The scratch project's *own*
// toolchain (react-native/metro, this repo's `tools/hermesc`) is ordinary
// trusted tooling, set up the same way every other Tier-2 bundle fixture in
// this repo already is.

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeFunction } from "../disasm/decode.ts";
import { parseHbc } from "../parse/module.ts";
import { fingerprintModule, SIG_HASH_SCHEME } from "./fingerprint.ts";
import { matchInventory } from "./match.ts";
import type { ModuleInventory } from "./inventory.ts";
import type { PackageScore } from "./match.ts";
import { userCacheDbDir, writeSignature } from "./db.ts";
import type { SigDbFile, SigFunction, SigModule } from "./sigdb-types.ts";
import { isHintEligibleEvidence } from "./guess.ts";
import { BUILDER_METRO_CONFIG_NAME, builderConfigArgs, builderMetroConfigJs, bundleEnv, missingPeers, peerInstallArgv } from "./builder-support.ts";
import { attachModulePaths, MODULE_PATHS_VERSION, modulePathsFromSourceMap } from "./module-paths.ts";
import type { SourceMapLike } from "./module-paths.ts";
import type { HbcModule } from "../parse/types.ts";

const execFileAsync0 = promisify(execFile);
/** BUILDFAIL1(d): default maxBuffer (1 MiB) gives ENOBUFS on chatty metro/hermesc output. */
const execFileAsync = (file: string, args: readonly string[], opts: Record<string, unknown> = {}) => execFileAsync0(file, args, { maxBuffer: 1 << 30, ...opts });

/** Default `--confirm-jobs`: min(4, cpus/2), at least 1. */
export function defaultConfirmJobs(): number { return Math.max(1, Math.min(4, Math.floor(cpus().length / 2))); }

export interface ConfirmCandidate {
  readonly package: string;
  /** Null when the guess evidence that named this package carried no
   *  version (the common case — a `NativeModules.X` name or a package-name
   *  string with no `@version` suffix). `confirmCandidates` resolves it to
   *  the npm release nearest `ConfirmOptions.referenceDate` before packing. */
  readonly version: string | null;
  /** The guess evidence that proposed this candidate (`GuessCandidate.evidence`
   *  is structurally compatible). Only `kind` is read, by the confirm
   *  minimum-evidence rule's corroboration leg. */
  readonly evidence?: readonly { readonly kind: string }[];
}

// --- confirm minimum evidence (corpus-confirm-precision, docs/DEPS.md
// "Confirm minimum evidence") ------------------------------------------
//
// A confirm candidate is scored against the target IN ISOLATION (one
// signature file loaded), so match.ts's ambiguity gate never fires and a
// single coincidental factory hash reads as the package's own evidence.
// Real-world this confirmed generic-name 1-3-module packages (`name`,
// `focus`, `atob`, ...) proposed from bare identifier strings. A confirm
// therefore needs, on top of the scored tier:
//   - tier "high" (the same bar `confirmedDeps` uses for db-match; "medium"
//     is a single module hit), and
//   - CONFIRM_MIN_OWN_MODULE_HITS module factories that exact-match the
//     target, are not baseline/dependency-flagged, weigh at least
//     CONFIRM_MIN_FACTORY_INSTR instructions, and whose target module is not
//     already owned by another package (a candidate's bundled dependency
//     tree is fingerprinted with it), OR at least one such hit plus
//     corroborating evidence of a specific kind (native-module, url-host,
//     or a `name@version` string — `isHintEligibleEvidence`). A bare
//     package-name string is not corroboration: it is how the junk got
//     proposed.
export const CONFIRM_MIN_FACTORY_INSTR = 16;
export const CONFIRM_MIN_OWN_MODULE_HITS = 3;

export interface ConfirmEvidenceContext {
  readonly corroborated: boolean;
  /** Exact hashes of target module factories the match stage already
   *  attributed to some package. */
  readonly ownedTargetFactoryHashes?: ReadonlySet<string>;
}

export interface ConfirmEvidenceVerdict {
  readonly ok: boolean;
  readonly ownModuleHits: number;
  readonly reason?: string;
}

export function confirmMinimumEvidence(score: Pick<PackageScore, "tier">, sig: SigDbFile, target: ModuleInventory, ctx: ConfirmEvidenceContext): ConfirmEvidenceVerdict {
  const legacy = (sig.hashScheme ?? 1) < 2;
  const targetExact = new Set<string>(legacy ? (target.legacyExactHashes ?? target.functions.map((f) => f.exactHash)) : target.functions.map((f) => f.exactHash));
  const instrByIndex = new Map<number, number>(sig.functions.map((f) => [f.index, f.instrCount]));
  let ownModuleHits = 0;
  for (const m of sig.modules) {
    if (m.factoryIsBaseline || m.factoryIsDependency === true || m.factoryExactHash === null) continue;
    if (!targetExact.has(m.factoryExactHash)) continue;
    if (ctx.ownedTargetFactoryHashes?.has(m.factoryExactHash) === true) continue;
    if ((instrByIndex.get(m.factoryFunctionIndex) ?? 0) < CONFIRM_MIN_FACTORY_INSTR) continue;
    ownModuleHits++;
  }
  if (score.tier !== "high") return { ok: false, ownModuleHits, reason: `confidence tier ${score.tier} below the confirm bar (high)` };
  if (ownModuleHits >= CONFIRM_MIN_OWN_MODULE_HITS) return { ok: true, ownModuleHits };
  if (ownModuleHits >= 1 && ctx.corroborated) return { ok: true, ownModuleHits };
  return { ok: false, ownModuleHits, reason: `minimum evidence: ${ownModuleHits} sizeable unowned module hit(s) (need ${CONFIRM_MIN_OWN_MODULE_HITS}, or 1 with native-module/url-host/name@version evidence)` };
}

// --- baseline subtraction (docs/PACKAGE-SIGNATURES.md §5.2/§6.4) ---------
//
// A raw fingerprint of `require(<candidate>)` bundled from a fresh RN
// scaffold always includes every function Metro pulled in — not just the
// candidate's own code, but the scaffold's shared Metro/RN runtime and
// polyfills too. Left in, that shared boilerplate collides against every
// *other* candidate's signature simultaneously and can clear "confirmed"
// tier on a package that contributed almost none of its own code (the same
// failure mode `tools/pkgsig/bulk/baseline-subtract.mjs` fixes for the bulk
// shared-DB build — ported here, scoped to `src/deps` per this task's
// ownership split, since no exported `src/deps` function did this before).

const BASELINE_KINDS = ["metro-toolchain-empty", "react-foundation", "react-native-foundation"] as const;

export interface BaselineHashes {
  readonly hashes: ReadonlySet<string>;
  readonly paths: readonly string[];
  readonly owners: ReadonlyMap<string, ReadonlySet<string | null>>;
}

export interface SubtractBaselineOptions {
  readonly package?: string;
  readonly owners?: ReadonlyMap<string, ReadonlySet<string | null>>;
  /** Hash-scheme-1 exact hash per raw function (parallel to `rawFunctions`,
   *  `FingerprintResult.legacyExactHashes`): a pre-LB1 baseline file holds
   *  scheme-1 hashes, so a function is also subtracted when its scheme-1
   *  hash is a baseline hash. */
  readonly legacyExactHashes?: readonly string[];
}

/** Shared by `subtractBaseline` and its bulk twin in
 *  `tools/pkgsig/bulk/baseline-subtract.mjs`: is `hash` baseline noise for
 *  `opts.package`? */
function isForeignBaselineHash(hash: string, baselineHashes: ReadonlySet<string>, opts: SubtractBaselineOptions): boolean {
  if (!baselineHashes.has(hash)) return false;
  if (opts.package === undefined || opts.owners === undefined) return true;
  const owners = opts.owners.get(hash);
  if (owners === undefined || owners.size === 0) return true;
  for (const o of owners) if (o !== opts.package) return true;
  return false;
}

/** Union the exact-function-hash sets of every `_baselines/*__hbc<hbcVersion>.json`
 *  file found under any of `dbDirs` (checked in order given; a baseline kind
 *  found in an earlier dir is not re-read from a later one). Baselines are
 *  toolchain noise-cancellation, not curated package data, so callers pass
 *  every DB dir here (project, user cache, shared) regardless of
 *  `--no-shared-db` — that flag governs which *package* signatures are
 *  trusted for scoring, not this. */
export function computeBaselineHashes(dbDirs: readonly string[], hbcVersion: number): BaselineHashes {
  const hashes = new Set<string>();
  const paths: string[] = [];
  const owners = new Map<string, Set<string | null>>();
  const seenKinds = new Set<string>();
  const suffix = `__hbc${hbcVersion}.json`;
  for (const dbDir of dbDirs) {
    const dir = join(dbDir, "_baselines");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json") || !name.endsWith(suffix)) continue;
      const kind = BASELINE_KINDS.find((k) => name.startsWith(`${k}@`));
      if (kind !== undefined && seenKinds.has(kind)) continue;
      let doc: { functions?: readonly { exactHash?: unknown; owner?: unknown }[] };
      try {
        doc = JSON.parse(readFileSync(join(dir, name), "utf8")) as typeof doc;
      } catch {
        continue; // mid-write or malformed — same tolerance as the bulk tool.
      }
      if (!Array.isArray(doc.functions)) continue;
      for (const f of doc.functions) {
        if (typeof f.exactHash !== "string") continue;
        hashes.add(f.exactHash);
        let set = owners.get(f.exactHash);
        if (set === undefined) owners.set(f.exactHash, (set = new Set()));
        set.add(typeof f.owner === "string" ? f.owner : null);
      }
      if (kind !== undefined) seenKinds.add(kind);
      paths.push(`_baselines/${name}`);
    }
  }
  return { hashes, paths, owners };
}

/** True when all three recognised baseline kinds contributed at least one
 *  file — informational only (`confirmCandidates` still subtracts whatever
 *  it found rather than refusing to run when the set is partial; a fresh
 *  HBC version with no baselines built yet should degrade to "no
 *  subtraction", not block `--confirm` outright). */
export function hasCompleteBaselineSet(paths: readonly string[]): boolean {
  return BASELINE_KINDS.every((kind) => paths.some((p) => p.includes(`/${kind}@`)));
}

/** Drop every function whose exact hash is one of the scaffold's own
 *  baseline hashes, and flag any module whose factory is baseline-owned
 *  (kept, not dropped, so the `__d()` module graph this package's real
 *  modules `depIds` reference stays complete) — mirrors
 *  `tools/pkgsig/bulk/baseline-subtract.mjs`'s `subtractBaseline` exactly. */
export function subtractBaseline(rawFunctions: readonly SigFunction[], rawModules: readonly SigModule[], baselineHashes: ReadonlySet<string>, opts: SubtractBaselineOptions = {}): { functions: SigFunction[]; modules: SigModule[] } {
  const legacy = opts.legacyExactHashes;
  const dropped = new Set<number>();
  const functions = rawFunctions.filter((f, i) => {
    const legacyHash = legacy?.[i];
    const drop = isForeignBaselineHash(f.exactHash, baselineHashes, opts) || (legacyHash !== undefined && legacyHash !== f.exactHash && isForeignBaselineHash(legacyHash, baselineHashes, opts));
    if (drop) dropped.add(f.index);
    return !drop;
  });
  const modules = rawModules.map((m) => ({ ...m, factoryIsBaseline: m.factoryExactHash !== null && dropped.has(m.factoryFunctionIndex) }));
  return { functions, modules };
}

// --- RN-version bootstrap fallback ----------------------------------------
//
// `src/deps/report.ts`'s `detectReactNativeVersion` only sees a version once
// the *match* stage has already found a high/medium `react-native`
// signature — impossible on an empty/`--no-shared-db` DB, which is exactly
// when `--confirm` is most needed. The baseline files already on disk
// (`react-native-foundation@<version>__hbc<hbcVersion>.json`, built once per
// (RN, HBC) toolchain — see `tools/pkgsig/bulk/build-baselines.mjs`) already
// record which RN release this repo's own toolchain associates with a given
// HBC bytecode version. Reading that filename is not a package match — it
// never claims a dependency was found, only which RN release to `npm
// install` into the confirm scratch project so the candidates it builds
// share the target's actual toolchain era.
const BASELINE_FILENAME_VERSION = /^(?:react-native-foundation|react-native)@(.+)__hbc\d+\.json$/;

export function detectRnVersionFromBaselineFilenames(dbDirs: readonly string[], hbcVersion: number): string | null {
  const suffix = `__hbc${hbcVersion}.json`;
  for (const dbDir of dbDirs) {
    for (const sub of ["_baselines", "."]) {
      const dir = join(dbDir, sub);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(suffix)) continue;
        const m = BASELINE_FILENAME_VERSION.exec(name);
        if (m !== null) return m[1]!;
      }
    }
  }
  return null;
}

// --- version resolution ("nearest by date if absent") ---------------------

/** `registry.npmjs.org`'s per-package `time` map (version -> ISO publish
 *  date, plus `created`/`modified` keys this file filters out). Injectable
 *  for tests; the real implementation is the only network call here besides
 *  `npm pack` itself. */
export type FetchVersionTimes = (pkg: string) => Promise<Record<string, string> | null>;

function registryMetadataUrl(pkg: string): string {
  return pkg.startsWith("@") ? `https://registry.npmjs.org/${pkg.replace("/", "%2F")}` : `https://registry.npmjs.org/${pkg}`;
}

export const fetchVersionTimesFromRegistry: FetchVersionTimes = async (pkg) => {
  try {
    const res = await fetch(registryMetadataUrl(pkg), { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { time?: Record<string, string> };
    return data.time ?? null;
  } catch {
    return null;
  }
};

/** A version counts as a semver *prerelease/nightly* when it carries a `-`
 *  suffix — `0.74.0-nightly-20240101-abc`, `0.75.0-rc.1`, and the
 *  `0.0.0-<timestamp>-<sha>` scheme some nightly-only packages use for
 *  every single release all match. A bare `1.2.3` does not. */
function isStablePublishedVersion(version: string): boolean {
  return !version.includes("-");
}

export interface NearestVersionResult {
  readonly version: string | null;
  /** True when no stable release existed near `referenceIso` at all and the
   *  nearest prerelease/nightly was returned instead of a stable release —
   *  `confirmCandidates` surfaces this so `--confirm` can flag the
   *  resolution as resolved-but-risky (docs/BUGS.md,
   *  "nearestVersionByDate can resolve to an unbundleable nightly"). */
  readonly usedPrerelease: boolean;
}

/** The version whose registry publish date is closest to `referenceIso`,
 *  preferring a stable release over a prerelease/nightly — "nearest by
 *  date" when a guess carried a package name but no version (the common
 *  case: a `NativeModules.X` hit never carries one). Several fast-moving
 *  RN packages (react-native-gesture-handler, -screens,
 *  -safe-area-context, -pager-view, ...) publish nightlies continuously,
 *  so picking the nearest release *of any kind* often lands on an
 *  unbundleable nightly that a `--confirm` run can never install; filtering
 *  to stable releases first (falling back to the nearest prerelease only
 *  when a package has shipped no stable release at all) fixes that. */
export function nearestVersionByDateDetailed(times: Record<string, string>, referenceIso: string): NearestVersionResult {
  const ref = Date.parse(referenceIso);
  const nearest = (predicate: (version: string) => boolean): string | null => {
    let best: string | null = null;
    let bestDiff = Infinity;
    for (const [version, iso] of Object.entries(times)) {
      if (version === "created" || version === "modified") continue;
      if (!predicate(version)) continue;
      const t = Date.parse(iso);
      if (Number.isNaN(t)) continue;
      const diff = Math.abs(t - ref);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = version;
      }
    }
    return best;
  };
  const stable = nearest(isStablePublishedVersion);
  if (stable !== null) return { version: stable, usedPrerelease: false };
  const prerelease = nearest((v) => !isStablePublishedVersion(v));
  return { version: prerelease, usedPrerelease: prerelease !== null };
}

/** Convenience wrapper over `nearestVersionByDateDetailed` for callers that
 *  don't need to know whether the pick fell back to a prerelease. */
export function nearestVersionByDate(times: Record<string, string>, referenceIso: string): string | null {
  return nearestVersionByDateDetailed(times, referenceIso).version;
}

export interface ConfirmOptions {
  /** A scratch directory this call owns (repeat candidates reuse the same
   *  RN scaffold to avoid re-scaffolding per package). Never the repo. */
  readonly scratchProjectDir: string;
  readonly rnVersion: string;
  readonly hbcVersion: number;
  readonly hermescPath: string;
  readonly projectDbDir: string;
  /** Optional (corpus-confirm-precision): the user cache is read by every
   *  later run as the "user" layer, so `runDeps` only passes it under
   *  `confirmCache: true`. */
  readonly userCacheDbDir?: string;
  /** Target module factory hashes already owned by a db-match package —
   *  see `confirmMinimumEvidence`. */
  readonly ownedTargetFactoryHashes?: ReadonlySet<string>;
  readonly rateLimitMs?: number;
  /** Worker pool size (CONFPOOL1). Worker 0 uses `scratchProjectDir`; worker
   *  i>0 uses a sibling `<scratchProjectDir>-w<i>` copied from the scaffold
   *  once and reused across runs. Each worker has its own Metro temp/cache
   *  dir. Results are merged in candidate order, identical to `jobs: 1`
   *  (the default). The rate limit is shared across workers. */
  readonly jobs?: number;
  /** Raw-fingerprint cache (CONFSPEED1): a built candidate's pre-subtraction
   *  fingerprint is stored here keyed by package@version + hbc + hash scheme
   *  + RN version, so re-confirming it (another target, wiped project DB)
   *  runs no npm/Metro/hermesc. Defaults to `<userCacheDbDir>/../confirm-fp`. */
  readonly fingerprintCacheDir?: string;
  /** Skip candidates already recorded as a failure in
   *  `<projectDbDir>/../confirm-failures.json` from a previous run. */
  readonly failureLogPath?: string;
  /** Directories to search for `_baselines/*__hbc<hbcVersion>.json` to
   *  subtract from every candidate's raw fingerprint (see "baseline
   *  subtraction" above). Defaults to `[]` — no subtraction — when omitted,
   *  so existing callers keep their current (unsubtracted) behaviour unless
   *  they opt in. */
  readonly baselineDirs?: readonly string[];
  /** Anchor for "nearest by date" version resolution when a candidate's
   *  evidence carried no version. Defaults to `rnVersion`'s own npm publish
   *  date (falling back to `new Date().toISOString()` only if that lookup
   *  fails) — *not* wall-clock "now": several of this ecosystem's packages
   *  (react-native, react-native-reanimated, react-native-screens,
   *  react-native-gesture-handler, ...) publish nightly builds continuously,
   *  so "nearest to now" silently resolves to whatever nightly shipped
   *  today regardless of which release the target bundle actually contains
   *  — measured live: every one of those came back a today-dated nightly
   *  and failed to bundle/match, while the target bundle is really several
   *  days old. `rnVersion`'s own publish date is the one concrete
   *  toolchain-era signal already in hand. */
  readonly referenceDate?: string;
  /** Injectable for tests (no network); defaults to `fetchVersionTimesFromRegistry`. */
  readonly fetchVersionTimes?: FetchVersionTimes;
  /** Called once per candidate, before and after each attempt — a `--confirm`
   *  run has no other output for potentially several minutes otherwise, and
   *  "time per confirmed package" is otherwise unobservable from outside.
   *  Never called by the tests above (no default; silent unless a caller
   *  opts in, e.g. `hbc2js`'s CLI writing to stderr). */
  readonly onProgress?: (message: string) => void;
}

/** A candidate whose version is known (either it was evidenced, or
 *  `resolveCandidateVersion` resolved it) — what everything past that point
 *  (`npm pack`, the Metro bundle, the written `SigDbFile`) actually needs. */
export interface ResolvedCandidate {
  readonly package: string;
  readonly version: string;
}

// A discriminated union on `ok`: a successful confirmation always reached a
// concrete (non-null) version (only then did it get as far as `npm pack`),
// so `report.ts`'s `confirmedDeps` — which needs a real `string` version —
// can read `r.candidate.version` straight off an `ok: true` result with no
// cast. A failure still reports whatever version it got to (possibly `null`,
// when "nearest by date" resolution itself is what failed).
export interface ConfirmSuccess {
  readonly candidate: ResolvedCandidate;
  readonly ok: true;
  readonly score: PackageScore;
  readonly writtenTo: readonly string[];
  /** Set only when the resolved version came from `nearestVersionByDateDetailed`
   *  falling back to a prerelease/nightly because the package had shipped no
   *  stable release near the reference date — surfaced so `--confirm`'s
   *  report can flag a confirmed package as resolved-but-risky. */
  readonly usedPrereleaseVersion?: boolean;
}

export interface ConfirmFailure {
  readonly candidate: { readonly package: string; readonly version: string | null };
  readonly ok: false;
  readonly reason: string;
  readonly score?: PackageScore;
  /** See `ConfirmSuccess.usedPrereleaseVersion`. */
  readonly usedPrereleaseVersion?: boolean;
}

export type ConfirmResult = ConfirmSuccess | ConfirmFailure;

export function dedupeCandidatesByPackage(candidates: readonly ConfirmCandidate[]): ConfirmCandidate[] {
  const byPackage = new Map<string, ConfirmCandidate>();
  for (const c of candidates) {
    const existing = byPackage.get(c.package);
    if (existing === undefined || (existing.version === null && c.version !== null)) byPackage.set(c.package, c);
  }
  return [...byPackage.values()];
}

interface FailureLog {
  [key: string]: { reason: string; at: string };
}

function loadFailureLog(path: string | undefined): FailureLog {
  if (path === undefined || !existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FailureLog;
  } catch {
    return {};
  }
}

function saveFailureLog(path: string | undefined, log: FailureLog): void {
  if (path === undefined) return;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(log, null, 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const METRO_CONFIG_JS = `const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
module.exports = mergeConfig(getDefaultConfig(__dirname), {});
`;

/** Install one package at the first of `versions` that exists on the
 *  registry (`@react-native-community/cli`'s own
 *  version numbers don't track `react-native`'s at all — `@0.85.3` 404s,
 *  `@latest` is what actually resolves). One package *at a time*, in its
 *  own `npm install` call: an earlier version of this function installed
 *  `react-native` together with the CLI/Metro-config packages in one call,
 *  pinned-else-all-fall-back-to-latest together — when the CLI/metro-config
 *  pin 404'd (the common case, per above), *that* silently pulled
 *  `react-native` itself up to `latest` too, and once left broken by a
 *  second, conflicting install right after fixed the version string in
 *  `package.json` but left `node_modules` an inconsistent mix (measured
 *  live: `react-native`'s own declared dependency
 *  `@react-native/assets-registry` went missing, breaking every bundle).
 *  Never touching `react-native`'s own install call is what avoids this. */
function installOneWithVersionFallback(dir: string, pkg: string, versions: readonly string[]): void {
  for (const [i, version] of versions.entries()) {
    try {
      execFileSync("npm", ["install", "--ignore-scripts", "--legacy-peer-deps", `${pkg}@${version}`], { cwd: dir, stdio: "ignore" });
      return;
    } catch (e) {
      if (i === versions.length - 1) throw e;
    }
  }
}

/** The versions to try, in order, for the two build packages that go with a
 *  `react-native` version. `@react-native/metro-config` follows
 *  `react-native`'s minor line but not its patch numbers (0.72 stops at
 *  0.72.12), and a release from another line fails to bundle.
 *  `react-native` before 0.73 names its CLI range in its own dependencies. */
export function builderPackageVersions(rnVersion: string, rnDependencies: Readonly<Record<string, string>>): { readonly cli: readonly string[]; readonly metroConfig: readonly string[] } {
  const line = /^(\d+\.\d+)\./.exec(rnVersion)?.[1];
  const declaredCli = rnDependencies["@react-native-community/cli"];
  return {
    cli: declaredCli !== undefined ? [declaredCli, "latest"] : ["latest"],
    metroConfig: [rnVersion, ...(line !== undefined ? [`~${line}.0`] : []), "latest"],
  };
}

/** Ensure the scratch project has everything a real `npx react-native
 *  bundle` needs — reused across every candidate in one `--confirm` run
 *  (the expensive part of the pipeline, done once). Newer `react-native`
 *  releases (measured live against 0.85.3) don't bundle their own CLI: a
 *  bare `npm install react-native@<version>` leaves `npx react-native
 *  bundle` failing with "depends on @react-native-community/cli" and then,
 *  once that's added, "No Metro config found" and "Unable to resolve module
 *  react" — `@react-native-community/cli`, `@react-native/metro-config` (plus
 *  a `metro.config.js` that actually calls it — installing the package alone
 *  isn't enough), and `react-native`'s own declared peer version of `react`
 *  are all real, separate requirements, not implied by `react-native` alone. */
function ensureScratchProject(dir: string, rnVersion: string): void {
  mkdirSync(dir, { recursive: true });
  const pkgJsonPath = join(dir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    writeFileSync(pkgJsonPath, JSON.stringify({ name: "hbc2js-deps-confirm-scratch", version: "0.0.0", private: true }, null, 2));
  }
  const rnDir = join(dir, "node_modules", "react-native");
  const installedVersion = existsSync(join(rnDir, "package.json")) ? (JSON.parse(readFileSync(join(rnDir, "package.json"), "utf8")) as { version: string }).version : null;
  if (installedVersion !== rnVersion) {
    // `react-native` alone, pinned exactly, in its own call — see
    // `installOneWithVersionFallback`'s doc comment for why the CLI/
    // metro-config packages must never share this call.
    execFileSync("npm", ["install", "--ignore-scripts", "--legacy-peer-deps", `react-native@${rnVersion}`], { cwd: dir, stdio: "ignore" });
    const rnPackage = JSON.parse(readFileSync(join(rnDir, "package.json"), "utf8")) as { dependencies?: Record<string, string>; peerDependencies?: { react?: string } };
    const versions = builderPackageVersions(rnVersion, rnPackage.dependencies ?? {});
    installOneWithVersionFallback(dir, "@react-native-community/cli", versions.cli);
    installOneWithVersionFallback(dir, "@react-native/metro-config", versions.metroConfig);
    const peerReact = rnPackage.peerDependencies?.react ?? "*";
    execFileSync("npm", ["install", "--ignore-scripts", "--legacy-peer-deps", `react@${peerReact}`], { cwd: dir, stdio: "ignore" });
  }
  const metroConfigPath = join(dir, "metro.config.js");
  if (!existsSync(metroConfigPath)) writeFileSync(metroConfigPath, METRO_CONFIG_JS);
}

/** Install a candidate — and, critically, its own real dependency tree —
 *  into the scratch project's `node_modules`, `--ignore-scripts` throughout
 *  so no lifecycle script (the candidate's own, or any transitive
 *  dependency's) ever runs; `--no-save` so it never lands in the scratch
 *  project's own `package.json`/lockfile (each candidate is fetched fresh
 *  and discarded after fingerprinting, on top of whatever `ensureScratchProject`
 *  set up once).
 *
 *  An earlier version of this function used `npm pack` + manual `tar`
 *  extraction instead, reasoning that *not* using `npm install` was itself
 *  the script-safety measure — but that only ever placed the candidate's
 *  *own* files, never its dependencies (metro then fails to resolve them:
 *  measured live, `react-native-reanimated` requiring `react-native-worklets`,
 *  `react-native-is-edge-to-edge`), silently breaking every candidate with a
 *  real dependency of its own — which is most of them. `--ignore-scripts`
 *  is the actual, standard way to install a full tree with no code
 *  execution (documented npm behaviour, applies to every package in the
 *  resolved tree, not just the top one), so this switches to a real `npm
 *  install` under it. Peer dependencies matter here too — `worklets` above
 *  is one — so this does *not* pass `--legacy-peer-deps` (unlike
 *  `ensureScratchProject`'s own react-native install, which does, to dodge
 *  unrelated peer noise on that one scaffold-wide install): a real
 *  `--legacy-peer-deps` skips installing them at all. Falls back to
 *  `--legacy-peer-deps` only if the strict resolution itself fails (an
 *  unrelated peer conflict must not block an otherwise-installable
 *  candidate), accepting that fallback may leave a real peer dependency
 *  like `worklets` missing for that one candidate. */
async function installCandidate(candidate: ResolvedCandidate, scratchProjectDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const spec = `${candidate.package}@${candidate.version}`;
  try {
    await execFileAsync("npm", ["install", "--ignore-scripts", "--no-save", spec], { cwd: scratchProjectDir, env });
  } catch {
    await execFileAsync("npm", ["install", "--ignore-scripts", "--no-save", "--legacy-peer-deps", spec], { cwd: scratchProjectDir, env });
  }
  // BUILDFAIL1(a): the legacy fallback installs no peers; install the
  // non-optional ones that are still absent so Metro can resolve them.
  try {
    const pj = JSON.parse(readFileSync(join(scratchProjectDir, "node_modules", ...candidate.package.split("/"), "package.json"), "utf8"));
    const peers = missingPeers(pj, (n) => existsSync(join(scratchProjectDir, "node_modules", ...n.split("/"), "package.json")));
    if (peers.length > 0) await execFileAsync("npm", peerInstallArgv(spec, peers), { cwd: scratchProjectDir, env });
  } catch {
    // Best effort: an uninstallable peer just leaves the bundle to fail as before.
  }
}

async function bundleAndCompile(pkg: string, scratchProjectDir: string, hermescPath: string, workDir: string, env: NodeJS.ProcessEnv): Promise<{ hbcPath: string; bundlePath: string; mapPath: string }> {
  const entrySlug = pkg.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
  const entryFile = join(scratchProjectDir, `__hbc2js_confirm_entry_${entrySlug}__.js`);
  writeFileSync(entryFile, `const X = require(${JSON.stringify(pkg)});\nmodule.exports = X;\n`);
  const bundlePath = join(workDir, "out.bundle");
  const mapPath = join(workDir, "out.bundle.map");
  const assetsDir = join(workDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(scratchProjectDir, BUILDER_METRO_CONFIG_NAME), builderMetroConfigJs());
  await execFileAsync(
    "npx",
    ["react-native", "bundle", ...builderConfigArgs(scratchProjectDir), "--platform", "android", "--dev", "false", "--minify", "true", "--entry-file", entryFile, "--bundle-output", bundlePath, "--sourcemap-output", mapPath, "--assets-dest", assetsDir],
    { cwd: scratchProjectDir, env: bundleEnv(env) },
  );
  const hbcPath = join(workDir, "out.hbc");
  await execFileAsync(hermescPath, ["-O", "-emit-binary", `-out=${hbcPath}`, bundlePath]);
  return { hbcPath, bundlePath, mapPath };
}

/** Module paths v1 (src/deps/module-paths.ts): fingerprint, then attach
 *  each module's node_modules path from Metro's source map. No map (or an
 *  unreadable one) leaves the fingerprint pathless, as before. */
export function fingerprintWithPaths(mod: HbcModule, bundlePath: string, mapPath: string): { functions: readonly SigFunction[]; modules: readonly SigModule[]; legacyExactHashes: readonly string[]; modulePaths: number | undefined } {
  const built = fingerprintModule(mod, decodeFunction);
  const modules = built.modules;
  if (!existsSync(mapPath)) return { functions: built.functions, modules, legacyExactHashes: built.legacyExactHashes, modulePaths: undefined };
  try {
    const paths = modulePathsFromSourceMap(JSON.parse(readFileSync(mapPath, "utf8")) as SourceMapLike, readFileSync(bundlePath, "utf8"));
    const withPaths = attachModulePaths(mod, decodeFunction, built.functions, modules, paths);
    return { ...withPaths, legacyExactHashes: built.legacyExactHashes, modulePaths: MODULE_PATHS_VERSION };
  } catch {
    return { functions: built.functions, modules, legacyExactHashes: built.legacyExactHashes, modulePaths: undefined };
  }
}

interface CachedFingerprint {
  readonly hbcVersion: number;
  readonly functions: readonly SigFunction[];
  readonly modules: readonly SigModule[];
  readonly legacyExactHashes: readonly string[];
  readonly modulePaths?: number;
}

function fpCachePath(opts: ConfirmOptions, c: ResolvedCandidate): string {
  const dir = opts.fingerprintCacheDir ?? join(dirname(opts.userCacheDbDir ?? userCacheDbDir()), "confirm-fp");
  const name = `${c.package}@${c.version}__hbc${opts.hbcVersion}__s${SIG_HASH_SCHEME}__p${MODULE_PATHS_VERSION}__rn${opts.rnVersion}`.replace(/[^a-zA-Z0-9@._-]+/g, "_");
  return join(dir, `${name}.json`);
}

function readFpCache(path: string): CachedFingerprint | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as CachedFingerprint;
    return Array.isArray(v.functions) && Array.isArray(v.modules) && Array.isArray(v.legacyExactHashes) ? v : null;
  } catch {
    return null;
  }
}

function writeFpCache(path: string, v: CachedFingerprint): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(v));
  } catch {
    /* cache is best-effort */
  }
}

/** Resolve a candidate's version ("nearest by date" when the guess evidence
 *  that named it carried none — docs/DEPS.md §4). Returns `null` when there
 *  was nothing to resolve to (no version evidence *and* the registry lookup
 *  failed or came back empty) — `confirmCandidates` records that as a
 *  failure and never calls `npm pack` for it. */
async function resolveCandidateVersion(candidate: ConfirmCandidate, referenceDate: string, opts: ConfirmOptions): Promise<NearestVersionResult> {
  if (candidate.version !== null) return { version: candidate.version, usedPrerelease: false };
  const fetchTimes = opts.fetchVersionTimes ?? fetchVersionTimesFromRegistry;
  const times = await fetchTimes(candidate.package);
  if (times === null) return { version: null, usedPrerelease: false };
  return nearestVersionByDateDetailed(times, referenceDate);
}

/** `rnVersion`'s own npm publish date — see `ConfirmOptions.referenceDate`'s
 *  doc comment for why "now" is the wrong default anchor. */
async function defaultReferenceDate(rnVersion: string, opts: ConfirmOptions): Promise<string> {
  const fetchTimes = opts.fetchVersionTimes ?? fetchVersionTimesFromRegistry;
  const times = await fetchTimes("react-native");
  return times?.[rnVersion] ?? new Date().toISOString();
}

/** Create worker scratch `dir` as a copy of the ready scaffold `src` (once;
 *  reused across runs). Re-validates the RN version via `ensureScratchProject`. */
function prepareWorkerScratch(src: string, dir: string, rnVersion: string): void {
  const marker = join(dir, "node_modules", "react-native", "package.json");
  if (!existsSync(marker)) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(src, dir, { recursive: true, verbatimSymlinks: true, filter: (p) => !/__hbc2js_confirm_entry_|\.hbc2js-tmp/.test(p) });
  }
  ensureScratchProject(dir, rnVersion);
}

export async function confirmCandidates(candidates: readonly ConfirmCandidate[], target: ModuleInventory, opts: ConfirmOptions): Promise<ConfirmResult[]> {
  const failureLog = loadFailureLog(opts.failureLogPath);
  const jobs = Math.max(1, Math.floor(opts.jobs ?? 1));

  ensureScratchProject(opts.scratchProjectDir, opts.rnVersion);
  const scratchDirs = [opts.scratchProjectDir];
  for (let w = 1; w < Math.min(jobs, Math.max(1, dedupeCandidatesByPackage(candidates).length)); w++) {
    const dir = `${opts.scratchProjectDir}-w${w}`;
    prepareWorkerScratch(opts.scratchProjectDir, dir, opts.rnVersion);
    scratchDirs.push(dir);
  }
  const referenceDate = opts.referenceDate ?? (await defaultReferenceDate(opts.rnVersion, opts));
  const baseline = computeBaselineHashes(opts.baselineDirs ?? [], opts.hbcVersion);

  const corroborated = new Set<string>();
  for (const c of candidates) if (c.evidence?.some((e) => isHintEligibleEvidence(e.kind, c.version)) === true) corroborated.add(c.package);
  const deduped = dedupeCandidatesByPackage(candidates);
  const results: ConfirmResult[] = new Array(deduped.length);
  // Shared rate limit: candidate starts are spaced >= rateLimitMs apart across all workers.
  let nextSlot = 0;
  const throttle = async (): Promise<void> => {
    if (opts.rateLimitMs === undefined || opts.rateLimitMs <= 0) return;
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + opts.rateLimitMs;
    if (at > now) await sleep(at - now);
  };
  const processOne = async (rawCandidate: ConfirmCandidate, scratchDir: string, env: NodeJS.ProcessEnv): Promise<ConfirmResult> => {
    await throttle();
    const resolved = await resolveCandidateVersion(rawCandidate, referenceDate, opts);
    if (resolved.version === null) {
      return { candidate: { package: rawCandidate.package, version: null }, ok: false, reason: "no version evidenced and no npm registry release found to resolve 'nearest by date' against" };
    }
    const candidate: ResolvedCandidate = { package: rawCandidate.package, version: resolved.version };
    const usedPrereleaseVersion = resolved.usedPrerelease;
    const startedAt = Date.now();
    const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

    const key = `${candidate.package}@${candidate.version}__hbc${opts.hbcVersion}`;
    const cachedFailure = failureLog[key];
    if (cachedFailure !== undefined) {
      return { candidate, ok: false, reason: `previously failed (${cachedFailure.at}): ${cachedFailure.reason}`, ...(usedPrereleaseVersion ? { usedPrereleaseVersion } : {}) };
    }

    if (usedPrereleaseVersion) opts.onProgress?.(`  ! ${candidate.package} has no stable release near the reference date — resolved to prerelease/nightly ${candidate.version}`);
    opts.onProgress?.(`confirming ${candidate.package}@${candidate.version} (hbc${opts.hbcVersion})...`);
    let workDir: string | null = null;
    let out: ConfirmResult;
    try {
      const fpPath = fpCachePath(opts, candidate);
      const cached = readFpCache(fpPath);
      let fp: CachedFingerprint;
      if (cached === null) {
        await installCandidate(candidate, scratchDir, env);
        workDir = mkdtempSync(join(tmpdir(), "hbc2js-confirm-"));
        const { hbcPath, bundlePath, mapPath } = await bundleAndCompile(candidate.package, scratchDir, opts.hermescPath, workDir, env);
        const mod = parseHbc(new Uint8Array(readFileSync(hbcPath)));
        const built = fingerprintWithPaths(mod, bundlePath, mapPath);
        fp = { hbcVersion: mod.header.version, functions: built.functions, modules: built.modules, legacyExactHashes: built.legacyExactHashes, ...(built.modulePaths !== undefined ? { modulePaths: built.modulePaths } : {}) };
        writeFpCache(fpPath, fp);
      } else {
        fp = cached;
        opts.onProgress?.(`  (fingerprint cache hit)`);
      }
      const rawFunctions = fp.functions, rawModules = fp.modules, legacyExactHashes = fp.legacyExactHashes;
      const { functions, modules } = subtractBaseline(rawFunctions, rawModules, baseline.hashes, { package: candidate.package, owners: baseline.owners, legacyExactHashes });

      const db: SigDbFile = {
        schema: 2,
        hashScheme: SIG_HASH_SCHEME,
        ...(fp.modulePaths !== undefined ? { modulePaths: fp.modulePaths } : {}),
        package: candidate.package,
        version: candidate.version,
        hbcVersion: fp.hbcVersion,
        totalFunctions: functions.length,
        rawFunctionCount: rawFunctions.length,
        subtractedBaselines: baseline.paths,
        functions,
        modules,
        toolchainBaseline: false,
        provenance: {
          packageSha256: null,
          metroVersion: null,
          reactNativeVersion: opts.rnVersion,
          hermescVersion: opts.hbcVersion,
          hermescRnEra: null,
          repoCommit: null,
          builtAt: new Date().toISOString(),
        },
      };

      const scored = matchInventory(target, [{ file: db, layer: "project", path: "<confirm-candidate>" }], { minInstr: 8 });
      const score = scored.packages.find((p) => p.package === candidate.package && p.version === candidate.version);

      const verdict = score === undefined ? null : confirmMinimumEvidence(score, db, target, { corroborated: corroborated.has(candidate.package), ...(opts.ownedTargetFactoryHashes !== undefined ? { ownedTargetFactoryHashes: opts.ownedTargetFactoryHashes } : {}) });
      if (score !== undefined && verdict !== null && !verdict.ok && (score.tier === "high" || score.tier === "medium")) {
        // Demoted, not a build failure: target-specific, so never written to
        // the (target-independent) failure log.
        out = ({ candidate, ok: false, reason: verdict.reason ?? "minimum evidence", score, ...(usedPrereleaseVersion ? { usedPrereleaseVersion } : {}) });
        opts.onProgress?.(`  -> not confirmed: ${verdict.reason ?? "minimum evidence"} (${elapsed()})`);
      } else if (score !== undefined && verdict !== null && verdict.ok) {
        const written = [writeSignature(opts.projectDbDir, db), ...(opts.userCacheDbDir !== undefined ? [writeSignature(opts.userCacheDbDir, db)] : [])];
        out = ({ candidate, ok: true, score, writtenTo: written, ...(usedPrereleaseVersion ? { usedPrereleaseVersion } : {}) });
        opts.onProgress?.(`  -> confirmed ${candidate.package}@${candidate.version} at ${score.tier} (${elapsed()})`);
      } else {
        const reason = score === undefined ? "no eligible functions after fingerprinting" : `confidence tier ${score.tier} too low (exact ${(score.exactCoverage * 100).toFixed(1)}%)`;
        failureLog[key] = { reason, at: new Date().toISOString() };
        out = ({ candidate, ok: false, reason, ...(score !== undefined ? { score } : {}), ...(usedPrereleaseVersion ? { usedPrereleaseVersion } : {}) });
        opts.onProgress?.(`  -> not confirmed: ${reason} (${elapsed()})`);
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      failureLog[key] = { reason, at: new Date().toISOString() };
      out = ({ candidate, ok: false, reason, ...(usedPrereleaseVersion ? { usedPrereleaseVersion } : {}) });
      opts.onProgress?.(`  -> failed: ${reason.split("\n")[0]} (${elapsed()})`);
    } finally {
      if (workDir !== null) rmSync(workDir, { recursive: true, force: true });
    }
    return out;
  };

  let cursor = 0;
  const worker = async (w: number): Promise<void> => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (jobs > 1) {
      // Own Metro temp/cache dir per worker (Metro keys its cache off os.tmpdir()).
      const tmp = join(scratchDirs[w]!, ".hbc2js-tmp");
      mkdirSync(tmp, { recursive: true });
      env.TMPDIR = tmp; env.TEMP = tmp; env.TMP = tmp;
    }
    for (;;) {
      const idx = cursor++;
      if (idx >= deduped.length) return;
      results[idx] = await processOne(deduped[idx]!, scratchDirs[w]!, env);
    }
  };
  await Promise.all(scratchDirs.map((_, w) => worker(w)));

  saveFailureLog(opts.failureLogPath, failureLog);
  return results;
}
