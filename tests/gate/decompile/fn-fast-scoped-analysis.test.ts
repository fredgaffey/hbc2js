// fn-fast-1214 (round-2 findings R8/R9): `decompile --fn N` paid the whole
// bundle — every function decoded and kept, every CFG built for the env-graph
// fixed point (and again for return-annotation call sites) — so a 30 MB bundle
// took minutes and > 4 GB of heap for one function.
//
// `analyseModule(mod, { scopeTo: N })` analyses only N's FAMILY: the connected
// component of the "creates / references function" relation (minus the global
// function's own edges) that holds N, plus the global function. These tests pin
//   (a) IDENTITY: decompileFunction (scoped analysis) == the same scoped render
//       over the whole-bundle analysis, code string for code string, whenever
//       the global function owns no environment. When it does, closures the
//       global function creates OUTSIDE the family can share its environment
//       slots (and be global-property call sites), which the scoped analysis
//       does not see: there the scoped text may differ (7 of ~4200 construct
//       functions, all more conservative, e.g. `Reflect.apply` kept) and is
//       only required to parse;
//   (b) COST: the number of CFGs a scoped run builds does not grow with the
//       number of unrelated modules in the bundle (deterministic count, not
//       wall time).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { decompileFunction, parseForDecompile } from "../../../src/decompile.ts";
import { syntaxCheckInProcess } from "../../../src/machine.ts";
import { analyseModule } from "../../../src/cfg/index.ts";
import { emitModule } from "../../../src/emit/index.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");

test("fn-fast (a): scoped-analysis decompileFunction equals the whole-analysis scoped render", (t) => {
  const names = readdirSync(CONSTRUCTS).sort();
  let compared = 0;
  // Every 5th fixture, two versions: a spread across the corpus at gate cost.
  for (let k = 0; k < names.length; k += 5) {
    for (const v of ["v96", "v99"]) {
      const p = join(CONSTRUCTS, names[k]!, `${v}.hbc`);
      if (!existsSync(p)) continue;
      const bytes = new Uint8Array(readFileSync(p));
      let n: number;
      let globalEnv: boolean;
      try {
        const m = parseForDecompile(bytes).module;
        n = m.functions.length;
        const a = analyseModule(m, { strictEnv: false });
        globalEnv = a.envGraph.nodes.some((x) => x.ownerFunction === m.header.globalCodeIndex);
      } catch {
        continue;
      }
      for (let fn = 0; fn < n; fn++) {
        let whole: string;
        try {
          whole = decompileFunction(bytes, fn, { strictEnv: false, wholeAnalysis: true }).code;
        } catch {
          continue; // the whole path refuses it too; not this test's concern
        }
        const scoped = decompileFunction(bytes, fn, { strictEnv: false }).code;
        if (globalEnv) {
          const c = syntaxCheckInProcess(scoped);
          assert.ok(c.ok, `${names[k]}/${v} fn#${fn}: scoped output does not parse`);
          continue;
        }
        assert.equal(scoped, whole, `${names[k]}/${v} fn#${fn}: scoped-analysis output differs from the whole-analysis slice`);
        compared++;
      }
    }
  }
  assert.ok(compared >= 100, `compared only ${compared} functions`);
  t.diagnostic(`compared ${compared} functions`);
});

/** A Metro-shaped program: `modules` independent factories registered through
 *  a global `__d`, each with nested closures and captured state. */
function metroSource(modules: number): string {
  const out = ["var __m = [];", "function __d(f, id) { __m[id] = f; }"];
  for (let i = 0; i < modules; i++) {
    out.push(`__d(function (exports) {
  var count${i} = ${i};
  function inc${i}(by) { count${i} += by; return function () { return count${i} * by; }; }
  exports.run${i} = function (x) { var r = inc${i}(x); return r() + (x > 1 ? inc${i}(1)() : 0); };
}, ${i});`);
  }
  out.push("__m[0]({});");
  return out.join("\n");
}

test("fn-fast (b): scoped --fn builds a constant number of CFGs as unrelated modules are added", (t) => {
  const h = requireHermesc(t, 96);
  if (h === null) return;
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-fnfast-"));
  try {
    const built = (modules: number): { cfgs: number; total: number; code: string } => {
      const js = join(dir, `m${modules}.js`);
      const hbc = join(dir, `m${modules}.hbc`);
      writeFileSync(js, metroSource(modules));
      const r = runHermesc(h, ["-emit-binary", "-O", "-out", hbc, js], dir);
      assert.equal(r.status, 0, r.stderr);
      const { module } = parseForDecompile(new Uint8Array(readFileSync(hbc)));
      // The first factory created by the global function: module 0's factory.
      const target = firstFactory(module);
      const analysis = analyseModule(module, { strictEnv: false, scopeTo: target });
      const res = emitModule(analysis, { onlyFunction: target, strictEnv: false, provenanceComments: false });
      return { cfgs: analysis.builtCfgCount!(), total: module.functions.length, code: res.code };
    };
    const small = built(4);
    const big = built(200);
    t.diagnostic(`cfgs built: ${small.cfgs}/${small.total} vs ${big.cfgs}/${big.total}`);
    assert.ok(big.total > small.total * 20, "the big bundle should really be bigger");
    // Only the global function's CFG may grow (it registers every module).
    assert.equal(big.cfgs, small.cfgs, "scoped analysis cost grew with unrelated modules");
    assert.ok(big.cfgs < 10, `scoped run built ${big.cfgs} CFGs`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function firstFactory(module: ReturnType<typeof parseForDecompile>["module"]): number {
  const a = analyseModule(module, { strictEnv: false });
  const g = a.decoded(module.header.globalCodeIndex);
  for (const insn of g.instructions) {
    const f = insn.operands.find((o) => o.role === "function");
    if (f !== undefined && insn.name.startsWith("CreateClosure") && a.decoded(f.value).name === "") return f.value;
  }
  throw new Error("no anonymous factory in the global function");
}
