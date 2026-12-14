// Sweep 2026-09-03 finding 2: several gate/artifact test files independently
// `decompile()`/`splitProject()` the *same* bundle (rn-template-0.72) with
// the *same* options — the single heaviest repeated unit of gate wall time.
//
// `node --test` runs each `*.test.ts` as its own child process (verified
// empirically; there is no `--experimental-test-isolation=none` in use
// here), so a plain in-memory memo only pays off for repeated calls *inside*
// one file — most of these files already get that for free via a
// module-scope `const result = splitProject(...)`. The actual cross-file win
// needs a cache that survives process exit: this stores the full
// `decompile()`/`splitProject()` result on disk in `os.tmpdir()`, using
// `node:v8`'s structured-clone serializer (not JSON — `DecompileResult` and
// `SplitResult` carry `Map`s and `Uint8Array`s that JSON can't round-trip),
// keyed by (bundle bytes hash, options, a fingerprint of every `src/**/*.ts`
// file's content). Any edit under `src/` changes the fingerprint and the
// next call recomputes and overwrites the entry — a stale hit is not
// possible without also touching mtimes, and a partial write can't corrupt a
// reader because writes land in a temp file first and are renamed into place
// (atomic on both POSIX filesystems this project targets).
//
// This is deliberately narrow: it caches `decompile`/`splitProject`
// directly, not the tool-level wrappers (`measureApp`, `measureJsxRecoverBundle`,
// …) that read their own bytes and call them internally — those stay
// uncached here (see the work log's 2026-09-03 entry for the list).
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { analyseModule } from "../../src/cfg/index.ts";
import { decompile as decompileImpl, parseForDecompile } from "../../src/decompile.ts";
import type { DecompileOptions, DecompileResult } from "../../src/decompile.ts";
import { parseHbc } from "../../src/parse/module.ts";
import { splitProject as splitProjectImpl } from "../../src/split/index.ts";
import type { SplitOptions, SplitResult } from "../../src/split/index.ts";
import { repoRoot } from "./paths.ts";

let srcFingerprintCache: string | undefined;

/** sha1 of every `src/**\/*.ts` file's path+content. Cheap (a few hundred
 *  `stat`s) and memoised per process; recomputing per call would still be
 *  fine but there is no reason to pay it twice in one file. */
function srcFingerprint(): string {
  if (srcFingerprintCache !== undefined) return srcFingerprintCache;
  const h = createHash("sha1");
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      h.update(`${p.slice(repoRoot().length)}\0`);
      h.update(readFileSync(p));
      h.update("\0");
    }
  };
  walk(join(repoRoot(), "src"));
  srcFingerprintCache = h.digest("hex");
  return srcFingerprintCache;
}

function cacheDir(): string {
  const dir = join(tmpdir(), "hbc2js-test-decompile-cache-v1");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Deterministic (key-sorted) stringify — good enough for the plain
 *  string/number/boolean/array option shapes `DecompileOptions`/`SplitOptions`
 *  actually use; not a general-purpose canonicaliser. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "undefined";
}

function cacheKey(kind: string, bytes: Uint8Array, opts: unknown): string {
  const h = createHash("sha1");
  h.update(kind).update(":").update(bytes).update(":").update(stableStringify(opts)).update(":").update(srcFingerprint());
  return h.digest("hex");
}

function readCache<T>(key: string): T | undefined {
  try {
    return deserialize(readFileSync(join(cacheDir(), `${key}.v8`))) as T;
  } catch {
    return undefined;
  }
}

function writeCache(key: string, value: unknown): void {
  const dir = cacheDir();
  const target = join(dir, `${key}.v8`);
  const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmp, serialize(value));
    renameSync(tmp, target);
  } catch {
    // Best-effort cache: a write race, a full disk or a shared-tmpdir
    // permission wrinkle must never fail a test that would otherwise pass.
  }
}

// `DecompileResult.module`/`SplitResult.module`+`.analysis` are excluded
// from the cached blob: `HbcModule.sections` embeds a real closure
// (`src/parse/sections.ts`'s `span()`), which `v8.serialize` refuses (it
// throws for the whole value, not just that field), and `ModuleAnalysis` is
// large enough that serialising it is not obviously a win either. Both are
// cheap to rebuild on a cache hit — `parseHbc`/`parseForDecompile` take
// ~15 ms and `analyseModule` ~65 ms on the RN template bundle, against a
// multi-second `decompile`/`splitProject` — and `splitProject`/`decompile`
// call them with fixed arguments (`parseHbc(bytes)`,
// `analyseModule(module, { strictEnv: false })` for split; `parseForDecompile
// (bytes, opts)`, `analyseModule(module, { strictEnv, ...opts.analysis })`
// for decompile), so the rebuild is exact, not an approximation.
type CachedDecompile = Omit<DecompileResult, "module">;

// Single-flight (test-speed audit 2026-12-14, item 2): `node --test` runs
// files in parallel, so several processes used to miss the same key at the
// same moment and all compute it. The first process to miss now takes
// `<key>.lock` (O_EXCL create, holding its pid); the others poll for the
// entry. A lock whose pid is gone, or older than LOCK_STALE_MS, is broken;
// after LOCK_WAIT_MS a waiter computes on its own. The cache stays
// best-effort: no path here can fail a test that computing directly passes.
const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 30 * 60_000;
const LOCK_WAIT_MS = 20 * 60_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lock: string): boolean {
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > LOCK_STALE_MS) return true;
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return age > 30_000;
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return false; // vanished: the holder finished, the next loop reads the entry
  }
}

function singleFlight<C, R>(key: string, fromHit: (hit: C) => R, compute: () => { readonly result: R; readonly cacheable: C | undefined }): R {
  const lock = join(cacheDir(), `${key}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const hit = readCache<C>(key);
    if (hit !== undefined) return fromHit(hit);
    let fd: number | undefined;
    try {
      fd = openSync(lock, "wx");
    } catch {
      fd = undefined;
    }
    if (fd !== undefined) {
      try {
        writeSync(fd, String(process.pid));
        closeSync(fd);
        const raced = readCache<C>(key);
        if (raced !== undefined) return fromHit(raced);
        const { result, cacheable } = compute();
        if (cacheable !== undefined) writeCache(key, cacheable);
        return result;
      } finally {
        try {
          unlinkSync(lock);
        } catch {
          // already broken as stale by another process
        }
      }
    }
    if (lockIsStale(lock)) {
      try {
        unlinkSync(lock);
      } catch {
        // another waiter broke it first
      }
      continue;
    }
    if (Date.now() > deadline) return compute().result;
    sleepSync(LOCK_POLL_MS);
  }
}

// `moduleName` normalisation (test-speed audit 2026-12-14, item 1): the
// option only names the module in the emitted header comment
// (`// hbc2js -- decompiled from <name>`, or the scoped-render header for
// `functionIndex`), yet every corpus consumer passes a different one ("01",
// "x", the fixture name, its path), so the same default-options corpus
// decompile was keyed — and computed — once per file. For a plain name the
// key drops `moduleName`; the entry is computed with MODULE_NAME_SENTINEL and
// the caller's name is substituted back. The swap is checked on every compute
// (the sentinel must occur exactly once in `code` and nowhere else in the
// result); if that ever fails the result is returned uncached under the
// caller's own name, so a consumer always gets the bytes it would have
// computed itself. tests/gate/tooling/decompiled-cache.test.ts pins this.
const MODULE_NAME_SENTINEL = "hbc2jsCacheModuleNameSentinel7f3a";
const PLAIN_MODULE_NAME = /^[A-Za-z0-9_./-]+$/;

/** Memoised `decompile()` — same bytes + same options (deep-equal, not
 *  reference-equal; `moduleName` normalised as above) returns the same
 *  `DecompileResult`, computed at most once across every process in a single
 *  `npm test` run (single-flight), and reused by later runs on the same
 *  machine until `src/**` or the inputs change. */
export function cachedDecompile(bytes: Uint8Array, opts: DecompileOptions = {}): DecompileResult {
  const name = opts.moduleName ?? "input.hbc";
  if (!PLAIN_MODULE_NAME.test(name)) return cachedDecompileExact(bytes, opts);
  const { moduleName: _name, ...rest } = opts;
  const key = cacheKey("decompile-anyname", bytes, rest);
  const rename = (code: string): string => code.split(MODULE_NAME_SENTINEL).join(name);
  return singleFlight<CachedDecompile, DecompileResult>(
    key,
    (hit) => ({ ...hit, code: rename(hit.code), module: parseForDecompile(bytes, opts).module }),
    () => {
      const generic = decompileImpl(bytes, { ...rest, moduleName: MODULE_NAME_SENTINEL });
      const { module, ...cacheable } = generic;
      const { code: _code, ...others } = cacheable;
      let othersText: string;
      try {
        othersText = JSON.stringify(others);
      } catch {
        othersText = MODULE_NAME_SENTINEL;
      }
      if (generic.code.split(MODULE_NAME_SENTINEL).length !== 2 || othersText.includes(MODULE_NAME_SENTINEL)) {
        return { result: decompileImpl(bytes, opts), cacheable: undefined };
      }
      return { result: { ...cacheable, code: rename(generic.code), module }, cacheable };
    },
  );
}

/** `cachedDecompile` keyed on the exact options (used for a `moduleName` the
 *  normalisation does not cover). */
function cachedDecompileExact(bytes: Uint8Array, opts: DecompileOptions): DecompileResult {
  return singleFlight<CachedDecompile, DecompileResult>(
    cacheKey("decompile", bytes, opts),
    (hit) => ({ ...hit, module: parseForDecompile(bytes, opts).module }),
    () => {
      const result = decompileImpl(bytes, opts);
      const { module: _module, ...cacheable } = result;
      return { result, cacheable };
    },
  );
}

type CachedSplit = Omit<SplitResult, "module" | "analysis">;

/** Memoised `splitProject()`, same contract as `cachedDecompile` (exact
 *  options key, single-flight). */
export function cachedSplitProject(bytes: Uint8Array, opts: SplitOptions = {}): SplitResult {
  return singleFlight<CachedSplit, SplitResult>(
    cacheKey("split", bytes, opts),
    (hit) => {
      const module = parseHbc(bytes);
      const analysis = analyseModule(module, { strictEnv: false });
      return { ...hit, module, analysis };
    },
    () => {
      const result = splitProjectImpl(bytes, opts);
      const { module: _module, analysis: _analysis, ...cacheable } = result;
      return { result, cacheable };
    },
  );
}

/** Test-only view of the key and directory (tests/gate/tooling/decompiled-cache.test.ts). */
export const cacheInternals = {
  dir: cacheDir,
  decompileKey: (bytes: Uint8Array, opts: DecompileOptions = {}): string => {
    const { moduleName: _name, ...rest } = opts;
    return cacheKey("decompile-anyname", bytes, rest);
  },
  sentinel: MODULE_NAME_SENTINEL,
};
