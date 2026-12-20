// The pass order as one declared fact: src/passes/ladder.ts. Its flat
// rendering, tests/gate/passes/pass-order.expected, is GENERATED
// (UPDATE_PASS_ORDER=1) and must match; a mismatch names the single line to
// add, remove, change or move. Plus the ladder's own invariants
// (docs/specs/passes/00-LADDER.md; design: explicit ladder, order test 1-6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { describeOrderMismatch, expectedOrder, formatPass, PASS_ORDER_FILE, passOrderText, renderLadder, unregisteredDirs, updatePassOrder } from "../../support/pass-order.ts";
import { enabledPasses, REGISTRY } from "../../../src/passes/registry.ts";
import { gateAllows, LADDER, UNREGISTERED } from "../../../src/passes/ladder.ts";
import type { Rung } from "../../../src/passes/ladder.ts";
import { makeDiagnosticSink, probeLayout } from "../../../src/parse/layout.ts";
import { LayoutClass } from "../../../src/parse/types.ts";
import type { Pass } from "../../../src/passes/types.ts";

const updated = updatePassOrder(renderLadder(LADDER, UNREGISTERED));

test("pass order: REGISTRY matches pass-order.expected line for line", () => {
  const msg = describeOrderMismatch(REGISTRY.map(formatPass), expectedOrder());
  assert.equal(msg, undefined, msg);
});

test("pass order: the unregistered lines are exactly the unregistered pass directories", () => {
  const dir = join(repoRoot(), "src", "passes");
  const registered = new Set(REGISTRY.map((p) => p.name));
  const actual = readdirSync(dir).filter((e) => statSync(join(dir, e)).isDirectory() && !registered.has(e)).sort();
  assert.deepEqual(actual, [...unregisteredDirs()].sort(), `src/passes directories without a registry entry must each have an "unregistered <dir>" line in ${PASS_ORDER_FILE} (and only those)`);
});

test("pass order: every listed pass is named in docs/specs/passes/00-LADDER.md", () => {
  const ladder = readFileSync(join(repoRoot(), "docs", "specs", "passes", "00-LADDER.md"), "utf8");
  const missing = expectedOrder().filter((p) => !ladder.includes(`\`${p.name}\``)).map((p) => p.name);
  assert.deepEqual(missing, [], `add a row or a "passes added since" bullet to 00-LADDER.md for: ${missing.join(", ")}`);
});

test("00-LADDER.md no longer restates the registered order and points at pass-order.expected", () => {
  // Was tests/gate/docs/pass-order.test.ts, which checked a pasted copy of the
  // order in the doc. The doc now points at the expected file instead of
  // restating it; this keeps that (and keeps a third copy from coming back).
  const ladder = readFileSync(join(repoRoot(), "docs", "specs", "passes", "00-LADDER.md"), "utf8");
  assert.ok(!ladder.includes("registry-order:start"), "00-LADDER.md restates the pass order again; point at the expected file instead");
  assert.ok(ladder.includes(PASS_ORDER_FILE), `00-LADDER.md must point at ${PASS_ORDER_FILE}`);
});

// ---- explicit ladder: order test 1-6 -------------------------------------

test("ladder 1: pass-order.expected is exactly the generated rendering of ladder.ts", () => {
  const want = renderLadder(LADDER, UNREGISTERED);
  const msg = describeOrderMismatch(REGISTRY.map(formatPass), expectedOrder());
  assert.equal(msg, undefined, `${msg} (regenerate: UPDATE_PASS_ORDER=1 npm test -- tests/gate/passes/pass-order.test.ts)`);
  assert.ok(passOrderText() === want, `${PASS_ORDER_FILE} is generated from src/passes/ladder.ts; regenerate with UPDATE_PASS_ORDER=1 npm test -- tests/gate/passes/pass-order.test.ts${updated ? " (just rewritten)" : ""}`);
});

/** Every declared constraint (plus the injected stage-B expr-rebuild rule and
 *  A-before-B) that `list`'s order violates; names absent from `list` are moot. */
function violations(list: readonly Pick<Pass, "name" | "stage" | "after" | "before">[]): string[] {
  const at = new Map(list.map((p, i) => [p.name, i]));
  const out: string[] = [];
  list.forEach((p, i) => {
    const after = [...(p.after ?? []), ...(p.stage === "B" && p.name !== "expr-rebuild" ? ["expr-rebuild"] : [])];
    for (const d of after) if ((at.get(d) ?? -1) > i) out.push(`${p.name} after ${d}`);
    for (const d of p.before ?? []) if ((at.get(d) ?? Infinity) < i) out.push(`${p.name} before ${d}`);
    if (p.stage === "A" && list.slice(0, i).some((q) => q.stage === "B")) out.push(`${p.name}: stage A after a stage-B rung`);
  });
  return out;
}

test("ladder 2: every declared constraint holds in ladder order, and in every (version, layout, opt-in) selection", () => {
  assert.deepEqual(violations(REGISTRY), []);
  // Gating and opt-in only remove entries (a subsequence keeps relative
  // order); checked anyway over every selection.
  for (const optIn of [[], ["jsx-recover"]]) {
    for (const v of [84, 94, 96, 97, 98, 99]) {
      for (const l of Object.values(LayoutClass)) {
        const list = enabledPasses({ optIn }).filter((p) => gateAllows(p.gate, v, l));
        assert.deepEqual(violations(list), [], `hbc${v}/${l} optIn=${optIn.join(",")}`);
      }
    }
  }
});

const FREE_PAIRS_FILE = join(repoRoot(), "tests", "gate", "passes", "ladder-free-pairs.json");

/** Adjacent rungs that could swap without violating any declared constraint:
 *  their relative position is justified only by `why`, not by an edge. */
function freePairs(ladder: readonly Pass[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < ladder.length; i++) {
    const swapped = [...ladder];
    [swapped[i], swapped[i + 1]] = [swapped[i + 1]!, swapped[i]!];
    if (violations(swapped).length === 0 && swapped[i]!.rerunOf !== swapped[i + 1]!.name) out.push(`${ladder[i]!.name} | ${ladder[i + 1]!.name}`);
  }
  return out;
}

test("ladder 3: free adjacent pairs vs ladder-free-pairs.json (report-only until the D3 week ends)", (t) => {
  const now = freePairs(REGISTRY);
  if (process.env["UPDATE_PASS_ORDER"] === "1") writeFileSync(FREE_PAIRS_FILE, `${JSON.stringify(now, null, 2)}\n`);
  const listed = JSON.parse(readFileSync(FREE_PAIRS_FILE, "utf8")) as string[];
  assert.ok(Array.isArray(listed) && listed.every((x) => typeof x === "string"), `${FREE_PAIRS_FILE}: a JSON array of "X | Y" strings`);
  const added = now.filter((p) => !listed.includes(p));
  const gone = listed.filter((p) => !now.includes(p));
  // D3 (orchestrator, 14 Dec): report-only for a week; then `added` must be
  // empty (a new rung declares after/before that pins it) and `gone` is
  // removed from the file (the ratchet only shrinks).
  for (const p of added) t.diagnostic(`free pair not in ladder-free-pairs.json (needs an after/before edge or a reviewed line): ${p}`);
  for (const p of gone) t.diagnostic(`ladder-free-pairs.json lists a pair that is now pinned; delete it: ${p}`);
});

test("ladder 4: only ladder.ts says where: no pass object carries after/before/gate/optIn/rerunOf/versions", async () => {
  const ORDERING = ["after", "before", "gate", "optIn", "rerunOf", "versions"];
  const dir = join(repoRoot(), "src", "passes");
  const found: string[] = [];
  for (const d of readdirSync(dir)) {
    const index = join(dir, d, "index.ts");
    if (!statSync(join(dir, d)).isDirectory() || !existsSync(index)) continue;
    const mod = (await import(index)) as Record<string, unknown>;
    for (const [name, v] of Object.entries(mod)) {
      if (typeof v !== "object" || v === null || typeof (v as Pass).match !== "function") continue;
      for (const k of ORDERING) if (k in v) found.push(`src/passes/${d}/index.ts ${name}.${k}`);
    }
  }
  for (const r of LADDER) for (const k of ORDERING) if (k in r.pass) found.push(`ladder entry ${r.pass.name}: pass.${k}`);
  assert.deepEqual(found, [], "move ordering metadata into the rung's src/passes/ladder.ts entry");
});

test("ladder 5: every after/before/rerunOf names a rung; a rerun is its earlier base's own match/rewrite/check", () => {
  const names = LADDER.map((r) => r.pass.name);
  for (const [i, r] of LADDER.entries()) {
    for (const d of [...(r.after ?? []), ...(r.before ?? [])]) assert.ok(names.includes(d), `${r.pass.name}: ${d} is not a rung`);
    if (r.rerunOf === undefined) continue;
    const at = names.indexOf(r.rerunOf);
    assert.ok(at >= 0 && at < i, `${r.pass.name}: rerunOf ${r.rerunOf} must be an earlier rung`);
    const base = LADDER[at]!.pass;
    assert.equal(r.pass.match, base.match, `${r.pass.name}.match`);
    assert.equal(r.pass.rewrite, base.rewrite, `${r.pass.name}.rewrite`);
    assert.equal(r.pass.check, base.check, `${r.pass.name}.check`);
  }
  assert.equal(new Set(names).size, names.length, "a rung name appears twice");
});

test("ladder 6: every why/spec is non-empty and no gate excludes all of its rung's own fixtures", () => {
  const constructs = join(repoRoot(), "tests", "fixtures", "constructs");
  const layoutOf = new Map<string, string>();
  const allowed = (r: Rung, target: string): boolean =>
    [84, 94, 96, 98, 99].some((v) => {
      const f = join(constructs, target, `v${v}.hbc`);
      if (!existsSync(f)) return false;
      const key = `${target}/v${v}`;
      if (!layoutOf.has(key)) layoutOf.set(key, probeLayout(new Uint8Array(readFileSync(f)), {}, makeDiagnosticSink()).layoutClass);
      return gateAllows(r.gate, v, layoutOf.get(key) as LayoutClass);
    });
  for (const r of LADDER) {
    assert.ok(r.why.trim().length > 0, `${r.pass.name}: empty why`);
    assert.ok(r.spec.trim().length > 0, `${r.pass.name}: empty spec`);
    if (r.gate !== undefined) assert.ok(r.pass.targets.some((t) => allowed(r, t)), `${r.pass.name}: its gate excludes every targets fixture (dead rung)`);
  }
});
