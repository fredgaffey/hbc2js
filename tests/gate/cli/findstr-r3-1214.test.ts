// haiku-exp round 2 fix list (findstr-r3-1214): find-string preview, literal-buffer
// uses, triage, regex dialect, cache; bin/hbc2js; -o on the error path; scoped heap re-exec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { repoRoot } from "../../support/paths.ts";
import { HELD_ENV } from "../../../src/util/heavy-lock.ts";
import { heapLimitFor, SCOPED_HEAP_BASE_BYTES, SCOPED_HEAP_BYTES_PER_BUNDLE_BYTE } from "../../../src/util/heap-reexec.ts";
import { cacheRoot, findRows, fnsOf, literalUses, formatRow, HUGE_CHARS, indexCachePath, loadOrBuildIndex, parseIndex, previewOf, serialiseIndex, triageTag } from "../../../src/find-string.ts";
import type { StringUseIndex } from "../../../src/find-string.ts";
import type { HbcModule } from "../../../src/parse/types.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const C = join(repoRoot(), "tests", "fixtures", "constructs");
const FIX = join(C, "01-if-else-chain", "v96.hbc");

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete e[HELD_ENV];
  delete e.HBC2JS_HEAP_REEXEC;
  return e;
}
function run(args: readonly string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: env({ HBC2JS_CACHE_DIR: join(tmpdir(), "hbc2js-fsr3-shared-cache"), ...extra }) });
}
function tmp(): string {
  return mkdtempSync(join(tmpdir(), "hbc2js-fsr3-"));
}
type Row = { sid: number; string: string; fns: number[]; use: string[]; uses: Record<string, number[]>; tag: string; offset: number; preview: string; next?: string };

const IX = (uses: [number, Record<string, number[]>][], mods: [number, number][] = []): StringUseIndex => ({ uses: new Map(uses), moduleOfFn: new Map(mods), undecodable: 0 });

test("R3: strings used only in object/array literal buffers resolve to the function that builds the literal (v96 and v99)", () => {
  // --no-cache: these assert the resolution itself, never a cached index.
  for (const v of ["v96", "v98", "v99"]) {
    const j = JSON.parse(run(["find-string", join(C, "05-for-in-object", `${v}.hbc`), "^(nope|enumerable)$", "--json", "--no-cache"]).stdout) as { rows: Row[] };
    const nope = j.rows.find((r) => r.string === "nope")!;
    const en = j.rows.find((r) => r.string === "enumerable")!;
    assert.ok(nope.fns.length > 0 && nope.use.includes("value"), `${v}: "nope" is an object-literal value: ${JSON.stringify(nope)}`);
    assert.deepEqual(nope.uses.value, nope.fns);
    assert.ok(en.fns.length > 0 && en.use.includes("key"), `${v}: "enumerable" is an object-literal key`);
    assert.ok(!nope.use.includes("code") && !en.use.includes("code"), `${v}: no instruction operand names them`);
  }
  // v98 NewObjectWithBufferAndParent: (dest, parent, shape, values).
  const parent = JSON.parse(run(["find-string", join(C, "1040-literal-parent-define", "v98.hbc"), "^d$", "--json", "--no-cache"]).stdout) as { rows: Row[] };
  assert.deepEqual(parent.rows[0]!.uses.key, [2], JSON.stringify(parent.rows));
  assert.match(run(["find-string", FIX, "side EFFECTS", "-i", "--no-cache"]).stdout, /\tfns=0\tmodules=-\tuse=code\tcode-used$/m, "an operand load is use=code");
  const arr = run(["find-string", join(C, "07-for-of-iterable", "v99.hbc"), "^b$", "--no-cache"]);
  assert.equal(arr.status, 0, arr.stderr);
  assert.match(arr.stdout, /^s\d+\t"b"\tfns=\d+\tmodules=-\tuse=array\tcode-used$/m);
});

test("R3 unit: literal-buffer operands by era -- count, key/value offsets and shape index are read from the right operand", () => {
  // Three shortString runs of two ids each: @0 [100,101], @5 [1,2], @10 [3,4].
  const run2 = (a: number, b: number): number[] => [0x52, a & 0xff, a >> 8, b & 0xff, b >> 8];
  const buf = Uint8Array.from([...run2(100, 101), ...run2(1, 2), ...run2(3, 4)]);
  const mk = (version: number): HbcModule => ({ header: { version }, literalValueBuffer: buf, objKeyBuffer: buf, objValueBuffer: buf, shapes: [{ index: 0, keyBufferOffset: 0, numProps: 1 }, { index: 1, keyBufferOffset: 5, numProps: 2 }] }) as unknown as HbcModule;
  const fmt = (u: { kind: string; sid: number }[]): string => u.map((x) => `${x.kind}:${x.sid}`).join(" ");
  // (dest, sizeHint, numElements, offset)
  assert.equal(fmt(literalUses(mk(96), "NewArrayWithBuffer", [0, 9, 2, 5])), "array:1 array:2");
  // v<=96 (dest, sizeHint, numProps, keyOffset, valueOffset)
  assert.equal(fmt(literalUses(mk(96), "NewObjectWithBuffer", [0, 9, 2, 5, 10])), "key:1 key:2 value:3 value:4");
  // v>=97 (dest, shape, valueOffset) and v98 AndParent (dest, parent, shape, valueOffset)
  assert.equal(fmt(literalUses(mk(99), "NewObjectWithBufferLong", [0, 1, 10])), "key:1 key:2 value:3 value:4");
  assert.equal(fmt(literalUses(mk(98), "NewObjectWithBufferAndParent", [0, 0, 1, 10])), "key:1 key:2 value:3 value:4");
  assert.equal(fmt(literalUses(mk(99), "NewObjectWithBuffer", [0, 7, 10])), "", "a missing shape names nothing");
  assert.equal(fmt(literalUses(mk(96), "NewArrayWithBuffer", [0, 9, 2, 999])), "", "an unreadable buffer names nothing, never throws");
  assert.equal(fmt(literalUses(mk(96), "LoadConstString", [0, 1])), "");
});

test("R2: preview is a ~120-char window around the match with its offset; short strings print whole", () => {
  const s = `${"x".repeat(500)}https://api.example.test/v1${"y".repeat(500)}`;
  const p = previewOf(s, /https?:\/\//);
  assert.equal(p.offset, 500);
  assert.equal(p.text.length, 120);
  assert.ok(p.truncated);
  assert.ok(p.text.includes("https://api.example.test/v1"), p.text);
  assert.equal(s.indexOf(p.text), 500 - Math.floor((120 - "https://".length) / 2), "the window is centred on the match");
  const head = previewOf(`https://a.test/${"z".repeat(300)}`, /https/);
  assert.equal(head.text.slice(0, 5), "https", "a match at 0 starts the window");
  const tail = previewOf(`${"z".repeat(300)}https://a.test`, /a\.test/);
  assert.ok(tail.text.endsWith("a.test"), "a match at the end ends the window");
  assert.equal(tail.text.length, 120, "a window near the end is still full width");
  assert.deepEqual(fnsOf({ code: [5, 9], key: [2, 5] }), [2, 5, 9], "fns: every use kind, deduplicated, ascending");
  assert.deepEqual(fnsOf(undefined), []);
  assert.deepEqual(previewOf("short https://a.test", /a\.test/), { text: "short https://a.test", offset: 14, truncated: false });
  assert.equal(previewOf("x".repeat(121), /x/).truncated, true);
  assert.equal(previewOf("x".repeat(120), /x/).truncated, false);
  const { rows } = findRows(1, () => s, /https?:\/\//, IX([]), { all: false });
  assert.equal(formatRow(rows[0]!, false), `s0\t@500/${s.length} …${JSON.stringify(p.text)}…\tfns=-\tmodules=-\tuse=none\tstring-only`);
  assert.equal(formatRow(rows[0]!, true), `s0\t${JSON.stringify(s)}\tfns=-\tmodules=-\tuse=none\tstring-only`);
});

test("R2/R4: find-string --full prints whole strings; the default text view never prints a line longer than the preview allows", () => {
  const RN = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");
  const short = run(["find-string", RN, ".{200}"]);
  assert.equal(short.status, 0, short.stderr);
  const lines = short.stdout.trim().split("\n");
  assert.ok(lines.length > 0);
  for (const l of lines) assert.ok(l.split("\t")[1]!.length < 160, l.slice(0, 200));
  const full = run(["find-string", RN, ".{200}", "--full"]);
  assert.ok(full.stdout.split("\n").some((l) => (l.split("\t")[1]?.length ?? 0) > 200));
});

test("R4: triage tag per hit: code-used / string-only / link-or-doc; huge literals are collapsed unless --all", () => {
  assert.equal(triageTag("https://api.example.test/v1", 0, true), "code-used");
  assert.equal(triageTag("https://api.example.test/v1", 0, false), "string-only");
  assert.equal(triageTag("See https://docs.example.test/errors for details", 4, true), "link-or-doc");
  assert.equal(triageTag("Minified error; visit https://e.test/x?a=1", 22, false), "link-or-doc");
  assert.equal(triageTag("network request failed", 8, true), "code-used", "non-URL prose that a function uses stays code-used");
  assert.equal(triageTag("  https://api.example.test  ", 2, true), "code-used", "surrounding whitespace alone is not prose");
  const huge = `/* lib */ ${"a".repeat(HUGE_CHARS)} https://cdn.example.test/x`;
  const strs = ["https://api.example.test/v1", huge, "see https://docs.example.test now"];
  const ix = IX([[0, { code: [7] }], [1, { code: [9] }]], [[7, 42]]);
  const def = findRows(strs.length, (i) => strs[i]!, /https:/, ix, { all: false });
  assert.deepEqual(def.rows.map((r) => [r.sid, r.tag, r.modules]), [[0, "code-used", [42]], [2, "link-or-doc", []]]);
  assert.deepEqual(def.hidden, [{ sid: 1, length: huge.length, fns: [9] }]);
  const all = findRows(strs.length, (i) => strs[i]!, /https:/, ix, { all: true });
  assert.deepEqual(all.rows.map((r) => r.sid), [0, 1, 2]);
  assert.equal(all.hidden.length, 0);
  assert.equal(findRows(1, () => "x".repeat(HUGE_CHARS), /x/, ix, { all: false }).hidden.length, 0, "exactly HUGE_CHARS is not huge");
});

test("R5/R11: find-string --help states the regex dialect with an example; hits are labelled and get a next step", () => {
  const h = run(["find-string", "--help"]).stdout;
  assert.match(h, /JavaScript RegExp/);
  assert.match(h, /Example: .*find-string \S+ '[^']*\\\.[^']*'/, "an example with an escaped dot");
  assert.match(h, /use=none/);
  assert.match(h, /link-or-doc/);
  const r = run(["find-string", FIX, "side EFFECTS", "-i"]);
  assert.match(r.stderr, /string-table hits, not proof of a call/);
  assert.match(r.stderr, new RegExp(`next: hbc2js decompile \\S*v96\\.hbc --fn 0`));
  const j = JSON.parse(run(["find-string", FIX, "side EFFECTS", "-i", "--json"]).stdout) as { note: string; rows: Row[] };
  assert.match(j.note, /not proof of a call/);
  assert.match(j.rows[0]!.next!, /decompile \S+ --fn 0$/);
});

test("R8: the string-use index is cached per bundle hash; a corrupt cache is rebuilt; --no-cache bypasses it", () => {
  const dir = tmp();
  try {
    // The fixture is tiny: lower the size floor so it is cached (spec 38).
    const e = { HBC2JS_CACHE_DIR: dir, HBC2JS_CACHE_MIN_BYTES: "0" };
    const first = JSON.parse(run(["find-string", FIX, "side", "--json"], e).stdout) as { cache: string; rows: Row[] };
    assert.equal(first.cache, "miss");
    // One per-bundle index cache (docs/specs/38-bundle-index-cache.md): <root>/<sha256>/find-string-<version>-f<N>.json
    const keys = readdirSync(dir);
    assert.equal(keys.length, 1);
    assert.match(keys[0]!, /^[0-9a-f]{64}$/);
    const files = readdirSync(join(dir, keys[0]!)).map((f) => join(keys[0]!, f));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /find-string-[^/]+-f\d+\.json$/);
    const second = JSON.parse(run(["find-string", FIX, "side", "--json"], e).stdout) as { cache: string; rows: Row[] };
    assert.equal(second.cache, "hit");
    assert.deepEqual(second.rows, first.rows);
    writeFileSync(join(dir, files[0]!), "{not json");
    const third = JSON.parse(run(["find-string", FIX, "side", "--json"], e).stdout) as { cache: string; rows: Row[] };
    assert.equal(third.cache, "miss");
    assert.deepEqual(third.rows, first.rows);
    const off = JSON.parse(run(["find-string", FIX, "side", "--json", "--no-cache"], { HBC2JS_CACHE_DIR: join(dir, "none") }).stdout) as { cache: string };
    assert.equal(off.cache, "off");
    assert.equal(existsSync(join(dir, "none")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R8: cache unit: root precedence, key by content, round trip, format mismatch, unwritable root", () => {
  assert.equal(cacheRoot({ HBC2JS_CACHE_DIR: "/c", XDG_CACHE_HOME: "/x" }), "/c");
  assert.equal(cacheRoot({ XDG_CACHE_HOME: "/x" }), join("/x", "hbc2js", "index"));
  assert.equal(cacheRoot({ HBC2JS_CACHE_DIR: "", XDG_CACHE_HOME: "" }).endsWith(join(".cache", "hbc2js", "index")), true);
  assert.notEqual(indexCachePath(new Uint8Array([1]), "/r"), indexCachePath(new Uint8Array([2]), "/r"));
  const ix = IX([[3, { code: [1, 2], key: [5] }]], [[1, 10]]);
  const back = parseIndex(serialiseIndex(ix))!;
  assert.deepEqual([...back.uses], [...ix.uses]);
  assert.deepEqual([...back.moduleOfFn], [...ix.moduleOfFn]);
  assert.equal(parseIndex(serialiseIndex(ix).replace(/"format":\d+/, '"format":0')), null);
  const dir = tmp();
  try {
    let builds = 0;
    const build = (): StringUseIndex => (builds++, ix);
    const a = loadOrBuildIndex(new Uint8Array([9]), build, { useCache: true, root: dir });
    const b = loadOrBuildIndex(new Uint8Array([9]), build, { useCache: true, root: dir });
    assert.deepEqual([a.cached, b.cached, builds], [false, true, 1]);
    assert.ok(b.path !== null && statSync(b.path).isFile());
    assert.equal(readdirSync(dirname(b.path)).filter((f) => f.includes(".tmp")).length, 0, "no temp file left behind");
    const blocked = join(dir, "file");
    writeFileSync(blocked, "");
    const c = loadOrBuildIndex(new Uint8Array([9]), build, { useCache: true, root: blocked });
    assert.deepEqual([c.cached, c.path], [false, null], "an unwritable cache never fails the command");
    assert.equal(loadOrBuildIndex(new Uint8Array([9]), build, { useCache: false, root: dir }).cached, false);
    assert.equal(builds, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R6: bin/hbc2js is an executable launcher that works from PATH in a checkout", () => {
  const bin = join(repoRoot(), "bin", "hbc2js");
  assert.ok(existsSync(bin), "bin/hbc2js exists");
  assert.ok((statSync(bin).mode & 0o111) !== 0, "bin/hbc2js is executable");
  const pkgVersion = (JSON.parse(readFileSync(join(repoRoot(), "package.json"), "utf8")) as { version: string }).version;
  const r = spawnSync("sh", ["-c", "hbc2js info \"$0\"", FIX], { encoding: "utf8", env: env({ PATH: `${join(repoRoot(), "bin")}${delimiter}${process.env.PATH ?? ""}` }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /96/);
  assert.ok(pkgVersion.length > 0);
});

test("R7: decompile --json -o writes the reply, error replies included, and says where", () => {
  const dir = tmp();
  try {
    const ok = join(dir, "ok.json");
    const r = run(["decompile", FIX, "--json", "--fn", "0", "-o", ok]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal((JSON.parse(readFileSync(ok, "utf8")) as { ok: boolean }).ok, true);
    assert.match(r.stderr, new RegExp(`wrote the reply to ${ok.replace(/[.\\]/g, "\\$&")}`));
    const bad = join(dir, "bad.json");
    const e = run(["decompile", FIX, "--json", "--fn", "99999", "-o", bad]);
    assert.notEqual(e.status, 0);
    assert.equal((JSON.parse(readFileSync(bad, "utf8")) as { ok: boolean; error: { code: string } }).ok, false);
    assert.match(e.stderr, /wrote the error reply \(exit \d+\) to /);
    const missing = run(["decompile", join(dir, "nope.hbc"), "--fn", "0", "-o", join(dir, "t.js")]);
    assert.match(missing.stderr, /no output was written to \S*t\.js/);
    assert.equal(existsSync(join(dir, "t.js")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R9: decompile --fn on a bundle too big for the default heap re-runs itself with the scoped heap size", (t) => {
  const size = 320 * 2 ** 20;
  const need = SCOPED_HEAP_BASE_BYTES + size * SCOPED_HEAP_BYTES_PER_BUNDLE_BYTE;
  if (heapLimitFor(need, getHeapStatistics().heap_size_limit / 2 ** 20, totalmem(), 1) === null) {
    t.skip("this machine's default heap already covers the scoped run");
    return;
  }
  const dir = tmp();
  try {
    const big = join(dir, "big.hbc");
    closeSync(openSync(big, "w"));
    truncateSync(big, size); // sparse; the child fails fast on the magic
    const r = run(["decompile", big, "--fn", "0"], { HBC2JS_LOCK_DIR: join(dir, "locks") });
    assert.match(r.stderr, new RegExp(`needs about ${Math.ceil(need / 2 ** 20)} MB of heap; re-running with --max-old-space-size=\\d+`));
    assert.match(r.stderr, /E_BAD_MAGIC/, "the child ran and reported");
    assert.doesNotMatch(r.stderr, /waiting for heavy slot/, "scoped runs never queue on the heavy slot");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
