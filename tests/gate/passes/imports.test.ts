// D12a: "a pass may import only src/passes/framework and src/structure's
// public IR/verifier types — never src/emit, src/cfg, or another pass."
// Enforced here, because the whole point of D12a is that a pass can be written
// and reviewed by someone who has read `src/passes/README.md` and one spec, and
// that stops being true the moment a pass reaches into the emitter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { REGISTRY } from "../../../src/passes/registry.ts";
// Passes intentionally unregistered (code kept) — see docs/BUGS.md.
// string-array-decode: decoder core + matcher only (spec 36 §4); registered
// with rewrite/check once catalogue row R20 is confirmed (spec 36 §8, PL-06).
// `gen-lowered` (spec 37): only the pure analysis (analyse.ts, steps 1-2) and rebuild.ts (step 4, straight-line)
// exists; it becomes a registered stage-B rung with index/match/rewrite/check
// in the landing commit, which removes it from this set.
const DISABLED_PASSES = new Set<string>(["string-array-decode", "gen-lowered"]);

const passesDir = join(repoRoot(), "src", "passes");

/** The framework surface a pass module is allowed to reach for. F8 adds
 *  `../ast.ts` (the stage-B counterpart to `../tree.ts`). */
const ALLOWED = new Set(["../types.ts", "../tree.ts", "../ast.ts", "../driver.ts", "../../structure/ir.ts", "../../structure/verify.ts"]);

function importsOf(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?:^|\n)\s*(?:import|export)[^;\n"']*from\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  return out;
}

/**
 * A relative specifier is a genuine sibling only if it *resolves* inside
 * `dirAbs` — review M5-pass-1 F1: the original check was
 * `spec.startsWith("./")`, which treats any `./`-prefixed specifier as a
 * sibling, so one extra `./` (`"./../../emit/conds.ts"`) walked straight out
 * of the pass directory undetected.
 */
function isSibling(dirAbs: string, spec: string): boolean {
  if (!spec.startsWith(".")) return false;
  const abs = resolve(dirAbs, spec);
  return abs === dirAbs || abs.startsWith(dirAbs + sep);
}

/** The boundary violations in `source`, a file that would live at `dirAbs`. */
function violationsIn(dirAbs: string, source: string): string[] {
  const out: string[] = [];
  for (const spec of importsOf(source)) {
    if (spec.startsWith("node:")) continue;
    if (isSibling(dirAbs, spec)) continue;
    if (ALLOWED.has(spec)) continue;
    out.push(spec);
  }
  return out;
}

function passDirs(): string[] {
  return readdirSync(passesDir)
    .filter((e) => statSync(join(passesDir, e)).isDirectory())
    .sort();
}

test("D12a: every registered pass is a directory under src/passes, and vice versa", () => {
  // A late rerun (`rerunOf: X`, DECISIONS D12a note 2026-11-30) has no
  // directory: X's directory is its code. The rerun test below pins that it
  // really is X's code.
  assert.deepEqual(passDirs().filter((d) => !DISABLED_PASSES.has(d)), [...REGISTRY.filter((p) => p.rerunOf === undefined).map((p) => p.name)].sort());
  for (const p of REGISTRY.filter((q) => q.rerunOf === undefined)) {
    for (const f of ["index.ts", "match.ts", "rewrite.ts", "check.ts"]) {
      assert.ok(statSync(join(passesDir, p.name, f)).isFile(), `${p.name}/${f} is missing`);
    }
    // review M5-pass-1 F8 / D12a (docs/DECISIONS.md): every pass has its own
    // tests/gate/passes/<name>.test.ts — neither shipped pass had one before
    // for-header's landed alongside this fix.
    assert.ok(statSync(join(repoRoot(), "tests", "gate", "passes", `${p.name}.test.ts`)).isFile(), `tests/gate/passes/${p.name}.test.ts is missing`);
  }
});

test("D12a rerun: a `rerunOf` entry is a registered self-contained pass's own match/rewrite/check, nothing else", () => {
  const reruns = REGISTRY.filter((p) => p.rerunOf !== undefined);
  for (const p of reruns) {
    const base = REGISTRY.find((q) => q.name === p.rerunOf);
    assert.ok(base, `${p.name}: rerunOf ${String(p.rerunOf)} is not a registered pass`);
    assert.equal(base.rerunOf, undefined, `${p.name}: rerunOf must name a pass with its own directory, not another rerun`);
    for (const f of ["index.ts", "match.ts", "rewrite.ts", "check.ts"]) assert.ok(statSync(join(passesDir, base.name, f)).isFile(), `${base.name}/${f} is missing`);
    assert.equal(p.match, base.match, `${p.name}.match is not ${base.name}'s`);
    assert.equal(p.rewrite, base.rewrite, `${p.name}.rewrite is not ${base.name}'s`);
    assert.equal(p.check, base.check, `${p.name}.check is not ${base.name}'s`);
    assert.equal(p.stage, base.stage, `${p.name}: a rerun keeps its pass's stage`);
    assert.ok(REGISTRY.indexOf(p) > REGISTRY.indexOf(base), `${p.name} must run after ${base.name}`);
    assert.ok(statSync(join(repoRoot(), "tests", "gate", "passes", `${p.name}.test.ts`)).isFile(), `tests/gate/passes/${p.name}.test.ts is missing`);
  }
  assert.deepEqual(reruns.map((p) => p.name), ["spread-rest-class", "call-shape-late"]);
});

// Exact cross-pass edges allowed, each with its reason and its removal condition.
// async-recovery's v98/v99 lowered path (docs/design-async-recovery.md, approach B) reuses
// spec 37's pure analysis/rebuild. gen-lowered is NOT a registered pass (DISABLED_PASSES)
// and itself imports only the framework (../ast.ts), so the D12a promise (read one spec
// plus the framework) still holds. Remove these when gen-lowered registers as a rung:
// that landing deletes async-recovery's lowered path (design doc, next step 6).
const D12A_EXCEPTIONS = new Set([
  "async-recovery/lowered.ts imports ../gen-lowered/analyse.ts",
  "async-recovery/lowered.ts imports ../gen-lowered/rebuild.ts",
]);

function boundaryViolations(): string[] {
  const violations: string[] = [];
  for (const dir of passDirs()) {
    const dirAbs = join(passesDir, dir);
    for (const file of readdirSync(dirAbs).filter((f) => f.endsWith(".ts"))) {
      for (const spec of violationsIn(dirAbs, readFileSync(join(dirAbs, file), "utf8"))) violations.push(`${dir}/${file} imports ${spec}`);
    }
  }
  return violations;
}

test("D12a import boundary: a pass reaches only the framework and src/structure's public IR", () => {
  const violations = boundaryViolations().filter((v) => !D12A_EXCEPTIONS.has(v));
  assert.deepEqual(violations, [], `a pass may import only ${[...ALLOWED].join(", ")} plus its own siblings — put anything else in src/passes/tree.ts or src/passes/ast.ts`);
});

test("D12a exceptions are still needed and still justified", () => {
  // A stale exception would silently widen the boundary: each must match a real import,
  // and its target must still be an unregistered pass.
  const actual = new Set(boundaryViolations());
  for (const e of D12A_EXCEPTIONS) assert.ok(actual.has(e), `D12a exception no longer needed, remove it: ${e}`);
  assert.ok(DISABLED_PASSES.has("gen-lowered"), "gen-lowered registered as a rung: remove async-recovery's lowered path and the D12a exceptions");
});

// review M5-pass-1 F1: the boundary check must catch every one of these five
// forms over an in-memory source string, not merely the two well-behaved
// passes that happen to exist today.
test("D12a import boundary: five forbidden-import forms, and the two sibling/allowed forms that must still pass", () => {
  const dirAbs = join(passesDir, "loop-cond");
  const forbidden: readonly string[] = [
    'import { conditionFor } from "../../emit/conds.ts";',
    'export { conditionFor } from "../../emit/conds.ts";',
    'import { forHeader } from "../for-header/index.ts";',
    'import "../../emit/conds.ts";', // clause-less side-effect import
    'import { conditionFor } from "./../../emit/conds.ts";', // one extra "./" walks out
  ];
  for (const source of forbidden) assert.notDeepEqual(violationsIn(dirAbs, source), [], `should have flagged: ${source}`);

  const allowed: readonly string[] = ['import { match } from "./match.ts";', 'import type { Stmt } from "../../structure/ir.ts";', 'import type { Pass } from "../types.ts";', 'import { items } from "../tree.ts";'];
  for (const source of allowed) assert.deepEqual(violationsIn(dirAbs, source), [], `should not have flagged: ${source}`);
});

test("D12a import boundary: a string literal ending in 'from\"' is not mistaken for an import clause, but a real illegal import still is", () => {
  const dirAbs = join(passesDir, "loop-cond");
  const source = [
    'import { bad } from "../../emit/conds.ts";',
    "",
    "export function license() {",
    '  return "Portions of this file are derived from";',
    "}",
    "",
    'const OTHER = "ignored";',
    "",
  ].join("\n");
  assert.deepEqual(violationsIn(dirAbs, source), ["../../emit/conds.ts"], "should flag exactly the one real illegal import, and no bogus entry derived from the string literal");
});

test("D12a: src/passes/README.md is the one page an implementer reads", () => {
  const readme = readFileSync(join(passesDir, "README.md"), "utf8");
  for (const needle of ["match", "rewrite", "check", "catalogue", "--passes=none", "E_PASS_CRASH"]) {
    assert.ok(readme.includes(needle), `README.md does not document ${needle}`);
  }
  // The boundary is only enforceable if the page states it.
  for (const spec of ALLOWED) assert.ok(readme.includes(spec.replace(/^\.\.\//, "")), `README.md does not name ${spec}`);
});
