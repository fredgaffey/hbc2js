// Explicit-ladder H2: example single-rung tests on construct fixtures, using
// tests/support/rung.ts. Each asserts on the exact tree the ladder hands the
// rung (before) and on what that one rung alone makes of it (after).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt as AstStmt } from "../../../src/emit/ast.ts";
import type { Pass } from "../../../src/passes/types.ts";
import type { Stmt, StructuredFunction } from "../../../src/structure/ir.ts";
import { ladderEntry } from "../../support/ladder.ts";
import { printRungTree, runRung, runRungAcross, snapshotBefore } from "../../support/rung.ts";

/** Every loop's `form` annotation in a stage-A tree, in pre-order. */
type Header = { readonly init?: unknown; readonly step?: unknown } | undefined;
function loopForms(fn: StructuredFunction): Header[] {
  const out: Header[] = [];
  const walk = (n: Stmt): void => {
    if (n.k === "loop") out.push(n.form as Header);
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) for (const c of v) if (c !== null && typeof c === "object" && "k" in c) walk(c as Stmt);
      if (v !== null && typeof v === "object" && !Array.isArray(v) && "k" in v) walk(v as Stmt);
    }
  };
  walk(fn.root);
  return out;
}

test("H2 example (stage A): for-header gives the loops of 04-for-loop-basic an init/step header, and nothing else", () => {
  const p = snapshotBefore("for-header", { construct: "04-for-loop-basic", v: 94 });
  assert.equal(p.inputs.length > 0, true);
  const r = runRung(p);
  assert.ok(r.fired);
  const fn = r.perFunction.get(p.inputs[0]!.functionIndex)!;
  const before = loopForms(fn.before.tree as StructuredFunction);
  const after = loopForms(fn.after as StructuredFunction);
  assert.ok(before.every((f) => f?.init === undefined && f?.step === undefined), "no loop has a for header before the rung");
  assert.ok(after.some((f) => f?.init !== undefined && f?.step !== undefined), "for-header annotated at least one loop");
  // Annotation only: the printed block/edge skeleton is unchanged.
  assert.equal(r.text, p.text);
  assert.deepEqual(fn.abandoned, []);
});

const PATTERN = /^\s*\(\{\w+: .*\} = \w+\);$/m;

test("H2 example (stage B): destructure turns g's member reads into a pattern at every version; the parent already sees the finished child", () => {
  const FX = "1120-destructure-nested-object-default";
  const all = runRungAcross("destructure", FX);
  assert.ok(all.size >= 4, `versions run: ${[...all.keys()].join(",")}`);
  for (const [v, r] of all) {
    assert.ok(r.fired, `v${v}: destructure did not fire`);
    // fn#2 is `g`: its own body, before and after this one rung.
    const g = r.perFunction.get(2)!;
    assert.doesNotMatch(printRungTree(g.before.tree), PATTERN, `v${v}: g's input already has a destructuring assignment`);
    assert.match(printRungTree(g.after), PATTERN, `v${v}: no destructuring assignment in g after the rung\n${printRungTree(g.after)}`);
    // Stage B runs children first: the global function's snapshot embeds g
    // after the *whole* ladder, so it already shows the pattern (the reason the
    // harness snapshots the production run instead of re-running a prefix).
    const global = r.perFunction.get(0)!;
    assert.match(printRungTree(global.before.tree), PATTERN, `v${v}: parent snapshot lacks the laddered child`);
  }
});

test("H2 example (variant): a destructure whose check always refuses leaves the input untouched and records the refusal", () => {
  const p = snapshotBefore("destructure", { construct: "1120-destructure-nested-object-default", v: 96 });
  const real = ladderEntry("destructure") as Pass<readonly AstStmt[]>;
  const refusing: Pass<readonly AstStmt[]> = { ...real, check: () => ({ ok: false, reason: "test: refuse every site" }) };
  const r = runRung(p, { pass: refusing as Pass });
  assert.equal(r.fired, false);
  assert.equal(r.text, p.text);
  const abandoned = [...r.perFunction.values()].flatMap((f) => f.abandoned);
  assert.ok(abandoned.length > 0 && abandoned.every((a) => /refuse every site/.test(JSON.stringify(a))), JSON.stringify(abandoned).slice(0, 400));
});
