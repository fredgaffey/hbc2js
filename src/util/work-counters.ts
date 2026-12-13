// Deterministic framework work counters (docs: PERF-TESTS.md "counted-work
// gate"). Module state, test-read only, never consulted by a decision: the
// pass drivers, the parse guard and the printer add plain integers; only
// tests/gate/passes/pipeline-work.test.ts reads them. No imports, no env reads.
export interface WorkCounters {
  aSiteRounds: number;
  aMatchCalls: number;
  aIsoChecks: number;
  bSiteRounds: number;
  bStmtVisits: number;
  bStmtVisitsMaxFn: number;
  bMatchCalls: number;
  bBudgetStops: number;
  /** registerUsesMemo misses: per statement LIST (not per function), summed over every cold list. */
  coldRegisterUses: number;
  /** Summed length of those cold lists (the F1 signal for whole-list rescans). */
  coldRegisterUsesLen: number;
  coldExceptionLive: number;
  coldContinuation: number;
  parseCalls: number;
  parseBytes: number;
  /** plainLineMemo misses inside a memoised print. printProgram clears its memo, so statements printed
   *  only through it are not counted, and a parent miss also counts each nested child miss. */
  printStmtMisses: number;
}

function zero(): WorkCounters {
  return {
    aSiteRounds: 0,
    aMatchCalls: 0,
    aIsoChecks: 0,
    bSiteRounds: 0,
    bStmtVisits: 0,
    bStmtVisitsMaxFn: 0,
    bMatchCalls: 0,
    bBudgetStops: 0,
    coldRegisterUses: 0,
    coldRegisterUsesLen: 0,
    coldExceptionLive: 0,
    coldContinuation: 0,
    parseCalls: 0,
    parseBytes: 0,
    printStmtMisses: 0,
  };
}

export const workCounters: WorkCounters = zero();

export interface PassWork {
  /** Which driver owns the pass: A = tree driver (driver.ts), B = AST driver (ast.ts). */
  readonly stage: "A" | "B";
  rounds: number;
  matches: number;
  /** Stage B only: statements charged to the pass's W_PASS_BUDGET (list size per round). Stays 0 for stage A. */
  visits: number;
}

/** Per-pass work by name; a pass belongs to exactly one stage. */
export const workByPass: Map<string, PassWork> = new Map();

/** The entry for `name`, created on first use. */
export function passWork(name: string, stage: "A" | "B"): PassWork {
  let e = workByPass.get(name);
  if (e === undefined) workByPass.set(name, (e = { stage, rounds: 0, matches: 0, visits: 0 }));
  return e;
}

export function resetWorkCounters(): void {
  Object.assign(workCounters, zero());
  workByPass.clear();
}

export function snapshotWorkCounters(): Readonly<WorkCounters> & { readonly byPass: Record<string, PassWork> } {
  const byPass: Record<string, PassWork> = {};
  for (const k of [...workByPass.keys()].sort()) byPass[k] = { ...workByPass.get(k)! };
  return { ...workCounters, byPass };
}
