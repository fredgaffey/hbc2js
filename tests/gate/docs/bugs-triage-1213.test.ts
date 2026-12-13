// docs/BUGS-TRIAGE-1213.md: acceptance tests for the three design notes, as
// todos for the compute lane (each needs a decompile + equivalence run, which
// the low-compute triage lane does not run). The fixture-presence checks are
// pure filesystem reads and run now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const VERSIONS = [84, 94, 96, 98, 99];
const FIXTURES = [
  "tests/fixtures/pending/931-fn-name-captures-free-name",
  "tests/fixtures/constructs/930-g2-factory-child-over-view",
  "tests/fixtures/constructs/932-iife-fresh-array-proto-setter",
];

test("bugs-triage-1213: every triage fixture has source, expected output and all five .hbc builds", () => {
  for (const rel of FIXTURES) {
    const dir = join(repoRoot(), rel);
    for (const f of ["source.js", "expected.txt", "licence.txt", ...VERSIONS.map((v) => `v${v}.hbc`)]) {
      assert.ok(existsSync(join(dir, f)), `${rel}/${f} missing`);
    }
    assert.ok(readFileSync(join(dir, "expected.txt"), "utf8").trim().length > 0, `${rel}/expected.txt empty`);
  }
});

test.todo("bugs-triage-1213 note 1 (fn-naming captures-free-name): fixture 931, moved into constructs/, decompiles with `--passes on` so `o.probe.name`, `t.step.name` and the arrow's `.name` print the source names, T2 PASS at v84-v99");
test.todo("bugs-triage-1213 note 2 (G2 factory child hosted outside): a fixture minimised from react-navigation fn#11751 (view environment owned by a non-creator) decompiles with no STUB:E_UNBOUND_IDENT and T2 PASS; fixture 930 stays PASS");
test.todo("bugs-triage-1213 note 3 (A-PROTO): with iife-escape restricted, fixture 79 still wraps both environments at v98/v99 and fixture 932 stays T2 PASS at v84-v99");
