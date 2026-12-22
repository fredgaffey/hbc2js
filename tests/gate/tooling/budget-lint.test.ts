// spec-test-speed §3.6.2 T-budget-6 (lint): no new timeScale() / HBC2JS_TIME_SCALE use under
// tests/gate (time bounds use startBudget, tests/support/budget.ts); the allow-list may only shrink.
// Every startBudget/budgetRatio/checkRefRatio id exists in tests/perf/budgets.json and every budget is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const ALLOWED_TIMESCALE = new Set([
  "tests/gate/harness/tiers.test.ts",
  "tests/gate/passes/expr-rebuild-perf.test.ts",
  "tests/gate/passes/pipeline-speed.test.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "fixtures") walk(p, out); }
    else if (/\.(ts|mts|mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}
const root = repoRoot();
const rel = (p: string) => relative(root, p).split("\\").join("/");

test("T-budget-6: no new timeScale() / HBC2JS_TIME_SCALE users under tests/gate (allow-list only shrinks)", () => {
  const self = rel(import.meta.filename);
  const users = walk(join(root, "tests", "gate")).map(rel).filter((f) => f !== self && /timeScale\(|HBC2JS_TIME_SCALE/.test(readFileSync(join(root, f), "utf8")));
  const fresh = users.filter((f) => !ALLOWED_TIMESCALE.has(f));
  assert.deepEqual(fresh, [], `use startBudget (tests/support/budget.ts) instead of timeScale(): ${fresh.join(", ")}`);
  const stale = [...ALLOWED_TIMESCALE].filter((f) => !users.includes(f));
  assert.deepEqual(stale, [], `no longer uses timeScale(): remove from ALLOWED_TIMESCALE: ${stale.join(", ")}`);
});

test("T-budget-6: startBudget / budgetRatio ids and tests/perf/budgets.json match both ways", () => {
  const budgets = JSON.parse(readFileSync(join(root, "tests", "perf", "budgets.json"), "utf8")) as Record<string, { units?: number; ratio?: number | Record<string, number>; ref?: string; why: string }>;
  for (const [id, b] of Object.entries(budgets)) {
    assert.ok(b.why.length > 20, `${id}: a reason`);
    // Exactly one kind: absolute units (startBudget) or a reference ratio with its reference (checkRefRatio).
    // A ratio is a number or per-OS {default, darwin?, linux?}, every value > 0.
    const ratioOk = typeof b.ratio === "number" ? b.ratio > 0
      : b.ratio !== undefined && typeof b.ratio["default"] === "number" && Object.entries(b.ratio).every(([k, v]) => ["default", "darwin", "linux"].includes(k) && typeof v === "number" && v > 0);
    assert.ok((b.units ?? 0) > 0 !== ratioOk, `${id}: exactly one of units > 0 / a valid ratio`);
    if (b.ratio !== undefined) assert.ok(b.ref === "serial" || b.ref === "pool", `${id}: a ratio budget names its reference ("serial" | "pool")`);
  }
  const used = new Set<string>();
  for (const f of walk(join(root, "tests"))) {
    if (rel(f) === "tests/gate/tooling/budgets.test.ts") continue; // unit tests use injected budgets
    for (const m of readFileSync(f, "utf8").matchAll(/\b(?:startBudget|budgetRatio|checkRefRatio)\(\s*"([^"]+)"/g)) used.add(m[1]!);
  }
  assert.deepEqual([...used].filter((id) => !(id in budgets)), [], "ids used but not committed");
  assert.deepEqual(Object.keys(budgets).filter((id) => !used.has(id)), [], "committed budgets nobody uses");
});
