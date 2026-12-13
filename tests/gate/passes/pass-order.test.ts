// The pass order as one declared fact: tests/gate/passes/pass-order.expected
// (reviewed, one line per pass) must match src/passes/registry.ts. A mismatch
// names the single line to add, remove, change or move. Two records on purpose:
// the file is the independent tripwire for an accidental registry reorder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { describeOrderMismatch, expectedOrder, formatPass, PASS_ORDER_FILE, unregisteredDirs } from "../../support/pass-order.ts";
import { REGISTRY } from "../../../src/passes/registry.ts";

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
