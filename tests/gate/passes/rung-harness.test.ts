// Explicit-ladder H2 (design/explicit-ladder §3 "The harness proves its own
// fidelity"): running one rung alone on its recorded input
// (tests/support/rung.ts) reproduces exactly what that rung produced inside
// the full pipeline. For every rung, every `targets` fixture, every compiled
// version, every function: `runRung(snapshotBefore(N)).after` deep-equals the
// input the pipeline handed the *next* rung on that function (or "<end>"),
// and the rung fired alone iff it fired in the ladder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Pass } from "../../../src/passes/types.ts";
import { ladderEntry } from "../../support/ladder.ts";
import { REGISTRY } from "../../../src/passes/registry.ts";
import type { StructuredFunction } from "../../../src/structure/ir.ts";
import { repoRoot } from "../../support/paths.ts";
import { fixtureVersions, printRungTree, runRung, snapshotBefore, type RungSnapshot } from "../../support/rung.ts";

const constructDir = (c: string): string => join(repoRoot(), "tests", "fixtures", "constructs", c);
const treeOf = (t: RungSnapshot["inputs"][number]["tree"]): unknown => (Array.isArray(t) ? t : (t as StructuredFunction).root);

test("H2 fidelity: every rung alone on its recorded input == that rung inside the ladder (all targets, all versions)", (t) => {
  let checked = 0;
  let fired = 0;
  const budgetExceptions: string[] = [];
  for (const rung of REGISTRY) {
    for (const construct of rung.targets) {
      if (!existsSync(constructDir(construct))) continue;
      for (const v of fixtureVersions(construct)) {
        const p = snapshotBefore(rung.name, { construct, v });
        if (p.gatedOut) {
          assert.equal(p.inputs.length, 0);
          continue;
        }
        const r = runRung(p);
        for (const [fi, f] of r.perFunction) {
          const where = `${rung.name} on ${construct}/v${v} fn#${fi}`;
          // Declared exception (asserted, not skipped): the stage-B work
          // budget is shared across rungs, so a function that hit it in the
          // ladder is not reproducible by one rung alone.
          if (f.diagnostics.some((d) => d.code === "W_PASS_BUDGET")) {
            budgetExceptions.push(where);
            continue;
          }
          const prod = f.before.observedAfter;
          assert.deepEqual(treeOf(f.after), treeOf(prod.tree), `${where}: alone differs from in-ladder\n--- alone\n${printRungTree(f.after)}\n--- ladder\n${printRungTree(prod.tree)}`);
          const firedInLadder = prod.applied.length > f.before.applied.length;
          assert.equal(f.applied.length > 0, firedInLadder, `${where}: fired alone=${f.applied.length > 0}, in ladder=${firedInLadder}`);
          checked++;
          if (firedInLadder) fired++;
        }
      }
    }
  }
  t.diagnostic(`checked ${checked} inputs, rung fired on ${fired}`);
  assert.deepEqual(budgetExceptions, [], "no target fixture should hit the pass work budget");
  assert.ok(checked > 500, `only ${checked} (rung, fixture, version, function) inputs checked`);
  assert.ok(fired > 100, `only ${fired} inputs where the rung fired; the sweep is not exercising rewrites`);
});

test("H2: the snapshot is the production run's own tree (identity), and is taken once per fixture", () => {
  const a = snapshotBefore("for-header", { construct: "04-for-loop-basic", v: 94 });
  const b = snapshotBefore("loop-cond", { construct: "04-for-loop-basic", v: 94 });
  assert.equal(a.analysis, b.analysis, "one decompile serves every rung of a fixture");
  const fn = a.inputs[0]!;
  // for-header's recorded output is the next rung's recorded input, same object.
  const nextName = fn.observedAfter.before;
  const next = snapshotBefore(nextName, { construct: "04-for-loop-basic", v: 94 }).inputs.find((i) => i.functionIndex === fn.functionIndex)!;
  assert.equal(next.tree, fn.observedAfter.tree);
});

test("H2: a version-gated rung yields gatedOut and no inputs", () => {
  const p = snapshotBefore("class-recover", { construct: "1081-anon-class-name", v: 98 });
  assert.equal(p.gatedOut, false);
  const q = snapshotBefore("yield-loop", { construct: "04-for-loop-basic", v: 98 });
  assert.equal(q.gatedOut, true);
  assert.deepEqual(q.inputs, []);
  assert.equal(runRung(q).fired, false);
});

test("H2 review: snapshot trees are frozen, so a rung that mutates its input in place is caught", () => {
  const p = snapshotBefore("for-header", { construct: "04-for-loop-basic", v: 94 });
  const real = ladderEntry("for-header") as Pass;
  const mutating: Pass = {
    ...real,
    match: (node, ctx) => {
      (node as unknown as { k: string }).k = "corrupted";
      return real.match(node, ctx);
    },
  };
  assert.throws(() => runRung(p, { pass: mutating }), /read only property/);
  assert.equal(Object.isFrozen(p.inputs[0]!.tree), true);
  // and the snapshot is still intact for the real rung
  assert.ok(runRung(p).fired);
});
