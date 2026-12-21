// decode-cache-1215 (spec 38): the per-bundle index cache under
// ~/.cache/hbc2js/index/<sha256>/. Pins
//   (a) IDENTITY: find-string / privacy-report / decompile --fn give
//       byte-identical results from the cache, without it, and on the run that
//       builds it (in-process over a corpus spread, and through the CLI);
//   (b) DETERMINISM: two independent builds write byte-identical files;
//   (c) INTEGRITY: a damaged or truncated file is detected and rebuilt;
//   (d) CONCURRENCY: parallel cold runs agree and leave no temp files;
//   (e) CONTROL: --no-cache / HBC2JS_NO_CACHE write nothing; `cache info|clear`;
//       LRU eviction to HBC2JS_CACHE_MAX_MB.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { buildStringUseIndex, findStringUses } from "../../../src/machine.ts";
import { decompileFunction } from "../../../src/decompile.ts";
import type { ScopeScan } from "../../../src/cfg/index.ts";
import { bundleKey, decodeScopeScan, decodeStringUseIndex, encodeScopeScan, encodeStringUseIndex, evictToCap, listEntries, writeSection } from "../../../src/cache/bundle-index.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const PRIVACY = join(repoRoot(), "tests", "fixtures", "privacy", "v96.hbc");
const CLOSURES = join(CONSTRUCTS, "150-closure-created-in-inner-fn", "v99.hbc");

const fresh = (): string => mkdtempSync(join(tmpdir(), "hbc2js-cache-test-"));
const envFor = (dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, HBC2JS_CACHE_DIR: dir, HBC2JS_CACHE_MIN_BYTES: "0" };
  delete env["HBC2JS_NO_CACHE"];
  return { ...env, ...extra };
};
const run = (dir: string, args: readonly string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: envFor(dir, extra) });
const cacheFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).flatMap((k) => readdirSync(join(dir, k)).map((f) => join(dir, k, f))).sort() : []);

// JSON round trip: exactly what a later run reads back from disk.
const viaDisk = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("decode-cache (a): findStringUses from a disk-round-tripped index equals the uncached result", () => {
  const files = [PRIVACY, ...readdirSync(CONSTRUCTS).sort().filter((_, k) => k % 7 === 0).flatMap((n) => ["v94", "v99"].map((v) => join(CONSTRUCTS, n, `${v}.hbc`)))].filter(existsSync);
  assert.ok(files.length > 50, `corpus spread too small: ${files.length}`);
  const tests: ((s: string) => boolean)[] = [() => true, () => false, (s) => /e/.test(s), (s) => s.length > 6];
  for (const f of files) {
    const mod = parseHbc(readFileSync(f));
    const idx = decodeStringUseIndex(viaDisk(encodeStringUseIndex(buildStringUseIndex(mod), mod)), mod);
    for (const t of tests) assert.deepEqual(findStringUses(mod, t, idx), findStringUses(mod, t), f);
  }
});

test("decode-cache (a): decompile --fn with a stored scope scan equals the uncached render, every function", () => {
  for (const f of [CLOSURES, PRIVACY, join(CONSTRUCTS, "1220-loop-env-grandchild-closure", "v96.hbc"), join(CONSTRUCTS, "27-async-await-basic", "v94.hbc"), join(CONSTRUCTS, "27-async-await-basic", "v99.hbc")]) {
    const bytes = readFileSync(f);
    let saved: ScopeScan | undefined;
    const n = parseHbc(bytes).functions.length;
    for (let fn = 0; fn < n; fn++) {
      const plain = decompileFunction(bytes, fn, { strictEnv: false, analysis: { scanStore: { load: () => undefined, save: (s) => (saved ??= s) } } }).code;
      assert.ok(saved !== undefined || fn === parseHbc(bytes).header.globalCodeIndex, `${f}: scan never saved`);
      if (saved === undefined) continue;
      const stored = decodeScopeScan(viaDisk(encodeScopeScan(saved)), n);
      const cached = decompileFunction(bytes, fn, { strictEnv: false, analysis: { scanStore: { load: () => stored, save: () => assert.fail("a loaded scan must not be re-saved") } } }).code;
      assert.equal(cached, plain, `${f} fn#${fn}`);
    }
  }
});

test("decode-cache (a)(b)(e): CLI cold, warm and --no-cache outputs are byte-identical; cache content is deterministic", () => {
  const a = fresh();
  const b = fresh();
  try {
    const cmds = [["find-string", PRIVACY, "https?://|POST"], ["find-string", PRIVACY, "."], ["privacy-report", PRIVACY, "--no-deps", "--json"], ["decompile", CLOSURES, "--fn", "1"]];
    for (const args of cmds) {
      const off = run(a, [...args, "--no-cache"]);
      assert.equal(off.status, 0, off.stderr);
      assert.deepEqual(cacheFiles(a), [], "--no-cache wrote to the cache");
      const env = run(a, args, { HBC2JS_NO_CACHE: "1" });
      assert.equal(env.stdout, off.stdout);
      assert.deepEqual(cacheFiles(a), [], "HBC2JS_NO_CACHE wrote to the cache");
      const before = cacheFiles(b).length;
      const cold = run(b, args);
      assert.equal(cold.status, 0, cold.stderr);
      // The run that builds a section says so in one stderr line (a section
      // another command already built is reused silently).
      assert.equal(/bundle index cache/.test(cold.stderr), cacheFiles(b).length > before, cold.stderr);
      assert.ok(cold.stderr.split("\n").filter((l) => l.includes("bundle index cache")).length <= 1);
      const warm = run(b, args);
      assert.doesNotMatch(warm.stderr, /bundle index cache/, "warm run is silent about the cache");
      assert.equal(cold.stdout, off.stdout, `cold ${args.join(" ")}`);
      assert.equal(warm.stdout, off.stdout, `warm ${args.join(" ")}`);
      assert.equal(warm.stderr, off.stderr);
    }
    // (b): an independent build in another root is byte-identical.
    for (const args of cmds) run(a, args);
    const fa = cacheFiles(a);
    const fb = cacheFiles(b);
    assert.deepEqual(fa.map((p) => p.slice(a.length)), fb.map((p) => p.slice(b.length)));
    assert.equal(fa.length, 3, `expected find-string + strings + scope-scan sections, got ${fa.length}`);
    for (let i = 0; i < fa.length; i++) assert.ok(readFileSync(fa[i]!).equals(readFileSync(fb[i]!)), `${fa[i]} differs between builds`);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("decode-cache (c): a damaged, truncated or foreign cache file is detected and rebuilt", () => {
  const d = fresh();
  try {
    const args = ["find-string", PRIVACY, "https?://|POST"];
    const want = run(d, [...args, "--no-cache"]).stdout;
    run(d, args);
    const [file] = cacheFiles(d).filter((f) => f.includes("find-string-"));
    assert.ok(file !== undefined);
    const good = readFileSync(file);
    const damage = [
      (b: Buffer) => b.subarray(0, b.length - 7), // truncated
      (b: Buffer) => {
        const c = Buffer.from(b);
        const at = c.indexOf("\n") + 20;
        c[at] = c[at] === 0x31 ? 0x32 : 0x31; // one payload digit changed
        return c;
      },
      (b: Buffer) => Buffer.from(b.toString("utf8").replace(/"sha256":"[0-9a-f]+"/, `"sha256":"${"0".repeat(64)}"`)), // checksum mismatch
      () => Buffer.from("not json\n{}"),
    ];
    for (const hurt of damage) {
      writeFileSync(file, hurt(good));
      const r = run(d, args);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, want);
      assert.match(r.stderr, /damaged; rebuilding/);
      assert.ok(readFileSync(file).equals(good), "rebuilt file equals the original build");
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("decode-cache (d): concurrent cold runs agree and leave one complete file, no temp files", async () => {
  const d = fresh();
  try {
    const args = ["find-string", PRIVACY, "."];
    const want = run(d, [...args, "--no-cache"]).stdout;
    const one = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [CLI, ...args], { env: envFor(d) });
        let out = "";
        p.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
      });
    const outs = await Promise.all([one(), one(), one(), one()]);
    for (const o of outs) assert.equal(o, want);
    const files = cacheFiles(d);
    assert.equal(files.filter((f) => f.includes(".tmp-")).length, 0, files.join("\n"));
    const warm = run(d, args);
    assert.equal(warm.stdout, want);
    assert.doesNotMatch(warm.stderr, /bundle index cache/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("decode-cache (e): LRU eviction to the size cap keeps the most recently used bundle", () => {
  const d = fresh();
  const saved = { dir: process.env["HBC2JS_CACHE_DIR"], max: process.env["HBC2JS_CACHE_MAX_MB"] };
  try {
    process.env["HBC2JS_CACHE_DIR"] = d;
    process.env["HBC2JS_CACHE_MAX_MB"] = "1000";
    const payload = { blob: "x".repeat(400_000) };
    const bundles = [1, 2, 3].map((k) => new Uint8Array([k, k, k]));
    for (const b of bundles) assert.ok(writeSection(b, "strings", payload));
    const keys = listEntries().map((e) => e.key);
    assert.equal(keys.length, 3);
    // Ages: bundle 0 oldest, bundle 1 newest.
    const sorted = bundles.map((b) => bundleKey(b));
    assert.deepEqual([...keys].sort(), [...sorted].sort());
    utimesSync(join(d, sorted[0]!), 1000, 1000);
    utimesSync(join(d, sorted[2]!), 2000, 2000);
    utimesSync(join(d, sorted[1]!), 3000, 3000);
    process.env["HBC2JS_CACHE_MAX_MB"] = String(0.9); // room for two entries
    assert.deepEqual(evictToCap(), [sorted[0]]);
    process.env["HBC2JS_CACHE_MAX_MB"] = String(0.3); // room for none: `keep` survives
    assert.deepEqual(evictToCap(sorted[2]), [sorted[1]]);
    assert.deepEqual(listEntries().map((e) => e.key), [sorted[2]]);
  } finally {
    for (const [k, v] of [["HBC2JS_CACHE_DIR", saved.dir], ["HBC2JS_CACHE_MAX_MB", saved.max]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(d, { recursive: true, force: true });
  }
});

test("decode-cache (e): hbc2js cache info|clear", () => {
  const d = fresh();
  try {
    run(d, ["find-string", PRIVACY, "POST"]);
    const info = JSON.parse(run(d, ["cache", "info", "--json"]).stdout) as { root: string; entries: { bundleSha256: string; files: string[] }[] };
    assert.equal(info.root, d);
    assert.equal(info.entries.length, 1);
    assert.match(info.entries[0]!.bundleSha256, /^[0-9a-f]{64}$/);
    assert.match(run(d, ["cache", "info"]).stdout, /bundles: 1,/);
    assert.match(run(d, ["cache", "clear"]).stdout, /removed 1 bundle index/);
    assert.deepEqual(cacheFiles(d), []);
    assert.equal(run(d, ["cache", "bogus"]).status, 2);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
