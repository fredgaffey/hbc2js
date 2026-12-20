// tool-ux-r4 F7: a scoped `decompile --fn` names what each captured `_eN_M`
// holds when its single store says so: a Metro import (module id + the
// property read off it) or a closure (fn id + name). Synthetic Metro source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { decodeFunction } from "../../../src/disasm/decode.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const SRC = `
var __mods = {};
function __d(factory, id, deps) { __mods[id] = factory; }
__d(function (g, r, i, a, m, e, d) {
  var helper = r(d[0]);
  var dflt = r(d[1]).default;
  var label = "tag-value";
  var other = Math.random();
  var def = i(d[2]);
  var ns = a(d[1]);
  var mode = "first-mode";
  function setMode() { mode = "second-mode"; }
  function local(x) { return x + 1; }
  function inner(y) { return helper.go(y) + dflt(y) + local(y) + label + other + def + ns.k + mode; }
  e.inner = inner;
  e.setMode = setMode;
}, 7, [3, 4, 5]);
`;

test("F7: decompile --fn names captured imports and closures (module + export name, fn id)", (t) => {
  const h = requireHermesc(t, 96);
  if (h === null) return;
  const dir = mkdtempSync(join(tmpdir(), "captured-origin-"));
  writeFileSync(join(dir, "a.js"), SRC);
  const c = runHermesc(h, ["-O", "-emit-binary", "-out=a.hbc", "a.js"], dir);
  assert.equal(c.status, 0, c.stderr);
  const path = join(dir, "a.hbc");
  const mod = parseHbc(readFileSync(path));
  const byName = new Map<string, number>();
  for (let i = 0; i < mod.functions.length; i++) byName.set(decodeFunction(mod, i).name, i);
  const inner = byName.get("inner")!;
  const r = spawnSync(process.execPath, [CLI, "decompile", path, "--fn", String(inner)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.includes("captured values")) ?? "";
  assert.match(line, /_e\d+_\d+ = module 3\b/, r.stdout);
  assert.match(line, /_e\d+_\d+ = module 4 \.default/);
  assert.match(line, new RegExp(`_e\\d+_\\d+ = fn#${byName.get("local")} "local"`));
  assert.match(line, /_e\d+_\d+ = "tag-value"/);
  assert.match(line, /_e\d+_\d+ = module 5 \(default import\)/);
  assert.match(line, /_e\d+_\d+ = module 4 \(namespace import\)/);
  assert.doesNotMatch(line, /random/, "an unresolvable value is left out, not guessed");
  assert.doesNotMatch(line, /-mode/, "a slot stored twice is left out");
  // The library/export render keeps the old text (option off by default).
  const plain = spawnSync(process.execPath, [CLI, "decompile", path, "--fn", String(inner), "--json"], { encoding: "utf8" });
  assert.doesNotMatch(plain.stdout, /captured values/);
});

// Decode-level cases on a synthetic analysis (no hermesc): GetByIndex keys,
// Mov chains (and their depth cap), and the shapes that must stay unresolved.
import { capturedOrigins } from "../../../src/emit/captured-origin.ts";
import type { ModuleAnalysis } from "../../../src/cfg/types.ts";

test("F7: capturedOrigins — GetByIndex, Mov chain, depth cap, non-require shapes left out", () => {
  type Op = [string, number];
  const R = (v: number): Op => ["reg", v];
  const I = (v: number): Op => ["imm", v];
  const factory: [string, ...Op[]][] = [
    ["LoadParam", R(2), I(2)],
    ["LoadParam", R(3), I(7)],
    ["LoadParam", R(9), I(5)],
    ["GetByIndex", R(4), R(3), I(1)],
    ["Call2", R(5), R(2), R(0), R(4)],
    ["StoreToEnvironment", R(1), I(0), R(5)], // 5: slot 0 = require(d[1])
    ["Mov", R(6), R(5)],
    ["Mov", R(7), R(6)],
    ["StoreToEnvironment", R(1), I(1), R(7)], // 8: slot 1 = the same, via two Movs
    ["Mov", R(10), R(5)],
    ["Mov", R(11), R(10)],
    ["Mov", R(12), R(11)],
    ["Mov", R(13), R(12)],
    ["Mov", R(14), R(13)],
    ["Mov", R(15), R(14)],
    ["StoreToEnvironment", R(1), I(2), R(15)], // 15: six Movs deep: past the cap
    ["CreateClosure", R(16), R(1), ["function", 2]],
    ["GetById", R(17), R(16), I(0), ["string", 0]],
    ["StoreToEnvironment", R(1), I(3), R(17)], // 18: a property of a closure, not of a module
    ["LoadConstUndefined", R(18)],
    ["Call2", R(19), R(18), R(0), R(4)],
    ["StoreToEnvironment", R(1), I(4), R(19)], // 21: callee is not a factory param
    ["GetByIndex", R(20), R(9), I(0)],
    ["Call2", R(21), R(2), R(0), R(20)],
    ["StoreToEnvironment", R(1), I(5), R(21)], // 24: map is param 5, not the dependency map
    ["GetByVal", R(22), R(3), R(9)],
    ["Call2", R(23), R(2), R(0), R(22)],
    ["StoreToEnvironment", R(1), I(6), R(23)], // 27: d[<non-constant>]
  ];
  const fns = [[], factory, []].map((insns, index) => ({
    index,
    name: ["global", "factory", "inner"][index],
    instructions: insns.map(([op, ...ops], k) => ({ offset: k, name: op, operands: ops.map(([role, value]) => ({ role, value, type: "Reg8" })) })),
  }));
  const storeAt = [5, 8, 15, 18, 21, 24, 27, 0];
  const analysis = {
    module: { functions: fns, strings: { get: () => "x" }, header: { globalCodeIndex: 0 } },
    envGraph: { slots: storeAt.map((offset, slot) => ({ env: 0, slot, accesses: [{ kind: "store", functionIndex: 1, offset, slot, env: 0 }] })) },
    decoded: (i: number) => fns[i]!,
  } as unknown as ModuleAnalysis;
  const r = capturedOrigins(analysis, storeAt.map((_, s) => `_e0_${s}`));
  assert.deepEqual(Object.fromEntries(r), { _e0_0: "module dependency #1", _e0_1: "module dependency #1" });
});
