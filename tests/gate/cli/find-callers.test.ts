// tool-ux-r4 F6: `hbc2js find-callers <in.hbc> N` — who creates / binds /
// calls fn N, from a bytecode scan (no init, no decompile). Synthetic source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { repoRoot } from "../../support/paths.ts";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { decodeFunction } from "../../../src/disasm/decode.ts";
import { findCallers } from "../../../src/find-callers.ts";
import type { DecodedFunction } from "../../../src/disasm/decode.ts";
import type { HbcModule } from "../../../src/parse/types.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const SRC = `
function outer(seed) {
  function target(x) { return x * seed + 1; }
  function viaEnv(y) { return target(y) + 2; }
  function notCaller(z) { return z - 3; }
  function byProp(o) { return o.run(5); }
  function passes(cb) { return cb(7); }
  var obj = { k: 1 };
  obj.run = target;
  globalThis.keep = [viaEnv, notCaller, byProp, obj, passes];
  passes(target);
  return target(1);
}
function stranger(o) { return o.run(9); }
globalThis.out = outer(2);
globalThis.st = stranger;
`;

function build(t: TestContext, src = SRC): { path: string; byName: Map<string, number> } | null {
  const h = requireHermesc(t, 96);
  if (h === null) return null;
  const dir = mkdtempSync(join(tmpdir(), "find-callers-"));
  writeFileSync(join(dir, "a.js"), src);
  const r = runHermesc(h, ["-O", "-emit-binary", "-out=a.hbc", "a.js"], dir);
  assert.equal(r.status, 0, r.stderr);
  const path = join(dir, "a.hbc");
  const mod = parseHbc(readFileSync(path));
  const byName = new Map<string, number>();
  for (let i = 0; i < mod.functions.length; i++) byName.set(decodeFunction(mod, i).name, i);
  return { path, byName };
}

test("F6: findCallers reports creator, bindings, direct/env callers, callback passes; not unrelated fns", (t) => {
  const b = build(t);
  if (b === null) return;
  const mod = parseHbc(readFileSync(b.path));
  const target = b.byName.get("target")!;
  const r = findCallers(mod, decodeFunction, target);
  assert.deepEqual(r.creators.map((c) => c.fn), [b.byName.get("outer")]);
  assert.ok(r.bindings.some((x) => x.kind === "property" && x.name === "run"), JSON.stringify(r.bindings));
  const callers = new Set(r.refs.filter((x) => x.kind === "call").map((x) => x.fn));
  assert.ok(callers.has(b.byName.get("viaEnv")!), JSON.stringify(r.refs));
  assert.ok(callers.has(b.byName.get("outer")!), JSON.stringify(r.refs));
  assert.ok(!r.refs.some((x) => x.fn === b.byName.get("notCaller")), "notCaller never touches target");
  assert.ok(r.refs.some((x) => x.kind === "passed" && x.fn === b.byName.get("outer")), "passed as a callback");
  // byProp reads .run inside the family: a by-name reference; stranger is outside the family.
  assert.ok(r.refs.some((x) => x.kind === "by-name" && x.fn === b.byName.get("byProp")), JSON.stringify(r.refs));
  assert.ok(!r.refs.some((x) => x.fn === b.byName.get("stranger")));
  assert.ok(r.elsewhere.some((x) => x.fn === b.byName.get("stranger") && x.name === "run"));
  for (const x of r.refs) assert.ok(x.offset >= 0 && typeof x.via === "string");
});

test("F6: find-callers CLI prints text and --json; bad id is a usage error", (t) => {
  const b = build(t);
  if (b === null) return;
  const target = b.byName.get("target")!;
  const run = (args: readonly string[]) => spawnSync(process.execPath, [CLI, "find-callers", ...args], { encoding: "utf8" });
  const txt = run([b.path, String(target)]);
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, new RegExp(`^fn#${target} "target"`, "m"));
  assert.match(txt.stdout, /created by: fn#\d+ "outer"/);
  assert.match(txt.stdout, new RegExp(`call +fn#${b.byName.get("viaEnv")} "viaEnv"`));
  const js = run([b.path, String(target), "--json"]);
  assert.equal(js.status, 0, js.stderr);
  const o = JSON.parse(js.stdout) as { target: number; refs: unknown[] };
  assert.equal(o.target, target);
  assert.ok(o.refs.length >= 2);
  const bad = run([b.path, "999999"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no function 999999/);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /find-callers <in.hbc> N/);
});

// Register-level cases on a synthetic decoded module (no hermesc): Mov
// aliases, the `this` argument, redefinition, CallDirect, env-slot and
// property-name matching, plain loads, de-duplication.
type Op = [string, number];
function synth(fns: readonly (readonly [string, readonly (readonly [string, ...Op[]])[]])[], strings: readonly string[]) {
  const mod = { functions: fns.map(() => ({})), strings: { get: (i: number) => strings[i] }, header: { globalCodeIndex: 0 } } as unknown as HbcModule;
  const decoded = fns.map(([name, insns], index) => ({
    index,
    name,
    instructions: insns.map(([op, ...ops], k) => ({ offset: k, name: op, operands: ops.map(([role, value]) => ({ role, value, type: "Reg8" })) })),
  })) as unknown as DecodedFunction[];
  return { mod, decode: (_m: HbcModule, i: number) => decoded[i]! };
}

test("F6: register tracking — alias, this-arg, redefinition, CallDirect, slot/name match, ref, dedupe", () => {
  const R = (v: number): Op => ["reg", v];
  const { mod, decode } = synth([
    ["global", [["CreateClosure", R(0), R(0), ["function", 1]]]],
    ["creator", [
      ["CreateClosure", R(1), R(0), ["function", 2]],
      ["Mov", R(3), R(1)],
      ["Call1", R(4), R(9), R(1)],
      ["Call2", R(5), R(3), R(6), R(7)],
      ["StoreToEnvironment", R(0), ["imm", 4], R(1)],
      ["PutById", R(8), R(1), ["imm", 0], ["string", 0]],
      ["LoadConstZero", R(1)],
      ["Call1", R(4), R(1), R(2)],
      ["CreateClosure", R(2), R(0), ["function", 3]],
      ["CreateClosure", R(2), R(0), ["function", 4]],
      ["CallDirect", R(4), ["imm", 1], ["function", 2]],
      ["PutById", R(3), R(5), ["imm", 0], ["string", 2]],
      ["Call1", R(4), R(3), R(0)],
    ]],
    ["target", []],
    ["user", [
      ["LoadFromEnvironment", R(0), R(1), ["imm", 4]],
      ["LoadFromEnvironment", R(2), R(1), ["imm", 5]],
      ["Call", R(3), R(2), ["imm", 1]],
      ["GetById", R(4), R(5), ["imm", 0], ["string", 1]],
      ["Call1", R(6), R(4), R(5)],
      ["GetById", R(4), R(5), ["imm", 0], ["string", 0]],
    ]],
    ["dup", [
      ["LoadFromEnvironment", R(0), R(1), ["imm", 4]],
      ["LoadFromEnvironment", R(1), R(1), ["imm", 4]],
      ["Call3", R(2), R(0), R(1), R(1)],
    ]],
  ], ["go", "other", "tag"]);
  const r = findCallers(mod, decode, 2);
  const at = (fn: number, off: number) => r.refs.filter((x) => x.fn === fn && x.offset === off).map((x) => x.kind);
  assert.deepEqual(at(1, 2), ["passed"], "the this-argument of Call1 is a pass");
  assert.deepEqual(at(1, 3), ["call"], "call through a Mov alias");
  assert.deepEqual(at(1, 7), [], "r1 was redefined at @6");
  assert.deepEqual(at(1, 10), ["call"], "CallDirect");
  assert.deepEqual(at(3, 0), ["ref"], "loaded, never used");
  assert.deepEqual(at(3, 2), [], "slot 5 is not the target's slot");
  assert.deepEqual(at(3, 3), [], ".other is not a bound name");
  assert.deepEqual(at(1, 12), ["call"], "a Put with the alias as its object does not redefine it");
  assert.deepEqual(at(3, 5), ["by-name"]);
  assert.deepEqual(at(4, 2).sort(), ["call", "passed"], "one entry per kind per site");
  assert.deepEqual(r.bindings, [{ kind: "env", fn: 1, slot: 4 }, { kind: "property", fn: 1, name: "go" }]);
});

const METRO = `
var __mods = {};
function __d(factory, id, deps) { __mods[id] = factory; }
__d(function (g, r, i, a, m, e, d) {
  var holder = {};
  function make(k) {
    function target(x) { return x + k; }
    holder.go = target;
    return 0;
  }
  function sibling() { return holder.go(3); }
  e.make = make;
  e.sibling = sibling;
}, 7, []);
__d(function (g, r, i, a, m, e, d) {
  e.other = function (o) { return o.go(1); };
}, 8, []);
`;

test("F6: a target inside a Metro module: module id, and module siblings are in scope", (t) => {
  const b = build(t, METRO);
  if (b === null) return;
  const mod = parseHbc(readFileSync(b.path));
  const r = findCallers(mod, decodeFunction, b.byName.get("target")!);
  assert.equal(r.module, 7);
  assert.ok(r.refs.some((x) => x.kind === "by-name" && x.fn === b.byName.get("sibling")), JSON.stringify(r));
  assert.ok(r.elsewhere.some((x) => x.module === 8 && x.name === "go"), JSON.stringify(r.elsewhere));
});
