// src/cache/bundle-index.ts — the per-bundle index cache (decode-cache-1215).
//
// The fast query commands (`find-string`, `privacy-report`, `decompile --fn`)
// each start with a whole-bundle decode pass whose result depends only on the
// bundle's bytes. That result is stored once per bundle under
//   <root>/<sha256 of the bundle>/<section>-<hbc2js version>-f<FORMAT>.json
// and loaded by later runs. <root> is $HBC2JS_CACHE_DIR, else
// $XDG_CACHE_HOME/hbc2js/index, else ~/.cache/hbc2js/index.
//
// Each file is one JSON header line (format, hbc2js version, section, bundle
// hash, payload sha256 and length) then the JSON payload. A file whose header
// or checksum does not match is treated as a miss and rebuilt. Writes go to a
// unique temp file in the same directory, then an atomic rename, so concurrent
// writers never expose a partial file. Content is a pure function of the
// bundle bytes: no timestamps; recency for LRU eviction lives in directory
// mtimes only.
//
// Off: `--no-cache` (the CLI sets HBC2JS_NO_CACHE=1) or HBC2JS_NO_CACHE=1.
// Bundles under HBC2JS_CACHE_MIN_BYTES (default 1 MB) are not cached: they
// decode in well under a second. Size cap HBC2JS_CACHE_MAX_MB (default 2048).

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FunctionFamilies } from "../cfg/index.ts";
import type { ScopeScan } from "../cfg/index.ts";
import type { EnvCreateSite } from "../cfg/env-graph.ts";
import type { FunctionKind, FunctionKindInfo, GeneratorEra } from "../cfg/types.ts";
import type { HbcModule } from "../parse/types.ts";
import { buildStringUseIndex } from "../machine.ts";
import type { StringUseIndex } from "../machine.ts";
import { VERSION } from "../version.ts";

/** Bump when any section's payload shape or meaning changes. */
export const FORMAT_VERSION = 1;

const DEFAULT_MIN_BYTES = 1_000_000;
const DEFAULT_MAX_MB = 2048;

export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env["HBC2JS_CACHE_DIR"]) return env["HBC2JS_CACHE_DIR"];
  const base = env["XDG_CACHE_HOME"] || join(homedir(), ".cache");
  return join(base, "hbc2js", "index");
}

export function cacheDisabled(): boolean {
  const v = process.env["HBC2JS_NO_CACHE"];
  return v !== undefined && v !== "" && v !== "0";
}

function numEnv(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

export function cacheMaxBytes(): number {
  return numEnv("HBC2JS_CACHE_MAX_MB", DEFAULT_MAX_MB) * 1024 * 1024;
}

/** Whether a bundle of these bytes uses the cache at all. */
export function cacheApplies(bytes: Uint8Array): boolean {
  return !cacheDisabled() && bytes.length >= numEnv("HBC2JS_CACHE_MIN_BYTES", DEFAULT_MIN_BYTES);
}

const keyMemo = new WeakMap<Uint8Array, string>();
export function bundleKey(bytes: Uint8Array): string {
  let k = keyMemo.get(bytes);
  if (k === undefined) keyMemo.set(bytes, (k = createHash("sha256").update(bytes).digest("hex")));
  return k;
}

interface Header {
  readonly format: number;
  readonly hbc2js: string;
  readonly section: string;
  readonly bundle: string;
  readonly sha256: string;
  readonly length: number;
}

const sectionFile = (dir: string, section: string): string => join(dir, `${section}-${VERSION}-f${FORMAT_VERSION}.json`);

/** Where `section` of the bundle `bytes` lives under `root`. */
export function sectionPath(bytes: Uint8Array, section: string, root: string = cacheRoot()): string {
  return sectionFile(join(root, bundleKey(bytes)), section);
}

/** The payload of a valid cache file, or undefined (missing, stale, corrupt).
 *  `corrupt` is set when a file exists but fails its header/checksum. */
export function readSection(bytes: Uint8Array, section: string, root: string = cacheRoot()): { payload?: unknown; corrupt: boolean } {
  const key = bundleKey(bytes);
  const dir = join(root, key);
  let raw: string;
  try {
    raw = readFileSync(sectionFile(dir, section), "utf8");
  } catch {
    return { corrupt: false };
  }
  try {
    const nl = raw.indexOf("\n");
    if (nl < 0) return { corrupt: true };
    const h = JSON.parse(raw.slice(0, nl)) as Header;
    const body = raw.slice(nl + 1);
    if (h.format !== FORMAT_VERSION || h.hbc2js !== VERSION || h.section !== section || h.bundle !== key) return { corrupt: true };
    if (h.length !== body.length || createHash("sha256").update(body).digest("hex") !== h.sha256) return { corrupt: true };
    const payload: unknown = JSON.parse(body);
    try {
      const now = new Date();
      utimesSync(dir, now, now); // LRU recency
    } catch {
      /* read-only cache: still usable */
    }
    return { payload, corrupt: false };
  } catch {
    return { corrupt: true };
  }
}

/** Store a section: temp file in the same directory, then atomic rename.
 *  Never throws (an unwritable cache only costs the speed-up). */
export function writeSection(bytes: Uint8Array, section: string, payload: unknown, root: string = cacheRoot()): boolean {
  const key = bundleKey(bytes);
  const dir = join(root, key);
  const body = JSON.stringify(payload);
  const header: Header = { format: FORMAT_VERSION, hbc2js: VERSION, section, bundle: key, sha256: createHash("sha256").update(body).digest("hex"), length: body.length };
  const file = sectionFile(dir, section);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(header)}\n${body}`);
    renameSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* never created */
    }
    return false;
  }
  try {
    evictToCap(key, root);
  } catch {
    /* eviction is best-effort */
  }
  return true;
}

export interface CacheEntry {
  readonly key: string;
  readonly bytes: number;
  readonly files: readonly string[];
  readonly lastUsedMs: number;
}

export function listEntries(root: string = cacheRoot()): CacheEntry[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: CacheEntry[] = [];
  for (const key of names.sort()) {
    const dir = join(root, key);
    try {
      const st = statSync(dir);
      if (!st.isDirectory()) continue;
      const files = readdirSync(dir).sort();
      let bytes = 0;
      for (const f of files) bytes += statSync(join(dir, f)).size;
      out.push({ key, bytes, files, lastUsedMs: st.mtimeMs });
    } catch {
      /* raced with a clear */
    }
  }
  return out;
}

/** Least-recently-used eviction down to the size cap; `keep` is never evicted. */
export function evictToCap(keep?: string, root: string = cacheRoot()): string[] {
  const cap = cacheMaxBytes();
  const entries = listEntries(root);
  let total = entries.reduce((a, e) => a + e.bytes, 0);
  const evicted: string[] = [];
  for (const e of [...entries].sort((a, b) => a.lastUsedMs - b.lastUsedMs || (a.key < b.key ? -1 : 1))) {
    if (total <= cap) break;
    if (e.key === keep) continue;
    rmSync(join(root, e.key), { recursive: true, force: true });
    total -= e.bytes;
    evicted.push(e.key);
  }
  return evicted;
}

export function clearCache(): number {
  const n = listEntries().length;
  rmSync(cacheRoot(), { recursive: true, force: true });
  return n;
}

/** Load a section, or build, store and return it, telling `note` (one line,
 *  for the CLI's stderr; this module never writes to a stream) when it builds. Never throws for cache reasons: an unreadable or
 *  unwritable cache only costs the speed-up. `cached` is true on a hit;
 *  `path` is null when nothing could be stored. */
export function loadOrBuildSection<T>(bytes: Uint8Array, section: string, build: () => T, codec: { encode(v: T): unknown; decode(p: unknown): T }, opts: { readonly note?: (msg: string) => void; readonly root?: string } = {}): { value: T; cached: boolean; path: string | null } {
  const root = opts.root ?? cacheRoot();
  const got = readSection(bytes, section, root);
  if (got.payload !== undefined) {
    try {
      return { value: codec.decode(got.payload), cached: true, path: sectionPath(bytes, section, root) };
    } catch {
      got.corrupt = true;
    }
  }
  const dir = join(root, bundleKey(bytes));
  opts.note?.(got.corrupt ? `the bundle index cache in ${dir} is damaged; rebuilding it` : `building the bundle index cache (first run on this bundle; later runs reuse it): ${dir}`);
  const value = build();
  const stored = writeSection(bytes, section, codec.encode(value), root);
  return { value, cached: false, path: stored ? sectionPath(bytes, section, root) : null };
}

/** `loadOrBuildSection` for a bundle the cache applies to, else `undefined`
 *  (the caller then runs its uncached path). */
function cachedSection<T>(bytes: Uint8Array, section: string, note: (msg: string) => void, build: () => T, encode: (v: T) => unknown, decode: (p: unknown) => T): T | undefined {
  if (!cacheApplies(bytes)) return undefined;
  return loadOrBuildSection(bytes, section, build, { encode, decode }, { note }).value;
}

// ---- section "strings": StringUseIndex ------------------------------------

/** Flat `[key, n, v1..vn, key, n, ...]` encoding of a map of number lists. */
function flatLists(m: ReadonlyMap<number, readonly number[]>): number[] {
  const out: number[] = [];
  for (const [k, v] of m) out.push(k, v.length, ...v);
  return out;
}
function unflatLists(a: readonly number[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (let i = 0; i < a.length; ) {
    const k = a[i]!;
    const n = a[i + 1]!;
    if (!Number.isInteger(k) || !Number.isInteger(n) || n < 0 || i + 2 + n > a.length) throw new Error("bad list encoding");
    out.set(k, a.slice(i + 2, i + 2 + n));
    i += 2 + n;
  }
  return out;
}

interface StringsPayload {
  readonly functions: number;
  readonly strings: number;
  readonly uses: number[];
  readonly bufUses: number[];
  readonly undecodable: number;
  readonly moduleOfFn: number[];
  readonly moduleCount: number;
}

export function encodeStringUseIndex(idx: StringUseIndex, mod: HbcModule): StringsPayload {
  const m: number[] = [];
  for (const [f, id] of idx.moduleOfFn) m.push(f, id);
  return { functions: mod.functions.length, strings: mod.strings.count, uses: flatLists(idx.uses), bufUses: flatLists(idx.bufUses), undecodable: idx.undecodable, moduleOfFn: m, moduleCount: idx.moduleCount };
}

export function decodeStringUseIndex(p: unknown, mod: HbcModule): StringUseIndex {
  const s = p as StringsPayload;
  if (s.functions !== mod.functions.length || s.strings !== mod.strings.count) throw new Error("index does not describe this module");
  if (!Array.isArray(s.moduleOfFn) || s.moduleOfFn.length % 2 !== 0) throw new Error("bad moduleOfFn");
  const moduleOfFn = new Map<number, number>();
  for (let i = 0; i < s.moduleOfFn.length; i += 2) moduleOfFn.set(s.moduleOfFn[i]!, s.moduleOfFn[i + 1]!);
  return { uses: unflatLists(s.uses), bufUses: unflatLists(s.bufUses), undecodable: s.undecodable, moduleOfFn, moduleCount: s.moduleCount };
}

/** The string-use index of this bundle (cached), or undefined when the cache
 *  is off for it. `note` gets the one line a build prints. */
export function stringUseIndexFor(bytes: Uint8Array, mod: HbcModule, note: (msg: string) => void): StringUseIndex | undefined {
  return cachedSection(bytes, "strings", note, () => buildStringUseIndex(mod), (v) => encodeStringUseIndex(v, mod), (p) => decodeStringUseIndex(p, mod));
}

// ---- section "scope-scan": the scoped analysis's whole-bundle pass --------

interface ScanPayload {
  readonly functions: number;
  /** Family root of every function. */
  readonly roots: number[];
  /** `[fn, n, (offset, opcode, size) x n, ...]` in the scan's own order. */
  readonly envCreates: (number | string)[];
  /** Per function: [kind, era, evidence, inner, trampoline, shimRequired]. */
  readonly kinds: [FunctionKind, GeneratorEra, FunctionKindInfo["evidence"], number | null, number | null, boolean][];
}

export function encodeScopeScan(scan: ScopeScan): ScanPayload {
  const env: (number | string)[] = [];
  for (const [fn, sites] of scan.envCreates) {
    env.push(fn, sites.length);
    for (const s of sites) env.push(s.offset, s.opcode, s.size);
  }
  return {
    functions: scan.kinds.length,
    roots: [...scan.family.roots()],
    envCreates: env,
    kinds: scan.kinds.map((k) => [k.kind, k.era, k.evidence, k.innerFunctionIndex, k.trampolineFunctionIndex, k.shimRequired]),
  };
}

export function decodeScopeScan(p: unknown, functionCount: number): ScopeScan {
  const s = p as ScanPayload;
  if (s.functions !== functionCount || s.roots.length !== functionCount || s.kinds.length !== functionCount) throw new Error("scan does not describe this module");
  const roots = Int32Array.from(s.roots);
  for (const r of roots) if (r < 0 || r >= functionCount || roots[r] !== r) throw new Error("bad family roots");
  const envCreates = new Map<number, readonly EnvCreateSite[]>();
  for (let i = 0; i < s.envCreates.length; ) {
    const fn = s.envCreates[i] as number;
    const n = s.envCreates[i + 1] as number;
    const sites: EnvCreateSite[] = [];
    for (let k = 0; k < n; k++) {
      const at = i + 2 + 3 * k;
      sites.push({ offset: s.envCreates[at] as number, opcode: s.envCreates[at + 1] as string, size: s.envCreates[at + 2] as number });
    }
    envCreates.set(fn, sites);
    i += 2 + 3 * n;
  }
  const kinds: FunctionKindInfo[] = s.kinds.map(([kind, era, evidence, inner, tramp, shim], functionIndex) => ({
    functionIndex,
    kind,
    era,
    evidence,
    innerFunctionIndex: inner,
    trampolineFunctionIndex: tramp,
    shimRequired: shim,
  }));
  return { family: new FunctionFamilies(functionCount, roots), envCreates, kinds };
}

/** An `AnalysisOptions.scanStore` backed by the cache, or undefined when the
 *  cache is off for this bundle. */
export function scanStoreFor(bytes: Uint8Array, note: (msg: string) => void): { load(functionCount: number): ScopeScan | undefined; save(scan: ScopeScan): void } | undefined {
  if (!cacheApplies(bytes)) return undefined;
  let corrupt = false;
  return {
    load(functionCount: number): ScopeScan | undefined {
      const got = readSection(bytes, "scope-scan");
      corrupt = got.corrupt;
      if (got.payload === undefined) return undefined;
      try {
        return decodeScopeScan(got.payload, functionCount);
      } catch {
        corrupt = true;
        return undefined;
      }
    },
    save(scan: ScopeScan): void {
      const dir = join(cacheRoot(), bundleKey(bytes));
      note(corrupt ? `the bundle index cache in ${dir} is damaged; rebuilt it` : `built the bundle index cache (first run on this bundle; later runs reuse it): ${dir}`);
      writeSection(bytes, "scope-scan", encodeScopeScan(scan));
    },
  };
}
