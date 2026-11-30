// docs/EQUIVALENCE.md §2.5 (t2flake-1130): under heavy machine load (deb at
// load 70-110) the T2 gate failed on a *different* random fixture every run
// with "candidate diverges from Hermes VM v94's own execution of the
// original bytecode". Every gate fixture terminates in milliseconds; the
// candidate's Node child was simply starved past its wall clock, so its
// trace was a truncated *prefix* of the VM's, and because only the
// candidate (not the VM) had hit a budget the truncated prefix was compared
// in full and read as DIVERGENT. A wall-clock cut-off is a resource failure,
// never evidence against the decompiler: an identical prefix must be
// INCONCLUSIVE. Reproduced on deb by running the T2 subset with
// `budgets.timeoutMs` 150/300: 4/4 and 1/4 fixtures DIVERGENT with exactly
// that message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOracleLadder, VERDICT } from "../../../src/harness/ladder.ts";

/** A fake Hermes VM that ignores its bytecode, prints `lines` and exits 0
 *  at once: the real VM finishing a gate fixture in a few milliseconds. */
function writeFakeVm(dir: string, lines: readonly string[]): string {
  // A shell script, not a Node one: it must finish well inside the clock
  // even when the test itself runs on a loaded machine.
  const vmPath = join(dir, "fake-hermes-vm.sh");
  writeFileSync(vmPath, `#!/bin/sh\nprintf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}\n`, { mode: 0o755 });
  return vmPath;
}

/** Stands in for a starved candidate: it prints a prefix, then makes no
 *  progress before the parent's wall clock fires, without its own
 *  synchronous code ever reaching `syncTimeout` (here a stall in a timer
 *  callback, outside the vm timeout; on deb, the scheduler). */
const STALL_THEN_C = `setTimeout(() => { const t = Date.now(); while (Date.now() - t < 20000) {} print("c"); }, 0);\n`;
/** A real hang: synchronous code that never returns, so the child's own
 *  `sync-timeout` fires. */
const HANG = `while (true) {}\n`;

async function ladder(dir: string, candidate: string, vmLines: readonly string[], source = `print("a"); print("b"); print("c");\n`) {
  const candidatePath = join(dir, "candidate.js");
  const sourcePath = join(dir, "source.js");
  writeFileSync(candidatePath, candidate);
  writeFileSync(sourcePath, source);
  return runOracleLadder({
    fixture: { name: "synthetic-starved-candidate" },
    candidateJsPath: candidatePath,
    sourceJsPath: sourcePath,
    reference: { engine: "hermes-vm" as const, reason: "synthetic starved-candidate test", vm: { hbcVersion: 94, path: writeFakeVm(dir, vmLines) }, knownDivergences: [] },
    hbcBytes: new Uint8Array([0]),
    hbcVersion: 94,
    oracles: ["syntax", "trace"],
    timeoutMs: 3000,
  });
}

test("t2flake: a candidate cut off by the wall clock after a prefix identical to the VM's (VM finished) is INCONCLUSIVE, not DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-starved-"));
  try {
    // Both Node runs starved (as on deb, where every child competes for
    // the same CPUs), the VM not: before the fix the candidate's truncated
    // prefix was compared in full against the VM's complete output.
    const starved = `print("a"); print("b");\n${STALL_THEN_C}`;
    const r = await ladder(dir, starved, ["a", "b", "c"], starved);
    assert.equal(r.verdict, VERDICT.INCONCLUSIVE, `a wall-clock cut-off is a resource failure, not a divergence: ${JSON.stringify(r.oracles)}`);
    const trace = r.oracles.find((o) => o.oracle === "trace");
    assert.match(trace?.detail ?? "", /cut off by the wall clock/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("t2flake guard: a wall-clock cut-off that already disagrees with the VM inside the prefix stays DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-starved-guard-"));
  try {
    const r = await ladder(dir, `print("a"); print("WRONG");\n${STALL_THEN_C}`, ["a", "b", "c"]);
    assert.equal(r.verdict, VERDICT.DIVERGENT, `${JSON.stringify(r.oracles)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("t2flake guard: a synchronous hang after an identical prefix (the child's own sync-timeout) stays DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-starved-guard3-"));
  try {
    const r = await ladder(dir, `print("a"); print("b");\n${HANG}print("c");\n`, ["a", "b", "c"]);
    // The child's vm timeout is `timeoutMs - 500`; on a loaded machine its
    // startup can eat that margin so the parent's kill lands first, and the
    // hang then honestly reads INCONCLUSIVE (never PASS). Seen once in three
    // parallel runs on a loaded Mac.
    const detail = r.oracles.find((o) => o.oracle === "trace")?.detail ?? "";
    assert.ok(r.verdict === VERDICT.DIVERGENT || (r.verdict === VERDICT.INCONCLUSIVE && /cut off by the wall clock/.test(detail)), `${JSON.stringify(r.oracles)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("t2flake guard: a candidate that *terminates* early with a prefix of the VM's output stays DIVERGENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-starved-guard2-"));
  try {
    const r = await ladder(dir, `print("a"); print("b");\n`, ["a", "b", "c"]);
    assert.equal(r.verdict, VERDICT.DIVERGENT, `${JSON.stringify(r.oracles)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
