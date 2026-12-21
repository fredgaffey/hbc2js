// Unit tests for src/cache/bundle-index.ts (docs/specs/38-bundle-index-cache.md):
// env knobs, every header check, LRU recency, write-time eviction, decode
// validation of both sections, and the "damaged" note. Added for the mutation
// check of the module; the CLI-level acceptance tests are in bundle-index.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bundleKey, cacheDisabled, cacheMaxBytes, decodeScopeScan, decodeStringUseIndex, listEntries, loadOrBuildSection, readSection, scanStoreFor, sectionPath, writeSection } from "../../../src/cache/bundle-index.ts";
import { FunctionFamilies } from "../../../src/cfg/index.ts";
import type { ScopeScan } from "../../../src/cfg/index.ts";
import type { HbcModule } from "../../../src/parse/types.ts";

const KNOBS = ["HBC2JS_NO_CACHE", "HBC2JS_CACHE_MAX_MB", "HBC2JS_CACHE_MIN_BYTES", "HBC2JS_CACHE_DIR"] as const;

function withEnv(env: Partial<Record<(typeof KNOBS)[number], string>>, fn: () => void): void {
  const saved = KNOBS.map((k) => [k, process.env[k]] as const);
  for (const k of KNOBS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    for (const [k, v] of saved) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const tmp = (): string => mkdtempSync(join(tmpdir(), "hbc2js-bic-unit-"));

test("bundle-index unit: HBC2JS_NO_CACHE=0 leaves the cache on; a negative or junk size cap falls back to the default", () => {
  withEnv({ HBC2JS_NO_CACHE: "0" }, () => assert.equal(cacheDisabled(), false));
  withEnv({ HBC2JS_NO_CACHE: "1" }, () => assert.equal(cacheDisabled(), true));
  withEnv({ HBC2JS_CACHE_MAX_MB: "-5" }, () => assert.equal(cacheMaxBytes(), 2048 * 1024 * 1024));
  withEnv({ HBC2JS_CACHE_MAX_MB: "abc" }, () => assert.equal(cacheMaxBytes(), 2048 * 1024 * 1024));
  withEnv({ HBC2JS_CACHE_MAX_MB: "3" }, () => assert.equal(cacheMaxBytes(), 3 * 1024 * 1024));
});

test("bundle-index unit: each header field is checked; a file with a valid checksum but a wrong header is corrupt", () => {
  const root = tmp();
  try {
    const bytes = new Uint8Array([1, 2, 3]);
    assert.ok(writeSection(bytes, "s", { a: 1 }, root));
    const file = sectionPath(bytes, "s", root);
    const good = readFileSync(file, "utf8");
    assert.deepEqual(readSection(bytes, "s", root), { payload: { a: 1 }, corrupt: false });
    const nl = good.indexOf("\n");
    const header = JSON.parse(good.slice(0, nl)) as Record<string, unknown>;
    const body = good.slice(nl + 1);
    for (const [field, bad] of [["format", 999], ["hbc2js", "0.0.0-other"], ["section", "other"], ["bundle", "0".repeat(64)], ["length", body.length + 1]] as const) {
      writeFileSync(file, `${JSON.stringify({ ...header, [field]: bad })}\n${body}`);
      assert.deepEqual(readSection(bytes, "s", root), { corrupt: true }, `header field ${field}`);
    }
    writeFileSync(file, body); // no header line at all
    assert.deepEqual(readSection(bytes, "s", root), { corrupt: true }, "no newline");
    writeFileSync(file, good);
    assert.equal(readSection(bytes, "s", root).corrupt, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundle-index unit: a hit refreshes the bundle directory's mtime (LRU recency); stray files in the root are not entries", () => {
  const root = tmp();
  try {
    const bytes = new Uint8Array([4, 5]);
    writeSection(bytes, "s", [1], root);
    const dir = dirname(sectionPath(bytes, "s", root));
    utimesSync(dir, 1000, 1000);
    readSection(bytes, "s", root);
    assert.ok(statSync(dir).mtimeMs > 1_000_000, "hit touched the directory");
    writeFileSync(join(root, "stray.txt"), "x");
    assert.deepEqual(listEntries(root).map((e) => e.key), [bundleKey(bytes)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundle-index unit: writing a section evicts least recently used bundles down to the cap, never the one just written", () => {
  const root = tmp();
  try {
    withEnv({ HBC2JS_CACHE_MAX_MB: String(3000 / (1024 * 1024)) }, () => {
      const big = "x".repeat(2000);
      const a = new Uint8Array([10]);
      const b = new Uint8Array([11]);
      writeSection(a, "s", big, root);
      utimesSync(dirname(sectionPath(a, "s", root)), 1000, 1000);
      writeSection(b, "s", big, root);
      assert.deepEqual(listEntries(root).map((e) => e.key), [bundleKey(b)]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundle-index unit: a payload that passes the checksum but fails decoding is reported as damaged and rebuilt", () => {
  const root = tmp();
  try {
    const bytes = new Uint8Array([7]);
    writeSection(bytes, "s", { v: "old" }, root);
    const notes: string[] = [];
    const r = loadOrBuildSection(bytes, "s", () => 42, { encode: (v) => ({ n: v }), decode: (p) => { if (typeof (p as { n?: unknown }).n !== "number") throw new Error("bad"); return (p as { n: number }).n; } }, { root, note: (m) => notes.push(m) });
    assert.deepEqual([r.value, r.cached], [42, false]);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /damaged; rebuilding/);
    const again = loadOrBuildSection(bytes, "s", () => 0, { encode: (v) => ({ n: v }), decode: (p) => (p as { n: number }).n }, { root });
    assert.deepEqual([again.value, again.cached], [42, true]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundle-index unit: the strings section rejects a payload for another module and a list running past its end", () => {
  const mod = { functions: { length: 3 }, strings: { count: 5 } } as unknown as HbcModule;
  const ok = { functions: 3, strings: 5, uses: [1, 2, 0, 2], bufUses: [], undecodable: 0, moduleOfFn: [0, 9], moduleCount: 1 };
  const ix = decodeStringUseIndex(ok, mod);
  assert.deepEqual([...ix.uses], [[1, [0, 2]]]);
  assert.throws(() => decodeStringUseIndex({ ...ok, functions: 4 }, mod), /does not describe/);
  assert.throws(() => decodeStringUseIndex({ ...ok, strings: 6 }, mod), /does not describe/);
  assert.throws(() => decodeStringUseIndex({ ...ok, uses: [1, 5, 0] }, mod), /bad list/);
});

function tinyScan(): ScopeScan {
  return {
    family: new FunctionFamilies(2, Int32Array.from([0, 0])),
    envCreates: new Map(),
    kinds: [0, 1].map((functionIndex) => ({ functionIndex, kind: "plain", era: "none", evidence: [], innerFunctionIndex: null, trampolineFunctionIndex: null, shimRequired: false })),
  } as unknown as ScopeScan;
}

test("bundle-index unit: the scope-scan section rejects another function count and broken family roots", () => {
  const ok = { functions: 2, roots: [0, 0], envCreates: [1, 1, 4, "CreateEnvironment", 2], kinds: [["plain", "none", [], null, null, false], ["plain", "none", [], null, null, false]] };
  const s = decodeScopeScan(ok, 2);
  assert.deepEqual([...s.envCreates], [[1, [{ offset: 4, opcode: "CreateEnvironment", size: 2 }]]]);
  assert.throws(() => decodeScopeScan({ ...ok, functions: 3 }, 2), /does not describe/);
  assert.throws(() => decodeScopeScan({ ...ok, roots: [1, 0] }, 2), /bad family roots/);
  assert.throws(() => decodeScopeScan({ ...ok, roots: [0, 5] }, 2), /bad family roots/);
});

test("bundle-index unit: the scope-scan store reports a damaged file as rebuilt", () => {
  const root = tmp();
  try {
    withEnv({ HBC2JS_CACHE_DIR: root, HBC2JS_CACHE_MIN_BYTES: "0" }, () => {
      const bytes = new Uint8Array([8, 8]);
      const notes: string[] = [];
      const fresh = scanStoreFor(bytes, (m) => notes.push(m))!;
      assert.equal(fresh.load(2), undefined);
      fresh.save(tinyScan());
      assert.match(notes[0]!, /built the bundle index cache/);
      assert.equal(scanStoreFor(bytes, () => {})!.load(2)?.kinds.length, 2);
      writeFileSync(sectionPath(bytes, "scope-scan", root), "junk");
      const hurt = scanStoreFor(bytes, (m) => notes.push(m))!;
      assert.equal(hurt.load(2), undefined);
      hurt.save(tinyScan());
      assert.match(notes[1]!, /damaged; rebuilt it/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
