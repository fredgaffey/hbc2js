// docs/EQUIVALENCE.md §2.5 (t2-440): on deb, under full-gate load, the
// source-built Hermes VM occasionally exits 0 with an EMPTY stdout for a
// gate fixture that prints a line every other time (captured: 440 at v99,
// 44-tagged-templates at v94; candidate and source.js both correct, VM
// `ok: true, timedOut: false, stderr: ""`). The ladder compared that empty
// reference in full and reported "candidate diverges from Hermes VM v99's
// own execution of the original bytecode". A reference that disagrees with
// itself on the same bytecode is not evidence against the candidate: on a
// disagreement the VM is re-run once, and two different VM outputs make the
// check INCONCLUSIVE (never PASS); `runTier` then retries the ladder once.
// A VM that repeats its disagreeing output stays DIVERGENT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOracleLadder, VERDICT } from "../../../src/harness/ladder.ts";

/** A fake VM that prints nothing on its first `dropRuns` invocations (exit
 *  0, empty stdout: the deb symptom) and `line` on every later one. */
function writeFlakyVm(dir: string, line: string, dropRuns: number): string {
  const vmPath = join(dir, "flaky-hermes-vm.sh");
  const counter = join(dir, "runs");
  writeFileSync(
    vmPath,
    `#!/bin/sh\nn=$(cat '${counter}' 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > '${counter}'\nif [ $n -gt ${dropRuns} ]; then printf '%s\\n' '${line}'; fi\n`,
    { mode: 0o755 },
  );
  return vmPath;
}

async function ladder(dir: string, vmPath: string) {
  const candidatePath = join(dir, "candidate.js");
  const sourcePath = join(dir, "source.js");
  writeFileSync(candidatePath, `print("a");\n`);
  writeFileSync(sourcePath, `print("a");\n`);
  return runOracleLadder({
    fixture: { name: "synthetic-vm-unstable" },
    candidateJsPath: candidatePath,
    sourceJsPath: sourcePath,
    reference: { engine: "hermes-vm" as const, reason: "synthetic unstable-VM test", vm: { hbcVersion: 99, path: vmPath }, knownDivergences: [] },
    hbcBytes: new Uint8Array([0]),
    hbcVersion: 99,
    oracles: ["syntax", "trace"],
    timeoutMs: 5000,
  });
}

test("t2-440: a Hermes VM run that drops its stdout once (exit 0, empty) is INCONCLUSIVE, not DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-vm-unstable-"));
  try {
    const r = await ladder(dir, writeFlakyVm(dir, "a", 1));
    assert.equal(r.verdict, VERDICT.INCONCLUSIVE, `${JSON.stringify(r.oracles)}`);
    assert.match(r.oracles.find((o) => o.oracle === "trace")?.detail ?? "", /Hermes VM reference unstable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("t2-440 guard: a Hermes VM that repeats an output the candidate disagrees with stays DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-vm-stable-"));
  try {
    const r = await ladder(dir, writeFlakyVm(dir, "b", 0));
    assert.equal(r.verdict, VERDICT.DIVERGENT, `${JSON.stringify(r.oracles)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
